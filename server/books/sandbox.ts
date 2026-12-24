// One OAuth grant per operator-initiated sandbox export. No tokens persisted.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { z } from 'zod';
import { asUser, pgDb, type Db } from '../db/index.ts';
import { authenticate, supabaseVerifier } from '../services/auth.ts';
import { canonical, sha256 } from '../services/util.ts';
import { bill } from './adapters.ts';
import { supabaseStorage } from '../services/storage.ts';
import { reserve, deliver, type Outcome } from './service.ts';
import type { Journal } from './engine.ts';

const config = z.strictObject({
  organization: z.uuid(),
  invoice: z.uuid(),
  revision: z.int().positive(),
  supplier: z.string().min(1),
  currency: z.string().length(3),
  provider: z.enum(['xero', 'quickbooks']),
  tenant: z.string().min(1),
  contact: z.string().min(1),
  accounts: z.record(z.string(), z.string().min(1)),
});
type Config = z.infer<typeof config>;
const redirect = 'http://localhost:48571/callback';
const auth = {
  quickbooks: [
    'https://appcenter.intuit.com/connect/oauth2',
    'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    'com.intuit.quickbooks.accounting',
  ],
  xero: [
    'https://login.xero.com/identity/connect/authorize',
    'https://identity.xero.com/connect/token',
    'accounting.invoices accounting.settings.read',
  ],
};
function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error('Missing configuration');
  return value;
}
export function validCallback(url: URL, state: string, m: Pick<Config, 'tenant' | 'provider'>) {
  return (
    url.pathname === '/callback' &&
    url.searchParams.get('state') === state &&
    !!url.searchParams.get('code') &&
    (m.provider === 'xero' || url.searchParams.get('realmId') === m.tenant)
  );
}
async function oauth(m: Config) {
  const client = required('BOOKS_CLIENT_ID'),
    secret = required('BOOKS_CLIENT_SECRET');
  const state = randomBytes(32).toString('hex');
  const [endpoint, tokenUrl, scope] = auth[m.provider];
  const query = new URLSearchParams({ response_type: 'code', redirect_uri: redirect, client_id: client, scope, state });
  const code = await new Promise<string>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    };
    const timer = setTimeout(() => {
      stop();
      reject(Error('Timeout'));
    }, 180000);
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', redirect);
      if (req.method !== 'GET' || req.headers.host !== 'localhost:48571' || !validCallback(url, state, m)) {
        res.writeHead(400).end('Invalid callback');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        Connection: 'close',
      });
      res.end('Authorization received. Return to the terminal.', stop);
      resolve(url.searchParams.get('code')!);
    });
    server.once('error', () => {
      clearTimeout(timer);
      reject(Error('Listener unavailable'));
    });
    server.listen(48571, '127.0.0.1', () =>
      console.log('Authorize only the configured test company', endpoint + '?' + query),
    );
  });
  const response = await fetch(tokenUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Basic ' + Buffer.from(client + ':' + secret).toString('base64'),
      Accept: 'application/json',
    },
    body: new URLSearchParams({ code, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  if (!response.ok) throw Error('Authorization failed');
  return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token;
}
const xero = 'https://api.xero.com/api.xro/2.0/';
export async function preflight(m: Config, token: string, http = fetch) {
  if (m.provider === 'quickbooks') {
    if (!/^\d+$/.test(m.tenant)) throw Error('Invalid sandbox realm');
    return;
  }
  z.uuid().parse(m.tenant);
  const check = await http(xero + 'Organisation', {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Xero-tenant-id': m.tenant, Accept: 'application/json' },
  });
  if (!check.ok) throw Error('Unknown tenant');
  const orgs = (await check.json()).Organisations;
  if (
    orgs?.length !== 1 ||
    orgs[0].IsDemoCompany !== true ||
    orgs[0].OrganisationID !== m.tenant ||
    orgs[0].BaseCurrency !== m.currency
  )
    throw Error('Requires matching Xero demo company');
}
function mapped(j: Journal, m: Config) {
  if (
    j.supplier !== m.supplier ||
    j.rows.length !== j.choices.length + 1 ||
    j.rows.some((r) => r.debit + r.credit <= 0)
  )
    throw Error('Sandbox bills require verified supplier and positive tax-free line items');
  return bill(m.provider, j, m);
}
export async function postTestBill(m: Config, j: Journal, token: string, key: string, http = fetch): Promise<Outcome> {
  const isXero = m.provider === 'xero';
  await preflight(m, token, http);
  const path = isXero
    ? xero + 'Invoices'
    : 'https://sandbox-quickbooks.api.intuit.com/v3/company/' + m.tenant + '/bill?requestid=' + key;
  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (isXero) Object.assign(headers, { 'Xero-tenant-id': m.tenant, 'Idempotency-Key': key });
  const response = await http(path, {
    method: isXero ? 'PUT' : 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify(mapped(j, m)),
  });
  if ([401, 429].includes(response.status)) return { status: 'Failed' };
  if (!response.ok) return { status: 'Unknown' };
  const data = await response.json();
  const receipt = isXero ? data.Invoices?.[0] : data.Bill;
  const id = isXero ? receipt?.InvoiceID : receipt?.Id;
  const total = isXero ? receipt?.Total : receipt?.TotalAmt;
  if (
    !id ||
    receipt.HasErrors ||
    Math.round(total * 100) !== j.credit ||
    (isXero ? receipt.CurrencyCode : receipt.CurrencyRef?.value) !== j.currency
  )
    return { status: 'Unknown' };
  return { status: 'Exported', receipt: String(id) };
}
export async function runSandbox() {
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL || required('BOOKS_SANDBOX') !== 'confirmed')
    throw Error('Disabled');
  const m = config.parse(JSON.parse(required('BOOKS_MAPPING')));
  const db = pgDb(),
    verify = supabaseVerifier(required('SUPABASE_URL'), required('SUPABASE_ANON_KEY'));
  const caller = await authenticate(db, verify, 'Bearer ' + required('BOOKS_REVIEWER_TOKEN'));
  if (caller.orgId !== m.organization) throw Error('Wrong organization');
  const run = <T>(fn: (tx: Db) => Promise<T>) => db.transaction((tx) => asUser(tx, caller.userId, () => fn(tx)));
  const storage = supabaseStorage(required('SUPABASE_URL'), required('SUPABASE_SERVICE_ROLE_KEY'));
  const token = await oauth(m);
  await preflight(m, token);
  const { requestId } = await run(async (tx) => {
    const record = await reserve(tx, caller, m.invoice, m.provider, m.revision, sha256(canonical(m)), storage);
    mapped(record.j, m);
    return record;
  });
  console.log('Reservation', requestId);
  const outcome = await run((tx) =>
    deliver(tx, caller, m.invoice, requestId, storage, (j) => postTestBill(m, j, token, requestId)),
  );
  console.log(outcome);
  if (outcome.status !== 'Exported') process.exitCode = 1;
}
