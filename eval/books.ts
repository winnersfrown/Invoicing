import { demoChart } from '../tests-server/db/demo-chart.ts';
// Deterministic fictional invoices. Split labels live here, never in the classifier.
import { strict as assert } from 'node:assert';
import { setup, invoiceBody, poBody } from '../tests-server/api/helpers.ts';
import { centsToMoney as money } from '../server/contracts/index.ts';
import type { Journal } from '../server/books/engine.ts';

import { holdout } from './books-holdout.ts';
const examples: [string | null, string[], string[]][] = [
  [
    '1200',
    ['wholesale merchandise', 'raw materials'],
    [
      'resale stock',
      'merchandise for resale',
      'inventory replenishment',
      'packaged raw materials',
      'wholesale inventory',
    ],
  ],
  [
    '1300',
    ['advance rent', 'prepaid insurance'],
    ['insurance prepaid annually', 'rent in advance', 'annual premium coverage', 'prepaid support', 'prepaid hosting'],
  ],
  [
    '1500',
    ['production machinery', 'capital equipment'],
    [
      'warehouse forklift',
      'new industrial equipment',
      'workstation server hardware',
      'factory production machinery',
      'capital equipment purchase',
    ],
  ],
  [
    '6100',
    ['copy paper', 'envelopes'],
    ['recycled printer toner', 'padded envelopes', 'ruled notebooks', 'ink cartridge set', 'A4 paper reams'],
  ],
  [
    '6200',
    ['cloud storage', 'saas license'],
    ['software renewal', 'web hosting', 'SaaS user license', 'subscription for software', 'secure cloud storage'],
  ],
  [
    '6300',
    ['promotional banners', 'marketing'],
    [
      'digital marketing',
      'paid advertising campaign',
      'social media strategy plan',
      'sponsored ads online',
      'promotional banner printing',
    ],
  ],
  [
    '6400',
    ['natural gas', 'internet service'],
    ['metered electricity', 'broadband connectivity', 'water utility bill', 'office internet service', 'gas supply'],
  ],
  [
    '6500',
    ['shipping', 'freight'],
    ['freight charges', 'priority shipping', 'international courier', 'postage stamps', 'express delivery fee'],
  ],
  [
    '6600',
    ['consulting', 'audit fees'],
    [
      'legal advisory fees',
      'financial audit fees',
      'outsourced bookkeeping',
      'accounting consultation',
      'technical consulting',
    ],
  ],
  [null, ['service', 'general'], ['miscellaneous', 'fee', 'reimbursement', 'items supplied', 'project work']],
  [null, ['parts', 'general goods'], ['assorted goods', 'repair', 'retainer', 'advance', 'monthly plan']],
  [null, ['setup', 'support'], ['support', 'maintenance', 'miscellaneous charge', 'custom project', 'contract']],
];
function scenarios(split: string) {
  const held = split !== 'development';
  return Array.from({ length: 120 }, (_, n) => {
    const [expectedLabel, dev, test] = examples[Math.floor(n / 10)];
    const options = held ? test : dev;
    const batch = holdout[Math.floor(n / 10)];
    const label = split === 'held-out' ? batch[0] : expectedLabel;
    const description =
      split === 'held-out'
        ? batch[1 + (n % 10)]!
        : options[n % options.length] + (n % 10 >= 5 ? (held ? ' - regional depot' : ' - HQ') : '');
    const quantity = (n % 8) + 1,
      unit = 197 + (((n + 1) * (split === 'held-out' ? 937 : held ? 719 : 451)) % 95000);
    const subtotal = unit * quantity;
    const rate = [0, 5, 8, 10][n % 4],
      tax = Math.floor((subtotal * rate + 50) / 100);
    const currency = ['USD', 'CAD', 'EUR', 'GBP', 'AUD'][n % 5];
    const invoice_number = split.toUpperCase() + '-' + n;
    const supplier_name = (split === 'held-out' ? 'Cobalt' : held ? 'Spruce' : 'Amber') + ' Trading ' + n;
    const lines = [
      {
        sku: 'ITEM-' + n,
        description,
        quantity,
        unit_price: money(unit),
        line_total: money(subtotal),
        tax_amount: money(tax),
      },
    ];
    return {
      label,
      description,
      expected: subtotal + tax,
      rate,
      data: {
        supplier_name,
        invoice_number,
        currency,
        lines,
        subtotal: money(subtotal),
        tax_amount: money(tax),
        total_amount: money(subtotal + tax),
      },
    };
  });
}
const env = await setup();
try {
  for (const split of ['development', 'validation', 'held-out']) {
    const scores = {
      split,
      cases: 0,
      unambiguous: 0,
      correct: 0,
      suggested: 0,
      coveredUnambiguous: 0,
      ambiguousAbstentions: 0,
      balanced: 0,
      invalidBlocked: 0,
      repeatBlocked: 0,
      exports: 0,
    };
    for (const { label, data, expected, rate } of scenarios(split)) {
      const { reviewer: user, secondReviewer: senior, id: org } = await env.newOrg();
      await demoChart(env.db, org);
      await env.db.query('insert into book_approvers values ($1,$2)', [org, senior]);
      const { supplier_name, currency, lines, tax_amount, total_amount } = data;
      assert.equal(
        (
          await env.call('POST', '/api/purchase-orders', {
            user,
            body: poBody({
              supplier_name,
              currency,
              lines: lines.map((l) => ({ ...l, tax_amount: null })),
              tax_amount,
              total_amount,
            }),
          })
        ).status,
        201,
      );
      const resp = await env.call('POST', '/api/invoices', { user, body: invoiceBody(data) });
      assert.equal(resp.status, 201);
      const id = resp.body.data.id,
        path = '/api/invoices/' + id + '/bookkeeping';
      const send = async (action: string, revision: number, who = user, values = {}) =>
        env.call('POST', path, { user: who, body: { action, revision, ...values } });
      assert.equal((await send('prepare', 0)).status, 200);
      const j: Journal = (await env.call('GET', path, { user })).body.data.entry.snapshot.journal;
      scores.cases++;
      if (j.choices[0]) scores.suggested++;
      if (label) {
        scores.unambiguous++;
        if (j.choices[0]) scores.coveredUnambiguous++;
        if (j.choices[0] === label) scores.correct++;
      } else if (!j.choices[0]) scores.ambiguousAbstentions++;
      if (
        j.debit === expected &&
        j.credit === expected &&
        j.rows[0].debit === Math.round(Number(data.subtotal) * 100) &&
        (!rate || j.rows[1].debit === Math.round(Number(tax_amount) * 100))
      )
        scores.balanced++;
      // Supply a human decision *after* scoring even for ambiguous inputs.
      assert.equal(
        (
          await send('save', 1, user, {
            choices: [label ?? '6600'],
            recoverable: true,
            note: 'Fixture policy reviewed',
          })
        ).status,
        200,
      );
      assert.equal((await send('submit', 2)).status, 200, JSON.stringify(j.flags));
      // Simulate an invalid source mutation between submission and approval in the disposable database.
      const bad = [
        'total_amount=total_amount+1',
        'tax_amount=tax_amount+1',
        'subtotal=null',
        "currency='EUR'",
        'invoice_date=null',
      ][scores.cases % 5];
      const mutation = bad.includes('currency') && currency === 'EUR' ? "currency='USD'" : bad;
      await env.db.query('update invoices set ' + mutation + ' where id=$1', [id]);
      if ((await send('approve', 3, senior)).status === 409) scores.invalidBlocked++;
      await env.db.query(
        "update invoices set total_amount=$1,tax_amount=$2,subtotal=$3,currency=$4,invoice_date='2026-11-01' where id=$5",
        [total_amount, tax_amount, data.subtotal, currency, id],
      );
      assert.equal((await send('prepare', 3)).status, 200);
      assert.equal(
        (
          await send('save', 4, user, {
            choices: [label ?? '6600'],
            recoverable: true,
            note: 'Rechecked after correction',
          })
        ).status,
        200,
      );
      assert.equal((await send('submit', 5)).status, 200);
      assert.equal((await send('approve', 6, senior)).status, 200);
      const destination = ['csv', 'mock-xero', 'mock-quickbooks'][scores.cases % 3];
      if (destination !== 'csv')
        assert.equal((await send('export', 7, senior, { destination })).status, rate ? 409 : 200);
      assert.equal((await send('export', 7, senior, { destination: 'csv' })).status, 200);
      scores.exports++;
      const repeat = await send('export', 8, senior, { destination: 'csv' });
      const count = await env.db.query(
        'select request_id from book_exports where organization_id=$1 and invoice_id=$2',
        [org, id],
      );
      if (repeat.status === 409 && count.length === 1) scores.repeatBlocked++;
    }
    console.log(JSON.stringify(scores));
    assert.equal(scores.balanced, scores.cases);
    assert.equal(scores.repeatBlocked, scores.cases);
    assert.equal(scores.invalidBlocked, scores.cases);
    if (scores.correct / scores.unambiguous < 0.95) process.exitCode = 1;
  }
} finally {
  await env.close();
}
