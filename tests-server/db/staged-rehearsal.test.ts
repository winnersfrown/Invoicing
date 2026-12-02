// Staged rehearsal: production state at 0003, then 0004 and 0005 one at a time,
// with the current production application path (set local role authenticated) checked after each.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { asUser } from '../../server/db/index';
import { pgliteDb } from '../api/helpers';
import { ALL_TABLES, seedGraph } from './fixtures';
import { createTestDb, seedTwoOrgs, type OrgSeed, type TestDb } from './harness';

const mig = (f: string) => readFileSync(fileURLToPath(new URL(`../../supabase/migrations/${f}`, import.meta.url)), 'utf8');
const apply = async (t: TestDb, f: string) => { await t.db.exec('begin'); try { await t.db.exec(mig(f)); await t.db.exec('commit'); } catch (e) { await t.db.exec('rollback'); throw e; } };
const one = async (t: TestDb, sql: string, p: unknown[] = []) => (await t.db.query<any>(sql, p)).rows;
const tables = [...ALL_TABLES, 'storage.objects'];

async function state(t: TestDb) {
  const out: Record<string, unknown> = {};
  for (const tb of tables) {
    const [r] = await one(t, `select count(*)::int n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from ${tb} x`);
    out[tb] = r;
  }
  return out;
}

async function soleOrg(t: TestDb, role: string): Promise<OrgSeed> {
  const u = randomUUID();
  const [{ id }] = await one(t, "insert into organizations (name) values ('w') returning id");
  await one(t, 'insert into organization_memberships (user_id, organization_id, role) values ($1,$2,$3)', [u, id, role]);
  const org = { id, admin: u, reviewer: u, viewer: u };
  await seedGraph(t, org);
  await one(t, "insert into storage.objects (bucket_id, name) values ('invoice-documents', $1)", [`${id}/doc.pdf`]);
  return org;
}

it('0004 aborts on a shared workspace with legacy roles and changes nothing', async () => {
  const t = await createTestDb({ storage: true, through: '0003_invoice_management.sql' });
  await seedTwoOrgs(t);
  const before = await state(t);
  await expect(apply(t, '0004_reviewer_only.sql')).rejects.toThrow(/Shared organizations have legacy roles/);
  expect(await state(t)).toEqual(before);
  await t.close();
});

it('stage 0004 then 0005 on a production-shaped database', async () => {
  const t = await createTestDb({ storage: true, through: '0003_invoice_management.sql' });
  const orgs = { r1: await soleOrg(t, 'reviewer'), r2: await soleOrg(t, 'reviewer'), a: await soleOrg(t, 'admin'), v: await soleOrg(t, 'viewer') };
  const s0 = await state(t);

  // Current production app path: authenticated role with the caller's subject.
  const oldApp = async (o: OrgSeed, other: OrgSeed) => {
    const seen = await t.asUser(o.reviewer, tx => tx.query<any>('select organization_id from invoices'));
    expect(seen.rows.map(r => r.organization_id)).toEqual([o.id]);
    expect((await t.asUser(o.reviewer, tx => tx.query(`select 1 from invoices where organization_id=$1`, [other.id]))).rows).toHaveLength(0);
  };

  // ---- 0004
  await apply(t, '0004_reviewer_only.sql');
  const s1 = await state(t);
  for (const tb of tables) if (tb !== 'audit_events' && tb !== 'organization_memberships') expect(s1[tb], tb).toEqual(s0[tb]);
  expect((s1['organization_memberships'] as any).n).toBe((s0['organization_memberships'] as any).n);
  expect((s1['audit_events'] as any).n).toBe((s0['audit_events'] as any).n + 2);
  expect(await one(t, 'select distinct role from organization_memberships')).toEqual([{ role: 'reviewer' }]);
  const conv = await one(t, `select organization_id, actor_type, previous_state->>'role' was from audit_events where event_type='membership.role_changed' order by 3`);
  expect(conv).toEqual([{ organization_id: orgs.a.id, actor_type: 'system', was: 'admin' }, { organization_id: orgs.v.id, actor_type: 'system', was: 'viewer' }]);
  await expect(one(t, "insert into organization_memberships (user_id, organization_id, role) values ($1,$2,'admin')", [randomUUID(), orgs.r1.id])).rejects.toThrow(/reviewer_only_check/);
  // Provisioning as main does it (privileged connection, reviewer role).
  const [{ id: newOrg }] = await one(t, "insert into organizations (name) values ('Sorikano Demo Workspace') returning id");
  await one(t, "insert into organization_memberships (user_id, organization_id, role) values ($1,$2,'reviewer')", [randomUUID(), newOrg]);
  await oldApp(orgs.a, orgs.r1); await oldApp(orgs.v, orgs.r2);
  // Converted former viewer can now act as reviewer through the old path.
  await t.asUser(orgs.v.reviewer, tx => tx.query("update invoices set status='exception' where organization_id=$1", [orgs.v.id]));
  await one(t, "update invoices set status='uploaded' where organization_id=$1", [orgs.v.id]);
  const s1b = await state(t);

  // ---- 0005
  await apply(t, '0005_workflow_role.sql');
  const s2 = await state(t);
  for (const tb of tables) expect(s2[tb], tb).toEqual(s1b[tb]);
  expect(await one(t, `select rolcanlogin, rolbypassrls, rolsuper, rolinherit, rolcreaterole, rolcreatedb from pg_roles where rolname='sorikano_workflow'`))
    .toEqual([{ rolcanlogin: false, rolbypassrls: false, rolsuper: false, rolinherit: false, rolcreaterole: false, rolcreatedb: false }]);
  const members = await one(t, `select r.rolname from pg_auth_members m join pg_roles r on r.oid=m.member where m.roleid='sorikano_workflow'::regrole order by 1`);
  expect(members).toEqual([{ rolname: 'postgres' }]);
  for (const r of ['anon', 'authenticated', 'service_role']) expect((await one(t, `select pg_has_role($1,'sorikano_workflow','MEMBER') m`, [r]))[0].m, r).toBe(false);
  // Workflow role: no membership access, no deletes, no updates outside designated columns, no DDL.
  for (const sql of ['select 1 from organization_memberships', 'delete from invoices', 'update invoices set total_amount=0',
    'delete from audit_events', 'update suppliers set supplier_name=supplier_name', 'insert into jobs (organization_id, kind, payload, idempotency_key) select null,null,null,null where false', 'create table public.x (i int)']) {
    const db = pgliteDb(t.db);
    await expect(db.transaction(tx => asUser(tx, orgs.r1.reviewer, () => tx.query(sql))), sql)
      .rejects.toMatchObject({ code: '42501', message: expect.not.stringMatching(/set role/) });
  }
  // Workflow role isolation and actor binding.
  const db = pgliteDb(t.db);
  await db.transaction(tx => asUser(tx, orgs.r1.reviewer, async () => {
    expect((await tx.query<any>('select organization_id from invoices')).map(r => r.organization_id)).toEqual([orgs.r1.id]);
    expect(await tx.query('select 1 from invoices where organization_id=$1', [orgs.r2.id])).toHaveLength(0);
  }));
  await expect(db.transaction(tx => asUser(tx, orgs.r1.reviewer, () => tx.query(
    `insert into audit_events (organization_id, actor_type, actor_id, event_type, target_type, target_id) values ($1,'user',$2,'x','invoice','i')`, [orgs.r1.id, orgs.r2.reviewer])))).rejects.toMatchObject({ code: '42501' });
  await db.transaction(tx => asUser(tx, orgs.r1.reviewer, () => tx.query(
    `insert into audit_events (organization_id, actor_type, actor_id, event_type, target_type, target_id) values ($1,'user',$2,'rehearsal.ok','invoice','i')`, [orgs.r1.id, orgs.r1.reviewer])));
  await expect(db.transaction(tx => asUser(tx, orgs.r1.reviewer, () => tx.query(
    `insert into audit_events (organization_id, actor_type, actor_id, event_type, target_type, target_id) values ($1,'user',$2,'x','invoice','i')`, [orgs.r2.id, orgs.r1.reviewer])))).rejects.toMatchObject({ code: '42501' });
  // Old app path still works after 0005 (stage 1 keeps authenticated grants).
  await oldApp(orgs.r1, orgs.r2); await oldApp(orgs.a, orgs.v);
  // RLS still enabled on every application table; storage policies untouched.
  const rls = await one(t, `select relname from pg_class where relnamespace='public'::regnamespace and relkind='r' and not relrowsecurity`);
  expect(rls).toEqual([]);
  expect((await one(t, "select count(*)::int n from pg_policies where schemaname='storage'"))[0].n).toBeGreaterThan(0);
  // Re-running 0005 fails cleanly and leaves state unchanged.
  const s3 = await state(t);
  await expect(apply(t, '0005_workflow_role.sql')).rejects.toThrow(/already exists/);
  expect(await state(t)).toEqual(s3);
  // Browser requests arrive through PostgREST's non-superuser login (authenticator), which switches to authenticated.
  await t.db.exec('create role authenticator login noinherit; grant anon, authenticated to authenticator');
  for (const via of ['authenticated', 'anon']) {
    await t.db.exec('begin; set local session authorization authenticator; set local role ' + via);
    await expect(t.db.exec('set role sorikano_workflow'), via).rejects.toThrow(/permission denied/);
    await t.db.exec('rollback');
    await t.db.exec('begin; set local session authorization authenticator; set local role ' + via);
    await expect(t.db.exec("select set_config('role','sorikano_workflow',true)"), via).rejects.toThrow(/permission denied/);
    await t.db.exec('rollback');
  }
  console.log(JSON.stringify({ before: s0, after0004: s1, after0005: s2 }, null, 1));
  await t.close();
});

it('workflow role works when hosted Supabase withholds USAGE on schema auth (postgres lacks grant option)', async () => {
  const t = await createTestDb({ storage: true, through: '0005_workflow_role.sql' });
  await t.db.exec('revoke usage on schema auth from sorikano_workflow');
  expect((await one(t, "select has_schema_privilege('sorikano_workflow','auth','USAGE') u"))[0].u).toBe(false);
  const a = await soleOrg(t, 'reviewer'), b = await soleOrg(t, 'reviewer');
  const db = pgliteDb(t.db);
  await db.transaction(tx => asUser(tx, a.reviewer, async () => {
    expect((await tx.query<any>('select organization_id from invoices')).map(r => r.organization_id)).toEqual([a.id]);
    expect((await tx.query<any>('select organization_id from discrepancies')).map(r => r.organization_id)).toEqual([a.id]);
    await tx.query(`insert into audit_events (organization_id, actor_type, actor_id, event_type, target_type, target_id) values ($1,'user',$2,'ok','invoice','i')`, [a.id, a.reviewer]);
    await tx.query("update invoices set status='exception' where organization_id=$1", [a.id]);
  }));
  await expect(db.transaction(tx => asUser(tx, a.reviewer, () => tx.query(
    `insert into audit_events (organization_id, actor_type, actor_id, event_type, target_type, target_id) values ($1,'user',$2,'x','invoice','i')`, [a.id, b.reviewer])))).rejects.toMatchObject({ code: '42501' });
  await t.close();
});

it('rollback script returns 0005 to the 0004 catalog state', async () => {
  const t = await createTestDb({ storage: true, through: '0004_reviewer_only.sql' });
  const cat = async () => one(t, `select tablename, policyname, roles::text, permissive from pg_policies order by 1,2`);
  const before = await cat();
  await apply(t, '0005_workflow_role.sql');
  const sql = readFileSync(fileURLToPath(new URL('../../supabase/rollback/0004_0005_rollback.sql', import.meta.url)), 'utf8').split('-- 0004 rollback')[0];
  await t.db.exec(sql);
  expect(await cat()).toEqual(before);
  expect(await one(t, "select count(*)::int n from pg_roles where rolname='sorikano_workflow'")).toEqual([{ n: 0 }]);
  await t.close();
});
