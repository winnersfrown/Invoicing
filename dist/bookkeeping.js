import { h, fill, formatMoney } from './investigation-ui.js';

const button = (label, onclick, primary = false) =>
  h('button', { type: 'button', class: 'button ' + (primary ? 'primary' : 'secondary'), onclick }, label);
const table = (labels, rows) =>
  rows.length
    ? h(
        'div',
        { class: 'table-scroll' },
        h(
          'table',
          {},
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              labels.map((label) => h('th', { scope: 'col' }, label)),
            ),
          ),
          h(
            'tbody',
            {},
            rows.map((row) =>
              h(
                'tr',
                {},
                row.map((value) => h('td', {}, value ?? '—')),
              ),
            ),
          ),
        ),
      )
    : h('p', { class: 'workspace-empty' }, 'No records here yet.');
const tabs = [
  'Journal Entry Workspace',
  'Chart of Accounts',
  'Pending Approvals',
  'Approved Transactions',
  'Export History',
];
export async function booksPage(api, open, selection) {
  const { entries, chart, simulations } = await api.get('/api/bookkeeping');
  const body = h('div'),
    nav = h('div', { class: 'workspace-tools book-tabs', 'aria-label': 'Bookkeeping views' });
  function show(i) {
    selection.tab = i;
    fill(
      nav,
      tabs.map((title, index) => {
        const b = button(title, () => show(index), index === i);
        b.setAttribute('aria-pressed', String(index === i));
        return b;
      }),
    );
    if (i === 1)
      return fill(
        body,
        table(
          ['Code', 'Account', 'Type', 'Verification', 'Source examples'],
          chart.map((a) => [
            a.code,
            a.name,
            a.kind,
            a.verified_at ? 'Verified' : 'Required',
            a.examples.join(', ') || 'Control account',
          ]),
        ),
      );
    const filtered = entries.filter(
      (e) =>
        i === 0 ||
        (i === 2 && e.status === 'Pending Approval') ||
        (i === 3 && ['Approved', 'Exported'].includes(e.status)) ||
        (i === 4 && e.export_status),
    );
    const link = (e) =>
      h(
        'button',
        { type: 'button', class: 'row-action', onclick: () => open(e.id, 'journal') },
        e.invoice_number || 'Open invoice',
      );
    if (i === 4)
      return fill(
        body,
        table(
          ['Invoice', 'Destination', 'Status', 'Attempts', 'Reference', 'Updated'],
          [...filtered, ...simulations]
            .sort((a, b) => new Date(b.exported_at) - new Date(a.exported_at))
            .map((e) => [
              link(e),
              e.destination,
              e.export_status,
              e.attempts,
              e.receipt,
              new Date(e.exported_at).toLocaleString(),
            ]),
        ),
      );
    fill(
      body,
      h(
        'p',
        { class: 'book-hint' },
        i === 2
          ? 'A separate authorized reviewer must decide each submission.'
          : i === 3
            ? 'Only approved entries can be exported. Mock exports simulate a bill locally.'
            : 'Open an invoice to prepare its journal. Review the accounts and any flagged items before submitting.',
      ),
      table(
        ['Invoice', 'Supplier', 'Total', 'Status', 'Revision'],
        filtered.map((e) => [
          link(e),
          e.supplier,
          e.currency ? formatMoney(e.amount, e.currency) : e.amount,
          e.status || 'Not prepared',
          e.revision,
        ]),
      ),
    );
  }
  show(selection.tab);
  return [nav, body];
}

function download(file) {
  const url = URL.createObjectURL(new Blob([file], { type: 'text/csv;charset=utf-8' }));
  const link = h('a', { href: url, download: 'sorikano-journal.csv' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function journalPanel(api, invoice, editable) {
  const path = '/api/invoices/' + invoice.id + '/bookkeeping';
  const panel = h('section', { class: 'book-journal', 'data-ev': 'journal', tabindex: '-1' });
  const title = h('h3', {}, 'Suggested Journal Entry');
  const status = h('p', { role: 'status', class: 'match-message' });
  const content = h('div');
  fill(panel, title, status, content);
  async function refresh() {
    try {
      const { entry, accounts, stale, canDecide, senior, delivery } = await api.get(path);
      const revision = entry?.revision ?? 0;
      function action(label, name, values = () => ({}), primary = false) {
        return button(
          label,
          async () => {
            content.inert = true;
            status.textContent = 'Saving…';
            try {
              const result = await api.send('POST', path, { action: name, revision, ...values() });
              if (result.file) download(result.file);
              status.textContent = result.status;
              await refresh();
            } catch (e) {
              status.textContent = e.message;
            } finally {
              content.inert = false;
            }
          },
          primary,
        );
      }
      const prepare = action(entry ? 'Prepare new draft' : 'Prepare draft', 'prepare', undefined, true);
      if (!entry)
        return fill(
          content,
          h(
            'p',
            {},
            !accounts.length
              ? 'A verified company chart is required. Ask your accounting lead to configure it.'
              : 'Suggest ledger accounts from your chart and previously approved entries.',
          ),
          editable ? prepare : 'Invoice is inactive.',
        );
      const { journal: j, note, decision } = entry.snapshot;
      const draft = editable && !stale && ['Draft', 'Needs Review'].includes(entry.status);
      const money = (cents) => formatMoney((cents / 100).toFixed(2), j.currency || '');
      const choices = [];
      const name = (code) =>
        code ? [code, accounts.find((a) => a.code === code)?.name].filter(Boolean).join(' · ') : 'Unclassified';
      const rows = j.rows.map((r, i) => {
        const rec = j.suggestions[i];
        const account =
          draft && rec
            ? h(
                'select',
                { 'aria-label': 'Account for line ' + (i + 1) },
                h('option', { value: '' }, 'Choose account'),
                accounts
                  .filter((a) => !['tax', 'payable'].includes(a.kind))
                  .map((a) => h('option', { value: a.code }, name(a.code))),
              )
            : null;
        if (account) {
          account.value = r.account ?? '';
          choices.push(account);
        }
        return [
          r.description,
          account ?? name(r.account),
          r.debit ? money(r.debit) : '—',
          r.credit ? money(r.credit) : '—',
          rec
            ? h(
                'div',
                { class: 'book-why' },
                h('strong', {}, name(rec.code) + ' · ' + rec.confidence),
                h('div', {}, rec.why),
                rec.history.length > 0 && h('div', {}, 'Prior invoices · ' + rec.history.join(', ')),
                rec.alternatives.length > 0 && h('div', {}, 'Alternatives · ' + rec.alternatives.map(name).join(', ')),
              )
            : 'Chart control',
        ];
      });
      rows.push(['Totals', '', money(j.debit), money(j.credit), '']);
      const reason = h('textarea', {
        rows: 2,
        maxlength: 1200,
        'aria-label': 'Review note',
        placeholder: 'Explain overrides, tax treatment or judgment…',
      });
      reason.value = draft ? note : '';
      const controls = h('div', { class: 'actions book-tabs' });
      const recoverable = h('input', { type: 'checkbox', checked: !!entry.snapshot.recoverable });
      const taxed = j.rows.length > j.choices.length + 1;
      const invalidate =
        (editable || invoice.status === 'superseded') &&
        senior &&
        stale &&
        entry.status === 'Approved' &&
        (!delivery || delivery.status === 'Failed');
      const blocked = j.flags.some((f) => f.blocks);
      if (invalidate) {
        reason.placeholder = 'Enter the reason for withdrawing approval';
        controls.append(action('Invalidate approval', 'invalidate', () => ({ note: reason.value })));
      } else if (senior && delivery?.destination === 'csv' && delivery.status === 'Exported') {
        controls.append(action('Download original CSV again', 'download'));
      } else if (editable && (stale || entry.status === 'Rejected') && !entry.approved_by) controls.append(prepare);
      else if (draft) {
        const save = action('Save changes', 'save', () => ({
          recoverable: taxed && recoverable.checked,
          choices: choices.map((a) => a.value || null),
          note: reason.value,
        }));
        const submit = action('Submit for approval', 'submit', undefined, true);
        submit.disabled = blocked || (taxed && !recoverable.checked) || (!!j.flags.length && !note);
        for (const input of [...choices, reason, recoverable])
          input.addEventListener('input', () => {
            submit.disabled = true;
            status.textContent = 'Save your changes before submitting.';
          });
        controls.append(save, submit);
      } else if (entry.status === 'Pending Approval' && !stale && editable) {
        if (canDecide)
          controls.append(
            action('Approve', 'approve', () => ({ note: reason.value }), true),
            action('Reject with reason', 'reject', () => ({ note: reason.value })),
          );
        else controls.append('Awaiting an independent authorized reviewer.');
      } else if (entry.status === 'Approved' && senior && !stale && !delivery && editable) {
        for (const [destination, label] of [
          ['csv', 'Download CSV'],
          ['mock-quickbooks', 'Simulate QuickBooks'],
          ['mock-xero', 'Simulate Xero'],
        ])
          controls.append(action(label, 'export', () => ({ destination })));
      }
      fill(
        content,
        h(
          'p',
          {},
          h('strong', {}, entry.status + ' · Revision ' + revision),
          ' · Confidence reflects example similarity. Verify all coding.',
        ),
        stale && h('p', { role: 'alert' }, 'Source evidence or accounts changed. This version is locked.'),
        table(['Item', 'Account', 'Debit', 'Credit', 'AI suggestion'], rows),
        j.flags.map((f) =>
          h('p', { class: 'check' }, h('strong', {}, f.kind + (f.blocks ? ' · Blocked' : '')), ' — ' + f.text),
        ),
        draft && j.flags.length > 0 && h('p', {}, 'Resolve blockers and save a note for any remaining review items.'),
        !draft && note && h('p', {}, 'Preparer · ' + note),
        decision && h('p', {}, 'Decision · ' + decision),
        draft && taxed && h('label', {}, recoverable, ' All input tax is recoverable under the configured policy'),
        !draft && taxed && entry.snapshot.recoverable && h('p', {}, 'Preparer confirmed full input tax recovery.'),
        (invalidate || draft || (entry.status === 'Pending Approval' && canDecide && !stale && editable)) && reason,
        entry.status === 'Approved' &&
          !delivery &&
          h(
            'p',
            {},
            'Simulations only check local mapping for positive, tax-free bills. They do not confirm provider acceptance or consume the export.',
          ),
        delivery && h('p', {}, [delivery.destination, delivery.status, delivery.receipt].filter(Boolean).join(' · ')),
        controls,
      );
    } catch (e) {
      fill(content, h('p', { role: 'alert' }, e.message), button('Reload journal', refresh));
    }
  }
  refresh();
  return panel;
}
