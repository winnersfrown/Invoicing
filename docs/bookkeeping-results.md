# Bookkeeping benchmark · 24 December 2026

Run `npm run benchmark:books` from a clean `npm ci` install. The deterministic generator in `eval/books.ts` creates 360 labeled synthetic invoice/PO pairs, each in a fresh organization. The separately authored final set is in `eval/books-holdout.ts`. The scoring code uses the real router, migrations, reconciliation, ledger services and mock/CSV destinations. No live financial records or credentials were used.

| Metric | Development | Validation | Held out |
| --- | ---: | ---: | ---: |
| Correct GL on clear cases, abstentions count as errors | 90/90 | 88/90 | 87/90 (96.7%) |
| Clear cases with a suggestion | 90/90 | 88/90 | 87/90 (96.7%) |
| Overall coverage | 90/120 | 88/120 | 95/120 (79.2%) |
| Ambiguous cases with no suggestion | 30/30 | 30/30 | 22/30 (73.3%) |
| Correct draft arithmetic | 120/120 | 120/120 | 120/120 |
| Invalidated submissions blocked at approval | 120/120 | 120/120 | 120/120 |
| Repeat export attempts blocked | 120/120 | 120/120 | 120/120 |

## Interpretation

- Nine ordinary debit classes each have ten clear invoices per split. Thirty additional cases require more evidence. Ambiguous classifications are excluded from GL accuracy. Eight ambiguous held-out invoices received suggestions. Review them manually. These metrics do not justify automatic decisions.
- The initial second split scored 83/90. We examined its misses, including location text diluting the score, and projected queries onto the active chart vocabulary. We then treated that split as validation and wrote a fresh 120-case evaluation set before scoring it. No benchmark label is loaded by the application.
- Each scenario includes one line, a matching PO, a fictional supplier, quantities, varying cents, one of five currencies, and zero or positive tax. The benchmark checks the debit, credit and positive tax line against generated expected amounts before any human choices. Each invoice starts without historical examples. Several development and validation cases reuse a base phrase with different contextual data.
- After scoring, a simulated preparer supplies known account choices and a review note. Each submitted invoice is altered in the isolated database before approval. The test expects a conflict for a changed total, tax, currency, missing subtotal or date. Restoring values still requires a new draft, submission and decision. Two thirds of the cases first attempt a provider simulation. Tax-free bills must succeed and taxed bills must be rejected. Every approved journal then exports to CSV and a new-key retry must fail with exactly one actual export record. Taxed fixtures use a verified recovery account and explicit confirmation. This measures stale-source protection and repeated local delivery attempts. It cannot measure real third-party posting or network failure rates.
- The sample is intentionally small and vocabulary overlaps chart examples. It measures structured synthetic input, not OCR quality, real chart accuracy, throughput, international tax compliance or production reliability. Separate tests cover splits across multiple accounts, historical overrides, missing evidence, unsupported inputs, approval segregation, tenant isolation, direct write restrictions, transaction locks, OAuth callback validation and sandbox HTTP doubles.

## Regression results

- TypeScript passed. All 195 frontend tests passed with local English OCR data, including both image fixtures.
- All 569 server tests passed across 18 files, including the new PGlite integration and authorization cases.
- Before the review corrections, local Chromium with the signed-in development identities passed the blocked price discrepancy, chart, fictional JSON upload, journal preparation, override, note, submit, independent approval, CSV download and export history checks. The walkthrough is in [bookkeeping.md](bookkeeping.md).
- Hosted authentication, an external Supabase migration, provider consent and live sandbox delivery were not exercised. No provider accounts were provisioned.
