import type { Journal } from './engine.ts';
import { centsToMoney } from '../contracts/index.ts';
import { fail } from '../services/util.ts';

export function csv(j: Journal) {
  const quote = (v: string | null) => {
    const s = v ?? '';
    return '"' + (/^[\s\u0000-\u001f]*[=+@-]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
  };
  return [
    'Invoice,Supplier,Date,Currency,Account,Description,Debit,Credit',
    ...j.rows.map((r) =>
      [
        j.number,
        j.supplier,
        j.date,
        j.currency,
        r.account,
        r.description,
        centsToMoney(r.debit),
        centsToMoney(r.credit),
      ]
        .map(quote)
        .join(','),
    ),
  ].join('\r\n');
}
export type Provider = 'quickbooks' | 'xero';
export type Mapping = { accounts: Record<string, string>; contact: string; currency: string };
export function bill(provider: Provider, j: Journal, m: Mapping) {
  // Shared by local simulations and both sandbox providers. CSV is independent.
  if (j.rows.length !== j.choices.length + 1)
    fail('conflict', 'QuickBooks and Xero support tax-free bills only in this pilot. Use CSV for tax entries.');
  const payableRow = j.rows.at(-1);
  if (
    !j.choices.length ||
    !payableRow ||
    payableRow.credit <= 0 ||
    payableRow.debit !== 0 ||
    j.rows.slice(0, -1).some((r) => r.debit <= 0 || r.credit !== 0)
  )
    fail('conflict', 'QuickBooks and Xero require positive bill lines and one payable credit. Use CSV instead.');
  const map = (code: string | null) => {
    if (!code || !Object.hasOwn(m.accounts, code) || !m.accounts[code]?.trim())
      return fail('conflict', 'Missing account mapping.');
    return m.accounts[code];
  };
  if (!m.contact || m.currency !== j.currency) fail('conflict', 'Verify supplier and currency mapping.');
  const items = j.rows.filter((r) => r.debit > 0);
  const payable = map(j.rows.at(-1)?.account ?? null);
  if (provider === 'quickbooks')
    return {
      VendorRef: { value: m.contact },
      APAccountRef: { value: payable },
      CurrencyRef: { value: j.currency },
      DocNumber: j.number,
      TxnDate: j.date,
      Line: items.map((r) => ({
        DetailType: 'AccountBasedExpenseLineDetail',
        Description: r.description,
        Amount: r.debit / 100,
        AccountBasedExpenseLineDetail: { AccountRef: { value: map(r.account) } },
      })),
    };
  // Xero controls the accounts payable leg on ACCPAY documents.
  if (payable !== 'ACCPAY') fail('conflict', 'Verify Xero payable mapping.');
  return {
    Invoices: [
      {
        Type: 'ACCPAY',
        Status: 'DRAFT',
        Contact: { ContactID: m.contact },
        Date: j.date,
        InvoiceNumber: j.number,
        CurrencyCode: j.currency,
        LineAmountTypes: 'NoTax',
        LineItems: items.map((r) => ({
          Description: r.description,
          Quantity: 1,
          UnitAmount: r.debit / 100,
          AccountCode: map(r.account),
        })),
      },
    ],
  };
}
export function simulate(provider: Provider, j: Journal) {
  return bill(provider, j, {
    accounts: Object.fromEntries(
      j.rows.map((r) => [r.account!, r.credit && provider === 'xero' ? 'ACCPAY' : 'demo-' + r.account]),
    ),
    contact: 'demo-contact',
    currency: j.currency!,
  });
}
