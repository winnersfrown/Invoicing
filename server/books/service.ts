import type { Storage } from '../services/storage.ts';
import { z } from 'zod';
import { loadInvoice, loadPurchaseOrder, type Db, type Invoice } from '../db/index.ts';
import { audit as appendAudit } from '../services/audit.ts';
import type { Caller } from '../services/auth.ts';
import { canonical, fail, notFound, sha256 } from '../services/util.ts';
import { duplicateCandidates } from '../services/duplicates.ts';
import { evidenceHash, findDiscrepancies } from '../services/validation.ts';
import {
  draft,
  identity,
  ordinary,
  ready,
  recommend,
  type Issue,
  type Journal,
  type Account,
  type Past,
} from './engine.ts';
import { csv, simulate, type Provider } from './adapters.ts';

const revision = z.int().nonnegative();
const note = z.string().trim().max(1200).default('');
const Action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('download'), revision }),
  z.strictObject({ action: z.literal('invalidate'), revision, note: z.string().trim().min(1).max(1200) }),
  z.strictObject({ action: z.literal('prepare'), revision }),
  z.strictObject({
    action: z.literal('save'),
    revision,
    choices: z.array(z.string().max(30).nullable()),
    recoverable: z.boolean().default(false),
    note,
  }),
  z.strictObject({ action: z.literal('submit'), revision }),
  z.strictObject({ action: z.literal('approve'), revision, note }),
  z.strictObject({ action: z.literal('reject'), revision, note: z.string().trim().min(1).max(1200) }),
  z.strictObject({
    action: z.literal('export'),
    revision,
    destination: z.enum(['csv', 'mock-quickbooks', 'mock-xero']),
  }),
]);
type Snapshot = { journal: Journal; source: string; note: string; recoverable?: boolean; decision?: string };
type Entry = { status: string; revision: number; preparers: string[]; approved_by: string | null; snapshot: Snapshot };
const chart = (tx: Db, org: string) =>
  tx.query<Account>(
    'select code,name,kind,examples,verified_at,tax_treatment from book_accounts where organization_id=$1 and active order by code',
    [org],
  );
const digest = (v: unknown) => sha256(canonical(v));
const conflict = (message: string) => fail('conflict', message);
const actor = (c: Caller) => ({ type: 'user' as const, id: c.userId });

// Journal events are server-only. Check the authenticated claims and membership
// before using the transaction's server role, including on the operator path.
async function audit(tx: Db, event: Parameters<typeof appendAudit>[1]) {
  const [identity] = await tx.query('select auth.uid()::text as uid, public.current_role_in($1) as role', [
    event.orgId,
  ]);
  if (event.actor.type !== 'user' || !identity?.uid || event.actor.id !== identity.uid || identity.role !== 'reviewer')
    fail('forbidden', 'Journal actor must match the authenticated reviewer.');
  await tx.query('reset role');
  await appendAudit(tx, event);
  await tx.query('set local role authenticated');
}

// Only fixed, scoped SQL in this module runs with server write privileges.
// The surrounding router transaction rolls back on any error.
async function privileged(tx: Db, sql: string, params: unknown[]) {
  await tx.query('reset role');
  const rows = await tx.query(sql, params);
  await tx.query('set local role authenticated');
  return rows;
}
export async function overview(tx: Db, c: Caller) {
  const entries = await tx.query(
    `select i.id,i.invoice_number,i.supplier_name_raw supplier,i.currency,i.total_amount::text amount,
      e.status,e.revision,e.updated_at,x.status export_status,x.destination,x.receipt,x.attempts,x.updated_at exported_at
    from invoices i left join book_entries e on (e.organization_id,e.invoice_id)=(i.organization_id,i.id)
    left join book_exports x on (x.organization_id,x.invoice_id)=(i.organization_id,i.id)
    where i.organization_id=$1 and ((i.archived_at is null and i.status not in ('rejected','superseded')) or e.approved_by is not null)
    order by coalesce(e.updated_at,i.created_at) desc`,
    [c.orgId],
  );
  const simulations = await tx.query(
    `select i.id,i.invoice_number,s.destination,'Simulated' export_status,
      s.receipt,s.created_at exported_at,1 attempts from book_simulations s join invoices i
      on (i.organization_id,i.id)=(s.organization_id,s.invoice_id) where s.organization_id=$1 order by s.created_at desc`,
    [c.orgId],
  );
  return { entries, simulations, chart: await chart(tx, c.orgId) };
}

async function history(tx: Db, org: string) {
  const approved = await tx.query<{ j: Journal }>(
    `select snapshot->'journal' as j from book_entries
    where organization_id=$1 and status in ('Approved','Exported') order by updated_at desc,invoice_id limit 200`,
    [org],
  );
  return approved.flatMap(({ j }) =>
    j.rows.slice(0, j.choices.length).map(
      (r) =>
        ({
          supplier: j.supplier!,
          number: j.number!,
          currency: j.currency!,
          description: r.description,
          account: r.account!,
          price: r.price,
        }) satisfies Past,
    ),
  );
}

async function evidence(tx: Db, inv: Invoice, accounts: Account[]) {
  const org = inv.organization_id;
  const po = inv.purchase_order_id ? await loadPurchaseOrder(tx, org, inv.purchase_order_id) : null;
  const poMatches = await tx.query<{ id: string; purchase_order_number: string }>(
    `select id,purchase_order_number from purchase_orders
    where organization_id=$1 and lower(trim(purchase_order_number))=lower(trim($2)) order by id`,
    [org, inv.po_reference],
  );
  const ds = await tx.query(
    `select discrepancy_type,status,evidence_hash,expected_value,observed_value from discrepancies
    where organization_id=$1 and invoice_id=$2 order by id`,
    [org, inv.id],
  );
  const flags: Issue[] = [];
  for (const d of ds)
    if (!['dismissed', 'resolved'].includes(d.status)) {
      const definite = [
        'incorrect_total',
        'line_arithmetic',
        'tax_mismatch',
        'quantity_mismatch',
        'unit_price_mismatch',
        'currency_mismatch',
      ];
      flags.push({
        kind: definite.includes(d.discrepancy_type) ? 'Discrepancy' : 'Potential',
        blocks: true,
        text: [d.discrepancy_type.replaceAll('_', ' '), d.expected_value, d.observed_value].filter(Boolean).join(' · '),
      });
    }
  if (
    inv.purchase_order_id &&
    (!po || poMatches.length !== 1 || poMatches[0].id !== po.id || po.currency !== inv.currency)
  )
    flags.push({ kind: 'Review', text: 'Recheck purchase order and currency.', blocks: true });
  if (!po && poMatches.length)
    flags.push({ kind: 'Review', text: 'Verify the unlinked or conflicting purchase order.', blocks: true });
  // Also detect evidence that arrived since the last invoice processing job.
  const current = findDiscrepancies({ inv, po, poMatches, duplicates: await duplicateCandidates(tx, org, inv) });
  for (const f of current)
    if (!ds.some((d) => d.evidence_hash === evidenceHash(f)))
      flags.push({ kind: 'Review', blocks: true, text: 'Reprocess invoice · ' + f.type.replaceAll('_', ' ') });
  const other = await tx.query(
    `select 1 from book_entries where organization_id=$1 and invoice_id<>$2
    and (business_key=$3 or document_key=$4)`,
    [org, inv.id, identity(inv), inv.document_sha256],
  );
  if (other.length)
    flags.push({
      kind: 'Potential',
      blocks: true,
      text: 'Another approved journal has this supplier and invoice number or document.',
    });
  return { flags, source: digest({ inv, po, poMatches, ds, accounts, flags }) };
}

async function context(tx: Db, c: Caller, id: string, lock: boolean, storage: Storage) {
  const inv = (await loadInvoice(tx, c.orgId, id, lock)) ?? notFound();
  const [entry] = await tx.query<Entry>('select * from book_entries where organization_id=$1 and invoice_id=$2', [
    c.orgId,
    id,
  ]);
  const accounts = await chart(tx, c.orgId);
  const senior =
    (await tx.query('select 1 from book_approvers where organization_id=$1 and user_id=$2', [c.orgId, c.userId]))
      .length > 0;
  const canDecide = senior && !entry?.preparers.includes(c.userId);
  const ev = await evidence(tx, inv, accounts);
  if (
    inv.document_storage_path !== [c.orgId, id, inv.document_sha256].join('/') ||
    !(await storage.matches(inv.document_storage_path, inv.document_sha256).catch(() => false))
  ) {
    ev.flags.push({ kind: 'Review', blocks: true, text: 'Original invoice is missing, changed or unavailable.' });
    ev.source = digest([ev.source, 'missing document']);
  }
  const stale = !!entry && ev.source !== entry.snapshot.source;
  return { inv, entry, accounts, senior, canDecide, ev, stale };
}
type Context = Awaited<ReturnType<typeof context>>;
function checked(ctx: Context) {
  const { entry, inv, accounts, ev, stale } = ctx;
  const { journal: j, note } = entry.snapshot;
  if (inv.tax_amount && !entry.snapshot.recoverable)
    conflict('Confirm full input tax recovery or request allocation outside this pilot.');
  const fresh = draft(inv, accounts, j.suggestions, j.choices, ev.flags);
  if (stale || digest(j) !== digest(fresh) || !ready(fresh, note))
    conflict('Evidence changed or checks remain open. Review the draft and save a reason for any judgment.');
  return fresh;
}
export async function journal(tx: Db, c: Caller, id: string, storage: Storage, body?: unknown, mutating = false) {
  const ctx = await context(tx, c, id, mutating, storage);
  const { entry: old, inv, accounts, ev, stale, senior, canDecide } = ctx;
  if (!mutating) {
    const [delivery] = await tx.query(
      'select destination,status,receipt from book_exports where organization_id=$1 and invoice_id=$2',
      [c.orgId, id],
    );
    return { entry: old ?? null, accounts, stale, canDecide, senior, delivery };
  }
  const req = Action.parse(body);
  if (req.revision !== (old?.revision ?? 0)) conflict('Journal changed. Reopen the invoice.');
  if (req.action === 'download') {
    if (!senior) fail('forbidden', 'Export permission required.');
    const [record] = await privileged(
      tx,
      `select csv_file,request_id from book_exports where organization_id=$1 and invoice_id=$2
      and destination='csv' and status='Exported'`,
      [c.orgId, id],
    );
    if (!record?.csv_file || old?.status !== 'Exported') return conflict('No completed CSV export.');
    await audit(tx, {
      orgId: c.orgId,
      actor: actor(c),
      targetType: 'journal',
      targetId: id,
      event: 'journal.download',
      next: { request_id: record.request_id, revision: req.revision },
    });
    return { status: 'CSV retrieved', revision: req.revision, file: record.csv_file };
  }
  const supersededRecovery = inv.status === 'superseded' && req.action === 'invalidate';
  if (!supersededRecovery && (inv.archived_at || ['rejected', 'superseded'].includes(inv.status)))
    conflict('Invoice is inactive.');
  const rev = req.revision + 1;
  let next: Entry;
  let file: string | undefined;
  if (req.action === 'prepare' || req.action === 'save') {
    if (old?.approved_by || (old?.status === 'Pending Approval' && !stale)) conflict('This entry is locked.');
    if (req.action === 'save' && (!old || stale || old.status === 'Rejected'))
      conflict('Prepare a fresh journal first.');
    const suggestions =
      req.action === 'prepare'
        ? recommend(inv, accounts, await history(tx, c.orgId))
        : old.snapshot.journal.suggestions;
    const choices = req.action === 'prepare' ? suggestions.map((r) => r.code) : req.choices;
    if (
      choices.length !== inv.lines.length ||
      choices.some((code) => code !== null && !accounts.some((a) => ordinary(a) && a.code === code))
    )
      fail('invalid_request', 'Choose an active debit account for each item.');
    const j = draft(inv, accounts, suggestions, choices, ev.flags);
    next = {
      snapshot: {
        journal: j,
        source: ev.source,
        recoverable: req.action === 'save' && req.recoverable,
        note: req.action === 'save' ? req.note : '',
      },
      revision: rev,
      approved_by: null,
      status: j.flags.length ? 'Needs Review' : 'Draft',
      preparers: [...new Set([...(old?.preparers ?? []), c.userId])],
    };
  } else {
    if (!old) return conflict('Prepare a journal first.');
    next = { ...structuredClone(old), revision: rev };
    if (req.action === 'invalidate') {
      if (!senior) fail('forbidden', 'Approval permission required.');
      if (old.status !== 'Approved' || !stale) conflict('Only a stale, unexported approval can be invalidated.');
      const [delivery] = await privileged(tx, 'select * from book_exports where organization_id=$1 and invoice_id=$2', [
        c.orgId,
        id,
      ]);
      if (delivery && delivery.status !== 'Failed') conflict('Reconcile the existing delivery first.');
      if (delivery) {
        // Only a definite provider rejection releases the slot. Retain its complete history.
        await audit(tx, {
          orgId: c.orgId,
          actor: actor(c),
          targetType: 'journal',
          targetId: id,
          event: 'journal.failed_delivery_closed',
          previous: delivery,
        });
        await privileged(
          tx,
          "delete from book_exports where organization_id=$1 and invoice_id=$2 and status='Failed'",
          [c.orgId, id],
        );
      }
      next.status = 'Rejected';
      next.approved_by = null;
      next.snapshot.decision = 'Approval invalidated · ' + req.note;
    } else if (req.action === 'submit') {
      if (!['Draft', 'Needs Review'].includes(old.status) || !old.preparers.includes(c.userId))
        conflict('Save your own draft before submitting.');
      checked(ctx);
      next.status = 'Pending Approval';
    } else if (req.action === 'approve' || req.action === 'reject') {
      if (!canDecide) fail('forbidden', 'Independent approval permission required.');
      if (old?.status !== 'Pending Approval') conflict('Only submitted journals can be reviewed.');
      if (req.action === 'approve') {
        checked(ctx);
        next.approved_by = c.userId;
      }
      next.status = req.action === 'approve' ? 'Approved' : 'Rejected';
      next.snapshot.decision = req.note;
    } else {
      if (!senior) fail('forbidden', 'Export permission required.');
      if (old?.status !== 'Approved') conflict('Only approved, unexported entries can be exported.');
      const j = checked(ctx);
      const target = req.destination;
      if (target !== 'csv') {
        const receipt = digest(simulate(target === 'mock-xero' ? 'xero' : 'quickbooks', j)).slice(0, 16);
        await privileged(
          tx,
          `insert into book_simulations (organization_id,invoice_id,revision,destination,actor,receipt)
          values ($1,$2,$3,$4,$5,$6)`,
          [c.orgId, id, old.revision, target, c.userId, receipt],
        );
        await audit(tx, {
          orgId: c.orgId,
          actor: actor(c),
          targetType: 'journal',
          targetId: id,
          event: 'journal.simulate',
          next: { revision: old.revision, destination: target, receipt },
        });
        return { status: 'Simulated · no posting', revision: old.revision };
      }
      file = csv(j);
      await privileged(
        tx,
        `insert into book_exports (organization_id,invoice_id,destination,status,actor,receipt,csv_file)
        values ($1,$2,'csv','Exported',$3,'CSV generated',$4)`,
        [c.orgId, id, c.userId, file],
      );
      next.status = 'Exported';
    }
  }
  await privileged(
    tx,
    `insert into book_entries (organization_id,invoice_id,revision,status,preparers,approved_by,snapshot,business_key,document_key)
    values ($1,$2,$3,$4,$5::uuid[],$6,$7::jsonb,$8,$9)
    on conflict (organization_id,invoice_id) do update set revision=excluded.revision,status=excluded.status,
      preparers=excluded.preparers,approved_by=excluded.approved_by,snapshot=excluded.snapshot,
      business_key=excluded.business_key,document_key=excluded.document_key,updated_at=now()`,
    [
      c.orgId,
      id,
      rev,
      next.status,
      next.preparers,
      next.approved_by,
      JSON.stringify(next.snapshot),
      next.approved_by ? identity(inv) : null,
      next.approved_by ? inv.document_sha256 : null,
    ],
  );
  await audit(tx, {
    orgId: c.orgId,
    actor: actor(c),
    targetType: 'journal',
    targetId: id,
    event: 'journal.' + req.action,
    previous: old,
    next: { ...next, ...(req.action === 'export' ? { destination: req.destination } : {}) },
  });
  return { status: next.status, revision: rev, file };
}

// Operator-only path. Commit the reservation before making any remote write.
// A crash, ambiguous response or failed commit leaves a durable posting lock.
export async function reserve(
  tx: Db,
  c: Caller,
  id: string,
  provider: Provider,
  revision: number,
  binding: string,
  storage: Storage,
) {
  const ctx = await context(tx, c, id, true, storage);
  if (!ctx.senior) fail('forbidden', 'Export permission required.');
  if (ctx.entry?.status !== 'Approved' || ctx.entry.revision !== revision) conflict('Requires current approval.');
  const j = checked(ctx);
  const [record] = await privileged(
    tx,
    `insert into book_exports(organization_id,invoice_id,destination,actor,status,binding)
    values($1,$2,$3,$4,'Reserved',$5)
    on conflict(organization_id,invoice_id) do update set status='Reserved',attempts=book_exports.attempts+1,actor=$4,updated_at=now()
    where book_exports.status='Failed' and book_exports.destination=$3 and book_exports.binding=$5 and book_exports.attempts<3
    returning request_id,attempts`,
    [c.orgId, id, provider, c.userId, binding],
  );
  if (!record) return conflict('Existing reservation or retry limit. Reconcile with provider.');
  await audit(tx, {
    orgId: c.orgId,
    actor: actor(c),
    targetType: 'journal',
    targetId: id,
    event: 'journal.reserved',
    next: { provider, binding, ...record },
  });
  return { requestId: record.request_id as string, j };
}
export type Outcome = { status: 'Failed' | 'Unknown' } | { status: 'Exported'; receipt: string };
export async function deliver(
  tx: Db,
  c: Caller,
  id: string,
  requestId: string,
  storage: Storage,
  send: (j: Journal) => Promise<Outcome>,
) {
  const ctx = await context(tx, c, id, true, storage);
  if (!ctx.senior || ctx.entry?.status !== 'Approved') fail('forbidden', 'Requires current approval.');
  const [locked] = await privileged(
    tx,
    `select 1 from book_exports where organization_id=$1 and invoice_id=$2 and actor=$3 and request_id=$4
    and status='Reserved' for update`,
    [c.orgId, id, c.userId, requestId],
  );
  if (!locked) return conflict('No valid reservation.');
  const outcome = await send(checked(ctx)).catch((): Outcome => ({ status: 'Unknown' }));
  await privileged(
    tx,
    'update book_exports set status=$3,receipt=$4,updated_at=now() where organization_id=$1 and invoice_id=$2',
    [c.orgId, id, outcome.status, outcome.status === 'Exported' ? outcome.receipt : null],
  );
  if (outcome.status === 'Exported')
    await privileged(
      tx,
      `update book_entries set status='Exported',revision=revision+1,updated_at=now()
    where organization_id=$1 and invoice_id=$2`,
      [c.orgId, id],
    );
  await audit(tx, {
    orgId: c.orgId,
    actor: actor(c),
    targetType: 'journal',
    targetId: id,
    event: 'journal.delivery',
    next: { requestId, ...outcome },
  });
  return outcome;
}
