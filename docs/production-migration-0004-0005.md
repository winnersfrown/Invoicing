# Production migrations 0004 and 0005: verification report

Project: Supabase `invoicing` (Free plan, Postgres 17.11). Applied 2026-12-01 through the dashboard SQL editor as `postgres`, each migration in its own transaction, with approval for each. PR #25 (`codex/backend-security-hardening`, head `d73ef03`) is unmerged and undeployed. Migration 0006 was not applied.

## Prerequisites

| Check | Result |
|---|---|
| PR #25 unmerged | Yes |
| Database backup | **None.** The Free plan has no backups. The owner chose to proceed without one. Substitutes: a pre-change catalog snapshot with per-table checksums, and a rollback script (`supabase/rollback/0004_0005_rollback.sql`) tested locally |
| Private storage backup / restore test | **Not done** (skipped together with the backup) |
| Migration history | Initial schema (0001 + 0002) and `invoice_management` (0003). 0004 and 0005 were absent. The SQL editor does not record history rows; 0004 and 0005 are not in `supabase_migrations.schema_migrations` |
| Memberships | 5, all Reviewer. 0 admin, 0 viewer |
| Shared organizations | 0 |
| Backend database login | `postgres`. Query statistics show about 650 app queries on memberships running as `postgres`. Not cross-checked against the `DATABASE_URL` username |
| Compatibility with the current app | It provisions memberships as Reviewer and uses `authenticated` for user queries; both work after 0004 and 0005 |

## Rehearsal before production

Disposable PGlite database at 0003, then 0004 and 0005 separately (`tests-server/db/staged-rehearsal.test.ts`, 4 tests). All 331 database tests pass on the branch. The rehearsal covered:

- 0004 aborting on a shared legacy workspace;
- conversions and their audit rows;
- the current app path after each migration;
- workflow-role isolation and actor binding;
- denial for the browser login `authenticator`;
- the workflow role working without `auth` schema access, as on hosted Supabase;
- the rollback script.

## Execution

| Migration | Result |
|---|---|
| 0004 | Committed with no error. No rows converted (none needed) and no audit rows added |
| 0005 | Committed with no error. Editor text matched the file (SHA-256 `d888587765e2…`). The `auth` schema USAGE grant was skipped because `postgres` lacks grant option on `auth` (expected) |

## Record counts and checksums

Identical before 0004, after 0004 and after 0005. Each table matched on both count and an MD5 checksum of all rows.

| Table | Rows |
|---|---|
| organizations | 6 |
| organization_memberships | 5 |
| suppliers | 6 |
| invoices | 16 |
| invoice_line_items | 52 |
| purchase_orders | 7 |
| purchase_order_line_items | 17 |
| discrepancies | 35 |
| ai_investigations | 11 |
| resolution_actions | 23 |
| supplier_message_drafts | 2 |
| tool_calls | 35 |
| audit_events | 162 |
| invoice_po_unlinks | 0 |
| jobs | 13 |
| idempotency_keys | 52 |
| storage.objects (`invoice-documents`) | 16 |

## Permission verification (after 0005)

**What changed:**
- 0004: one new constraint, `CHECK (role = 'reviewer')`.
- 0005:
  - table and column grants to `sorikano_workflow`;
  - 26 existing policies extended to `authenticated, sorikano_workflow`;
  - 5 restrictive actor policies.
- Nothing else changed in policies, grants or constraints. All `authenticated` and `service_role` grants are unchanged.

**The `sorikano_workflow` role:**
- **Settings:** cannot log in. Not superuser; no BYPASSRLS, NOINHERIT, no CREATEROLE, CREATEDB or REPLICATION. Owns 0 objects and is a member of no role.
- **Who can assume it:** only `postgres` (SET granted, grantor `postgres`). `anon`, `authenticated`, `authenticator`, `service_role`, `pgbouncer`, `dashboard_user`, `supabase_auth_admin` and `supabase_storage_admin` cannot.
- **Assumed by the backend:** in a rolled-back transaction as one Reviewer, `set local role sorikano_workflow` succeeded and saw 1 of 6 organizations for organizations, invoices, discrepancies and audit events.
- **Table privileges:**
  - SELECT on the financial tables;
  - INSERT on suppliers, POs, PO lines, invoices, invoice lines, discrepancies, decisions and drafts;
  - column-level INSERT on investigations and audit events;
  - UPDATE only on `invoices(supplier_id, purchase_order_id, status, supplier_name_raw, currency, po_reference, extraction, archived_at)` and `discrepancies(status)`.
- **No privilege at all:** DELETE, TRUNCATE or full-table UPDATE anywhere; memberships, jobs, idempotency keys, storage, or CREATE on any schema.
- **Refused in production** (rolled back): reading memberships, updating invoice totals, deleting invoices, editing suppliers, inserting tool calls, reading jobs, reading storage objects, creating a table. An allowed status update succeeded.
- **Schemas and functions:** USAGE on `public` and `sorikano_private`; none on `auth` or `storage`. EXECUTE on `auth.uid()` (through PUBLIC), `current_role_in` and the unlink function.

**Unchanged protections:**
- RLS on all 16 public tables;
- the append-only and no-truncate triggers on `audit_events` and `resolution_actions`;
- the private `invoice-documents` bucket and its 2 storage policies.

**Current app path:** `authenticated`, as one Reviewer, still sees only its own organization and membership.

## Smoke test

| Check | Result |
|---|---|
| Public site | Loads with no console errors; `/api/config` returns 200 |
| Signed-in flow: sign-in, invoice/PO list, document download, decision | **Skipped** at the owner's request |
| Registration | Not exercised live. The code path inserts Reviewer, which passes the constraint |

## Open issues

1. No database or storage backup exists. Rollback relies on `supabase/rollback/0004_0005_rollback.sql`, which reverses the catalog changes only.
2. The signed-in production smoke test was not run, so storage access and invoice/PO processing after the migrations are inferred from unchanged grants and policies, not observed.
3. The backend login (`postgres`) comes from query statistics, not from the deployed `DATABASE_URL`.
4. 0004 and 0005 are not in the migration history table. A later `supabase db push` could try to re-run them: 0005 would fail on `create role`, and 0004 on the existing constraint. Record them before using the CLI.
5. The old browser grants (`authenticated` can write financial tables directly, and memberships are writable) remain until 0006, as planned.
6. Leaked-password protection is still disabled (carried over from the PR #25 notes).

## Recommendation for PR #25

**Conditional GO.** The database is ready: 0004 and 0005 are in place, no data changed, and the workflow role matches the design. Before merging:
- run the signed-in smoke test, ideally right after deploy on a synthetic account;
- confirm `DATABASE_URL` logs in as `postgres` (or its pooler alias);
- keep the recorded app revision ready to roll back to.

Do not apply 0006 until every instance runs the PR #25 code.
