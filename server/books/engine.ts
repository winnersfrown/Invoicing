import { normalizeVendor } from '../../dist/supplier.js';
import type { Invoice } from '../db/index.ts';
import { lineCents } from '../services/validation.ts';
import { invoicePricingCurrency } from '../services/matching.ts';
import { percentageCents } from '../../dist/arithmetic.js';
import { sha256 } from '../services/util.ts';

export type Account = {
  code: string;
  name: string;
  kind: 'expense' | 'inventory' | 'prepaid' | 'asset' | 'tax' | 'payable';
  examples: string[];
  verified_at: string | Date | null;
  tax_treatment: 'recoverable' | null;
};
export type Past = {
  supplier: string;
  number: string;
  description: string;
  account: string;
  currency: string;
  price: number;
};
export type Issue = { kind: 'Discrepancy' | 'Review' | 'Potential'; text: string; blocks: boolean };
const norm = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
export function identity(inv: Invoice) {
  return sha256(
    JSON.stringify([
      normalizeVendor(inv.supplier_name_raw) || norm(inv.supplier_name_raw ?? ''),
      norm(inv.invoice_number ?? ''),
    ]),
  );
}
const tokens = (s: string) =>
  new Set(
    (s.toLowerCase().match(/\p{L}{3,}/gu) ?? [])
      .filter((t) => !['the', 'and', 'for', 'per', 'from', 'with', 'monthly', 'services'].includes(t))
      .map((t) => t.replace(/s$/, '')),
  );
function similarity(a: Set<string>, b: Set<string>) {
  let overlap = 0;
  for (const t of a) if (b.has(t)) overlap++;
  return overlap / Math.sqrt(a.size * b.size || 1);
}
export const ordinary = (a: Account) => !['payable', 'tax'].includes(a.kind);

// Instance-based classifier. Score each enabled GL class by its nearest labelled
// examples and recent approved neighbors. Invoice text is always inert data.
export function classify(description: string, supplier: string, chart: Account[], past: Past[]) {
  // Project the query onto this company's vocabulary. Unseen locations, reference
  // numbers and delivery notes should not dilute the cosine score.
  const vocabulary = new Set(
    chart.filter(ordinary).flatMap((a) => [a.name, ...a.examples].flatMap((s) => [...tokens(s)])),
  );
  const query = tokens(description);
  const words = new Set([...query].filter((w) => vocabulary.has(w)));
  const generic = new Set([
    'fee',
    'charge',
    'service',
    'general',
    'advance',
    'monthly',
    'office',
    'annual',
    'supplies',
    'item',
    'payment',
  ]);
  if ([...words].every((w) => generic.has(w))) words.clear();
  const ranked = chart
    .filter(ordinary)
    .map((a) => {
      const prototype = [a.name, ...a.examples]
        .map((label) => ({ label, score: similarity(words, tokens(label)) }))
        .sort((x, y) => y.score - x.score)[0];
      const history = past
        .filter((p) => p.account === a.code)
        .map((p) => {
          const same = !!norm(supplier) && norm(p.supplier) === norm(supplier);
          const sim = similarity(query, tokens(p.description));
          return { number: p.number, score: sim * (same ? 1.35 : 0.85) + (same ? 0.12 : 0), same };
        })
        .filter((item) => item.score >= 0.4)
        .sort((x, y) => y.score - x.score)
        .slice(0, 3);
      const score = Math.max(prototype.score, history[0]?.score ?? 0) + 0.04 * history.length;
      return { code: a.code, score, prototype, history };
    })
    .sort((a, b) => b.score - a.score);
  const [first, second] = ranked;
  const gap = (first?.score ?? 0) - (second?.score ?? 0);
  const supported = first && first.score >= 0.39 && gap > 0.08;
  const confidence = !supported || gap < 0.2 || first.score < 0.5 ? 'Low' : first.score >= 0.7 ? 'High' : 'Medium';
  const history = first?.history ?? [];
  const why = supported
    ? [
        first.prototype.score >= 0.39 ? 'Similar to chart example “' + first.prototype.label + '”.' : '',
        history.length
          ? 'Similar approved lines' + (history.some((h) => h.same) ? ' from this supplier' : '') + '.'
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    : 'Insufficient or conflicting evidence. Choose an account manually.';
  return {
    code: supported ? first.code : null,
    confidence,
    why,
    history: history.map((h) => h.number),
    alternatives: ranked
      .slice(supported ? 1 : 0)
      .filter((a) => a.score >= 0.3)
      .slice(0, 2)
      .map((a) => a.code),
  };
}
export function recommend(inv: Invoice, chart: Account[], past: Past[]) {
  return inv.lines.map((l) => {
    const supplier = inv.supplier_name_raw ?? '';
    const prior = past.find(
      (p) =>
        norm(p.supplier) === norm(supplier) &&
        p.currency === inv.currency &&
        norm(p.description) === norm(l.description),
    );
    return {
      ...classify(l.description, supplier, chart, past),
      priceAlert:
        prior && prior.price > 0 && l.unit_price * 100 > prior.price * 110
          ? 'Unit price more than 10% above approved invoice ' + prior.number
          : null,
    };
  });
}
export type Suggestions = ReturnType<typeof recommend>;
export function draft(
  inv: Invoice,
  chart: Account[],
  suggestions: Suggestions,
  choices: (string | null)[],
  issues: Issue[] = [],
) {
  const flags = [...issues];
  const note = (text: string, kind: Issue['kind'] = 'Review', blocks = true) => flags.push({ text, kind, blocks });
  const { subtotal, tax_amount: tax, total_amount: total, lines, currency } = inv;
  if (!['validated', 'resolved'].includes(inv.status) || inv.archived_at)
    note('Finish invoice processing and resolve open findings first.');
  if (
    !inv.document_storage_path ||
    !inv.document_sha256 ||
    !inv.invoice_date ||
    !norm(inv.supplier_name_raw ?? '') ||
    !norm(inv.invoice_number ?? '')
  )
    note('Supplier, invoice number, date and supporting document are required.');
  if (
    !currency ||
    !/^(USD|EUR|GBP|CAD|AUD|NZD|CHF|SGD|INR|ZAR|NAD|MXN|BRL|HKD|CNY)$/.test(currency) ||
    invoicePricingCurrency(inv) !== currency
  )
    note('A supported single currency is required.');
  const labels = inv.extraction?.support_labels;
  if (!lines.length || subtotal == null || tax == null || total == null || total <= 0 || tax < 0 || subtotal <= 0)
    note('Require positive subtotal and total, item lines and explicit tax (including zero).');
  if (
    labels?.taxInclusive?.reviewedValue ||
    labels?.adjustments?.reviewedValue?.length ||
    Number(labels?.shipping?.reviewedValue) ||
    Number(labels?.discount?.reviewedValue)
  )
    note('Inclusive tax or adjustments require a separate allocation review.');
  const rate = labels?.taxRate?.reviewedValue;
  if (
    rate != null &&
    (typeof rate !== 'number' ||
      !Number.isFinite(rate) ||
      rate < 0 ||
      rate > 100 ||
      subtotal == null ||
      percentageCents(subtotal, rate) !== tax)
  )
    note('Tax differs from the stated rate or basis.', 'Discrepancy');
  if (
    lines.some((l) => l.tax_amount != null) &&
    (lines.some((l) => l.tax_amount == null || l.tax_amount < 0) ||
      lines.reduce((a, l) => a + (l.tax_amount ?? 0), 0) !== tax)
  )
    note('Line tax is incomplete or differs from invoice tax.');
  const control = (kind: string) => {
    const options = chart.filter((a) => a.kind === kind);
    if (options.length !== 1) note('Configure one active ' + kind + ' account.');
    return options.length === 1 ? options[0].code : null;
  };
  const rows = lines.map((l, i) => {
    const rec = suggestions[i],
      code = choices[i] ?? null;
    const selected = chart.find((a) => a.code === code && ordinary(a));
    const line = 'Line ' + l.line_number + ' · ';
    if (
      !l.description.trim() ||
      l.qty_milli <= 0 ||
      l.line_total < 0 ||
      lineCents(l.qty_milli, l.unit_price) !== l.line_total
    )
      note(line + 'Confirm description, quantity and extended amount.', 'Discrepancy');
    if (!selected) note(line + 'Choose a valid debit account.');
    if (rec.alternatives.length) note(line + 'Consider alternative accounts before submission.', 'Review', false);
    if (rec.confidence === 'Low') note(line + 'Low classification confidence.', 'Review', false);
    if (rec.priceAlert) note(line + rec.priceAlert, 'Potential', false);
    if (code && rec.code && code !== rec.code)
      note(line + 'Possible misclassification. Selection differs from recommendation.', 'Potential', false);
    if (selected && ['asset', 'prepaid', 'inventory'].includes(selected.kind))
      note(line + 'Check capitalization or timing policy.', 'Review', false);
    return { description: l.description, price: l.unit_price, account: code, debit: l.line_total, credit: 0 };
  });
  if (tax != null && tax > 0) {
    if (!chart.some((a) => a.kind === 'tax' && a.tax_treatment === 'recoverable'))
      note('Only explicitly configured fully recoverable input tax is supported.');
    note(
      'Verify full input tax recovery. Partial or nonrecoverable tax requires separate allocation.',
      'Review',
      false,
    );
    rows.push({ description: 'Input tax', price: 0, account: control('tax'), debit: tax, credit: 0 });
  }
  rows.push({ description: 'Accounts payable', price: 0, account: control('payable'), debit: 0, credit: total ?? 0 });
  if (rows.some((r) => !chart.find((a) => a.code === r.account)?.verified_at))
    note('Verify every posting account in the company chart.');
  const debit = rows.reduce((s, r) => s + r.debit, 0),
    credit = rows.reduce((s, r) => s + r.credit, 0);
  if (
    !Number.isSafeInteger(debit) ||
    debit !== credit ||
    credit !== total ||
    subtotal == null ||
    tax == null ||
    subtotal + tax !== total
  )
    note('Debits, credits, subtotal, tax and invoice total must reconcile.', 'Discrepancy');
  return {
    supplier: inv.supplier_name_raw,
    number: inv.invoice_number,
    date: inv.invoice_date,
    currency,
    suggestions,
    choices,
    rows,
    debit,
    credit,
    flags,
  };
}
export type Journal = ReturnType<typeof draft>;
export function ready(j: Journal, reason: string) {
  return !j.flags.some((f) => f.blocks) && (!j.flags.length || !!reason.trim());
}
