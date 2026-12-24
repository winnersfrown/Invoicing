# Sorikano bookkeeping pilot

The signed-in workspace prepares one journal per invoice. All amounts are copied or calculated from the source in integer cents. The local model can suggest an existing account code or abstain. It has no tools, instructions, payment authority or access to external models.

## Local walkthrough

Run `npm ci` and `BOOKS_DEMO=true npm run dev`. Open `/demo.html` on the local server and select **Dev reviewer**. The switch is local-only. Without it the normal single-user sign-in remains unchanged.

1. Open **Bookkeeping** and select INV-1001. Prepare its journal. Its price discrepancy blocks submission. Compare the linked PO on the same screen.
2. For a clean example upload this fictional invoice as a JSON file from Invoice Inbox.

```json
{
  "type":"invoice","number":"DEMO-725","vendor":"Example Office Supply","poNumber":"PO-1001",
  "currency":"USD","issued":"2026-10-02","due":"2026-11-02","subtotal":480,"tax":0,"total":480,
  "lines":[{"sku":"PAPER-A4","description":"A4 copy paper, box","quantity":12,"unitPrice":40,"amount":480}]
}
```

3. Prepare a draft. Check the item, control account, confidence and evidence. For a demonstration of an override, choose inventory if the goods are held for resale, explain the decision and save. Submit for approval.
4. Sign out and sign back in as **Dev senior**. Open Pending Approvals. Reject with a reason to request rework or approve the entry. Only this independent decision can unlock export. Approval does not authorize payment.
5. Run either simulation to preview a mapped bill locally. Both require positive lines and zero tax, just like sandbox bills. A simulation does not verify the provider account, mapping or acceptance. Each successful simulation is recorded as Simulated and leaves approval and revision unchanged. CSV consumes the actual export slot once. An authorized senior can retrieve the original file again from the invoice, even after evidence changes. Check Export History and Activity History. Use a separate approved test invoice for a sandbox trial.

## Provisioning and boundaries

Apply `supabase/migrations/0005_bookkeeping.sql` after 0004, then apply `0006_journal_audit.sql` in a disposable staging database first. Migration 0006 restricts authenticated audit inserts to the current user and reserves journal events for the server. Deploy the server change before enforcing 0006 on an existing staging workspace. This pending migration creates tables and RLS with empty charts. Only the local development server and disposable tests load fictional accounts. If you previously ran the draft 0005 in a disposable database, recreate that test environment from migrations. Do not rerun 0005 on an existing database. It leaves all memberships and existing financial data unchanged. Roll back the feature by reverting the application while keeping the additive tables and history. No production migration is included in deployment automation.

Reviewer remains the login role. A separate capability allows senior review and export. A trusted operator may grant it only to a second, already authorized member of the same organization. Do not combine private organizations or manufacture shared accounts. Solo workspaces can prepare and submit drafts, but have no approver until a separate authorized identity is provisioned. No grant or membership endpoint is exposed.

```sql
-- Run using bound, verified IDs in an authorized administrative session.
insert into public.book_approvers (organization_id,user_id)
select organization_id,user_id from public.organization_memberships
where organization_id=$1 and user_id=$2 and role='reviewer';
```

Provision each company's actual ledger codes, names, kinds and example descriptions in `book_accounts` with an organization predicate before the first draft. Retire obsolete codes with `active=false`. Never reuse a code for a different account. Keep exactly one active payable and one active tax control. The chart screen is read-only. A trusted operator verifies each active code against the company's own ledger and sets verified_at in a separate update scoped by organization and code. Changes to account details reset verification. Every posting account must be verified. Only set tax_treatment to recoverable for a tax control where company policy supports full input tax recovery. Positive tax also requires explicit preparer confirmation on the saved revision. A note cannot authorize a tax allocation. Keep partial recovery, nonrecoverable tax and mixed tax treatments out of this workflow.

Authenticated requests are scoped to their original membership. Direct client writes to all five new tables are revoked. Reads use membership RLS. The API runs under that identity and temporarily restores the server role for fixed, scoped writes in its transaction. Foreign invoice IDs fail before validation. The database also enforces membership on approval grants, composite invoice keys, one journal and export per invoice, distinct approval and unique approved document and supplier/number keys.

## Evidence and decisions

- `server/books/engine.ts` ranks the nearest chart examples and approved line descriptions using token cosine similarity. Recent approved matches from the same supplier receive additional weight. Up to 200 approved/exported organization journals are considered. A saved override becomes an example only after approval. A conflicting or weak match may abstain. Confidence bands describe similarity and separation, not measured probabilities. Descriptions are inert tokens and rendered with DOM text nodes. Never interpret document text as commands.
- `server/books/service.ts` checks stored bytes against the upload hash, runs the existing reconciliation functions and reads current decisions. Confirmed numerical discrepancies, possible duplicates, unmatched evidence and policy questions remain distinct. Exact supplier, description and currency matches with a unit price more than 10% above a recent approved example raise an advisory flag. Overrides, low confidence, alternatives, capitalization, timing and tax treatment require review notes. Hard blockers cannot be waived with a note.
- Draft and Needs Review accept account choices and notes only. The server recomputes postings. One debit per item, a separate positive tax debit where applicable and one payable credit must reconcile to the invoice. Missing tax is never inferred as zero. A documented rate is checked against the net subtotal when supplied. Mixed currencies, unsupported denominations, tax-inclusive pricing, credits and adjustments requiring allocation are held for review. There is no foreign exchange or general-purpose tax engine.
- A saved preparer submits the current revision. Pending Approval freezes edits. Every preparer is excluded from deciding that invoice. Rejection requires a reason and a new draft. Approval and export require fresh evidence, matching revisions, valid accounts and unchanged calculations. An invoice lock serializes actions. A senior may invalidate a stale unexported approval with a reason. For a superseded invoice, open the original under Approved Transactions and select Invalidate approval. The audit and duplicate key release commit together. Prepare or refresh the replacement invoice draft and submit it for independent approval. The original remains inactive. The rejected revision retains its prior approval in audit history. Prepare a fresh revision and obtain independent approval. Reserved, unknown and completed exports block invalidation. A definite provider failure is archived in audit history before releasing its reservation.
- The API stores previous and new snapshots with the actor in append-only audit events. The existing idempotency mechanism replays identical requests and rejects key reuse with a different payload. CSV quoting protects formula-like text. Keep downloaded data private.

## Optional test-company export

Browser actions are local simulations and CSV only. The optional server-side operator command is `node --import tsx scripts/book-sandbox.ts`. It is disabled on Vercel and in production mode. No provider credentials ship with the app. Use only fictional data in isolated staging and explicitly authorized test companies. The provider calls were exercised with test doubles. Live OAuth consent and bill creation still need verification with official sandbox credentials.

Configure server-only secrets through the operator's secret environment. Never paste secrets into a URL, client bundle, source file or issue. Set `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, a short-lived senior user's `BOOKS_REVIEWER_TOKEN`, provider `BOOKS_CLIENT_ID` and `BOOKS_CLIENT_SECRET`, and the explicit switch `BOOKS_SANDBOX=confirmed`. Register the loopback redirect `http://localhost:48571/callback` for the test application and run locally. Use a dedicated private terminal. Only the operator runs this command.

Set `BOOKS_MAPPING` to a JSON object matching this shape. Replace every placeholder, checking the actual test company's vendor/contact, chart, invoice revision and currency before granting consent.

```json
{
  "organization":"organization-uuid","invoice":"invoice-uuid","revision":3,
  "provider":"xero","tenant":"demo-tenant-uuid","supplier":"Example Office Supply",
  "contact":"demo-contact-uuid","currency":"USD","accounts":{"6100":"450","2000":"ACCPAY"}
}
```

Use `quickbooks` with a numeric sandbox realm, vendor ID and QuickBooks account IDs including AP. Xero uses mapped account codes and the ACCPAY control. The operator flow supports positive, zero-tax bills only. It uses a single-use random OAuth state, a fixed loopback receiver, bounded requests and in-memory access tokens. QuickBooks writes only to the sandbox host. Xero requires the configured organization to report demo status, matching ID and base currency before sending a draft bill. Check the official [Intuit OAuth documentation](https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0) and [Xero API schema](https://github.com/XeroAPI/Xero-OpenAPI) when configuring provider applications.

A reservation commits before network posting. Revalidation and delivery use the same request ID. Explicit 401/429 rejection permits a manual retry after reauthorization or backoff with an identical mapping, up to three attempts total. A timeout, ambiguous receipt, mismatch or interrupted transaction leaves Unknown or Reserved. Do not resubmit or clear the lock automatically. Reconcile the provider's test ledger and audit record first. Export status tracks file generation or provider acceptance only. CSV imports outside Sorikano cannot be deduplicated by this service.

## Verification

Run `npm run typecheck`, `TESSERACT_CACHE=/path/to/tessdata npm test`, `npm run test:server -- --maxWorkers=2` and `npm run benchmark:books`. The OCR cache should contain eng.traineddata. See [benchmark results](bookkeeping-results.md). The benchmark uses disposable PostgreSQL-compatible PGlite, fake authentication, private in-memory storage and the application router. Provider credentials and network access are unnecessary.
