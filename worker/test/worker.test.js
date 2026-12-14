// End-to-end test of the Worker with links.et mocked and D1 emulated by node:sqlite.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const MIGRATIONS = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
const migration = (f) => readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8');

function fakeD1(db = new DatabaseSync(':memory:')) {
  for (const f of MIGRATIONS) db.exec(migration(f));
  return {
    raw: db,
    prepare(sql) {
      let args = [];
      const api = {
        bind: (...a) => ((args = a), api),
        first: async () => db.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
      };
      return api;
    },
  };
}

let env;
let linksResponses;
let linksRequests;
const realFetch = globalThis.fetch;
const ORIGIN = 'https://staff.example.com';

beforeEach(() => {
  env = {
    DB: fakeD1(), LINKS_API_KEY: 'vk_test', WAITER_PASSWORD: 'tibs123', ADMIN_PASSWORD: 'boss-pass-99',
    ASSETS: { fetch: async (req) => new Response('asset:' + new URL(req.url).pathname, { headers: { 'Content-Type': 'text/html' } }) },
  };
  linksResponses = [];
  linksRequests = [];
  globalThis.fetch = async (url, init) => {
    linksRequests.push({ url: String(url), init });
    const [status, body] = linksResponses.shift();
    return new Response(JSON.stringify(body), { status });
  };
});
process.on('exit', () => (globalThis.fetch = realFetch));

const call = (path, { method = 'GET', body, cookie, origin = ORIGIN, ip = '10.0.0.1', host = ORIGIN } = {}) =>
  worker.fetch(new Request(host + path, {
    method,
    headers: {
      'Content-Type': 'application/json', 'CF-Connecting-IP': ip,
      ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }), env);

const cookieOf = (res) => (res.headers.get('Set-Cookie') || '').split(';')[0];

async function login(name = 'abebe') {
  const res = await call('/api/login', { method: 'POST', body: { name, password: 'tibs123' } });
  assert.equal(res.status, 200, await res.clone().text());
  return cookieOf(res);
}

async function adminLogin() {
  const res = await call('/api/admin/login', { method: 'POST', body: { password: 'boss-pass-99' } });
  assert.equal(res.status, 200, await res.clone().text());
  return cookieOf(res);
}

function receiptNow(over = {}) {
  return {
    ok: true, providerKey: 'cbe', receiverCheck: { match: true },
    receipt: { source: 'mb-json', status: 'COMPLETED', payerName: 'Abebe K', payerAccount: '1****0398', receiverName: 'Zemba Gazebo Plc', receiverAccount: '1****6348',
      paymentDate: new Date(Date.now() - 60000).toISOString(), reference: 'FT26347TEST1', transferredAmount: 625, ...over },
  };
}
const QR = 'https://mbreciept.cbe.com.et/v2-hfHCxOzP9p4aPbu7HcTw';


test('waiter login: needs name and right password; API needs the session cookie', async () => {
  assert.equal((await call('/api/login', { method: 'POST', body: { name: 'Abebe', password: 'nope' } })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { name: '', password: 'tibs123' } })).status, 400);
  assert.equal((await call('/api/login', { method: 'POST', body: { name: '<script>', password: 'tibs123' } })).status, 400);
  assert.equal((await call('/api/today')).status, 401);
  const res = await call('/api/login', { method: 'POST', body: { name: '  abebe   kebede ', password: 'tibs123' } });
  const setCookie = res.headers.get('Set-Cookie');
  assert.match(setCookie, /^__Host-zemba_waiter=[\w-]{40,};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.equal((await res.json()).name, 'Abebe Kebede');
  const me = await (await call('/api/me', { cookie: cookieOf(res) })).json();
  assert.equal(me.name, 'Abebe Kebede');
  // Only the hash of the token is stored.
  const token = cookieOf(res).split('=')[1];
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(token).n, 0);
});

test('Ethiopic names are accepted', async () => {
  const res = await call('/api/login', { method: 'POST', body: { name: 'አበበ', password: 'tibs123' } });
  assert.equal(res.status, 200);
});

test('waiter cookie does not open the admin API, and admin needs its own password', async () => {
  const waiter = await login();
  assert.equal((await call('/api/admin/summary', { cookie: waiter })).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { password: 'tibs123' } })).status, 401);
  const admin = await adminLogin();
  assert.equal((await call('/api/admin/summary', { cookie: admin })).status, 200);
  assert.equal((await call('/api/today', { cookie: admin })).status, 401, 'admin cookie is not a waiter session');
});

test('admin login is missing until ADMIN_PASSWORD is set', async () => {
  delete env.ADMIN_PASSWORD;
  const res = await call('/api/admin/login', { method: 'POST', body: { password: 'x' } });
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /ADMIN_PASSWORD/);
});

test('logout revokes the session on the server', async () => {
  const c = await login();
  assert.equal((await call('/api/logout', { method: 'POST', body: {}, cookie: c })).status, 200);
  assert.equal((await call('/api/me', { cookie: c })).status, 401);
});

test('repeated wrong passwords lock that IP out, other IPs still work', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call('/api/admin/login', { method: 'POST', body: { password: 'guess' + i } })).status, 401);
  const locked = await call('/api/admin/login', { method: 'POST', body: { password: 'boss-pass-99' } });
  assert.equal(locked.status, 429);
  const other = await call('/api/admin/login', { method: 'POST', body: { password: 'boss-pass-99' }, ip: '10.0.0.2' });
  assert.equal(other.status, 200);
  const failures = env.DB.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login_failed'").get().n;
  assert.equal(failures, 5);
});

test('POST from another origin, or without JSON, is refused', async () => {
  assert.equal((await call('/api/login', { method: 'POST', body: { name: 'A b', password: 'tibs123' }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/login', { method: 'POST', body: { name: 'A b', password: 'tibs123' }, origin: null })).status, 403);
  const res = await worker.fetch(new Request(ORIGIN + '/api/login', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: 'x' }), env);
  assert.equal(res.status, 415);
});

test('verified scan is recorded with the waiter, second scan of same receipt is a duplicate', async () => {
  const c = await login('abebe');
  linksResponses.push([200, receiptNow()]);
  let data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '7', bill: '600' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.tipCents, 2500);

  const sent = JSON.parse(linksRequests[0].init.body);
  assert.equal(linksRequests[0].url, 'https://links.et/api/verify');
  assert.equal(linksRequests[0].init.headers['x-api-key'], 'vk_test');
  assert.equal(sent.url, QR);
  assert.equal(sent.expect.receiverName, 'Zemba Gazebo Plc');
  assert.equal(data.payment.receipt_json, undefined, 'raw receipt is not sent to the phone');
  assert.equal(data.payment.receipt_url, undefined, 'receipt link is not sent to the phone');
  const stored = env.DB.raw.prepare('SELECT receipt_url, receipt_json, waiter_name FROM payments WHERE reference = ?').get('FT26347TEST1');
  assert.equal(stored.receipt_url, QR);
  assert.equal(stored.waiter_name, 'Abebe');
  assert.equal(JSON.parse(stored.receipt_json).receiverName, 'Zemba Gazebo Plc');

  linksResponses.push([200, receiptNow()]);
  data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '9', bill: '600' } })).json();
  assert.equal(data.ok, false);
  assert.equal(data.reasons[0].code, 'duplicate');
  assert.match(data.reasons[0].message, /table 7/);

  const today = await (await call('/api/today', { cookie: c })).json();
  assert.equal(today.myTotalCents, 62500);
  assert.equal(today.verifiedCount, 1);
  assert.equal(today.rejectedCount, 1);
  assert.ok(today.payments.every((p) => p.receipt_url === undefined));
});

test('a waiter sees only their own scans', async () => {
  const a = await login('abebe');
  const b = await login('sara');
  linksResponses.push([200, receiptNow()]);
  await call('/api/verify', { method: 'POST', cookie: a, body: { receiptUrl: QR, table: '1', bill: '625' } });
  const mine = await (await call('/api/today', { cookie: b })).json();
  assert.equal(mine.payments.length, 0);
});

test('admin sees totals, breakdowns, duplicates and the stored receipt link', async () => {
  const a = await login('abebe');
  const b = await login('sara');
  linksResponses.push([200, receiptNow()]);
  await call('/api/verify', { method: 'POST', cookie: a, body: { receiptUrl: QR, table: '7', bill: '600' } });
  linksResponses.push([200, receiptNow()]);
  await call('/api/verify', { method: 'POST', cookie: b, body: { receiptUrl: QR, table: '3', bill: '600' } });
  linksResponses.push([200, receiptNow({ reference: 'FT26347TEST2', transferredAmount: 300 })]);
  await call('/api/verify', { method: 'POST', cookie: b, body: { receiptUrl: QR, table: '3', bill: '300' } });

  const admin = await adminLogin();
  const s = await (await call('/api/admin/summary', { cookie: admin })).json();
  assert.equal(s.totals.total_cents, 92500);
  assert.equal(s.totals.verified, 2);
  assert.equal(s.totals.rejected, 1);
  assert.equal(s.totals.duplicates, 1);
  assert.equal(s.totals.over_cents, 2500);
  assert.deepEqual(s.byWaiter.map((w) => [w.waiter, w.total_cents]), [['Abebe', 62500], ['Sara', 30000]]);
  assert.equal(s.byTable.find((t) => t.table_no === '3').duplicates, 1);
  assert.deepEqual(s.byReason, [{ code: 'duplicate', count: 1 }]);

  const dups = await (await call('/api/admin/payments?status=duplicate', { cookie: admin })).json();
  assert.equal(dups.total, 1);
  assert.equal(dups.payments[0].waiter_name, 'Sara');

  const list = await (await call('/api/admin/payments?q=TEST2', { cookie: admin })).json();
  assert.equal(list.total, 1);
  const detail = await (await call('/api/admin/payments/' + list.payments[0].id, { cookie: admin })).json();
  assert.equal(detail.payment.receipt_url, QR);
  assert.equal(detail.receipt.reference, 'FT26347TEST2');

  const csv = await (await call('/api/admin/export.csv', { cookie: admin })).text();
  assert.equal(csv.trim().split('\r\n').length, 4);
  assert.match(csv, /FT26347TEST2/);
});

test('admin range validation', async () => {
  const admin = await adminLogin();
  assert.equal((await call('/api/admin/summary?from=2026-12-10&to=2026-12-01', { cookie: admin })).status, 400);
  assert.equal((await call('/api/admin/summary?from=2026-13-01', { cookie: admin })).status, 400);
  assert.equal((await call("/api/admin/summary?from=2026-12-01'--", { cookie: admin })).status, 400);
  assert.equal((await call('/api/admin/summary?from=2020-01-01&to=2026-12-01', { cookie: admin })).status, 400);
  assert.equal((await call('/api/admin/summary?from=2026-12-01&to=2026-12-14', { cookie: admin })).status, 200);
});

test('CSV defuses spreadsheet formulas', async () => {
  const c = await login();
  linksResponses.push([200, receiptNow({ payerName: '=HYPERLINK("http://x")' })]);
  await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '1', bill: '625' } });
  const admin = await adminLogin();
  const csv = await (await call('/api/admin/export.csv', { cookie: admin })).text();
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
});

test('admin changes the waiter password: old one stops working, waiters are signed out', async () => {
  const waiter = await login();
  const admin = await adminLogin();
  assert.equal((await call('/api/admin/waiter-password', { method: 'POST', cookie: admin, body: { password: '123' } })).status, 400);
  const r = await (await call('/api/admin/waiter-password', { method: 'POST', cookie: admin, body: { password: 'new-pass-1' } })).json();
  assert.equal(r.revoked, 1);
  assert.equal((await call('/api/me', { cookie: waiter })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { name: 'Abebe', password: 'tibs123' } })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { name: 'Abebe', password: 'new-pass-1' } })).status, 200);
  const act = await (await call('/api/admin/activity', { cookie: admin })).json();
  assert.ok(act.activity.some((a) => a.action === 'waiter_password_changed'));
});

test('admin can list and sign out devices', async () => {
  const waiter = await login('sara');
  const admin = await adminLogin();
  const { sessions } = await (await call('/api/admin/sessions', { cookie: admin })).json();
  assert.equal(sessions.length, 2);
  const w = sessions.find((s) => s.role === 'waiter');
  assert.equal(w.id.length, 16);
  assert.equal((await call('/api/admin/sessions/revoke', { method: 'POST', cookie: admin, body: { id: w.id } })).status, 200);
  assert.equal((await call('/api/me', { cookie: waiter })).status, 401);
  const all = await (await call('/api/admin/sessions/revoke', { method: 'POST', cookie: admin, body: { all: 'waiter' } })).json();
  assert.equal(all.revoked, 0);
});

test('rejected scans are recorded but not counted', async () => {
  const c = await login();
  linksResponses.push([200, receiptNow({ receiverName: 'Merwan Juneydi Abdulkadir', receiverAccount: '1****0016' })]);
  const data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '2', bill: '6' } })).json();
  assert.equal(data.ok, false);
  const row = env.DB.raw.prepare('SELECT status, reason_code FROM payments').get();
  assert.deepEqual({ ...row }, { status: 'rejected', reason_code: 'wrong_receiver' });
});

test('bad input is refused before calling links.et', async () => {
  const c = await login();
  const bad = [
    { receiptUrl: 'https://evil.example/receipt', table: '1', bill: '10' },
    { receiptUrl: 'https://mbreciept.cbe.com.et:8443/x', table: '1', bill: '10' },
    { receiptUrl: QR, table: '', bill: '10' },
    { receiptUrl: QR, table: '<b>', bill: '10' },
    { receiptUrl: QR, table: '1', bill: '0' },
    { receiptUrl: QR, table: '1', bill: '99999999' },
    { image: 'data:image/jpeg;base64,AAAA', table: '1', bill: '10' },
    { table: '1', bill: '10' },
  ];
  for (const body of bad) {
    const res = await call('/api/verify', { method: 'POST', cookie: c, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(linksRequests.length, 0);
});

test('scans per minute are limited per session', async () => {
  const c = await login();
  let last;
  for (let i = 0; i < 21; i++) last = await call('/api/verify', { method: 'POST', cookie: c, body: { table: '1', bill: '10' } });
  assert.equal(last.status, 429);
});

test('slow bank: 202 then poll', async () => {
  const c = await login();
  linksResponses.push([202, { processingStatus: 'queued', requestId: 'r1', statusUrl: '/api/verify/r1' }]);
  linksResponses.push([200, { ...receiptNow(), processingStatus: 'done' }]);
  const data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '3', bill: '625' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(linksRequests[1].url, 'https://links.et/api/verify/r1');
});

test('poll URL on another host is never called with our key', async () => {
  const c = await login();
  linksResponses.push([202, { processingStatus: 'queued', statusUrl: 'https://evil.example/steal' }]);
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '3', bill: '625' } });
  assert.equal(res.status, 503);
  assert.equal(linksRequests.length, 1);
});

test('quota problem is reported as a service error, not a fake receipt', async () => {
  const c = await login();
  linksResponses.push([429, { ok: false, code: 'quota_exceeded' }]);
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '3', bill: '625' } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).serviceError, true);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 0);
});

test('every response carries security headers; pages are served by host', async () => {
  const res = await call('/');
  assert.equal(await res.text(), 'asset:/');
  assert.match(res.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  const api = await call('/api/today');
  assert.match(api.headers.get('Content-Security-Policy'), /default-src 'self'/);
  assert.equal(api.headers.get('Cache-Control'), 'no-store');
  assert.equal(await (await call('/', { host: 'https://admin.example.com' })).text(), 'asset:/admin/');
  assert.equal(await (await call('/app.css', { host: 'https://admin.example.com' })).text(), 'asset:/app.css');
});

test('unexpected errors do not leak details', async () => {
  const c = await login();
  env.DB.prepare = () => { throw new Error('SECRET internal detail'); };
  const res = await call('/api/today', { cookie: c });
  assert.equal(res.status, 500);
  const body = await res.text();
  assert.doesNotMatch(body, /SECRET/);
});

test('migrations upgrade the database as first deployed, keeping its data', () => {
  const db = new DatabaseSync(':memory:');
  // The production database: original schema + receipt_json, created before migrations were tracked.
  db.exec(migration('0001_payments.sql'));
  db.exec(`INSERT INTO payments (created_at, business_day, status, reasons, table_no, bill_cents) VALUES ('2026-12-13T10:00:00Z', '2026-12-13', 'rejected', '[{"code":"too_old","message":"x"}]', '4', 100)`);
  for (const f of MIGRATIONS) db.exec(migration(f)); // re-running 0001 is harmless
  const row = db.prepare('SELECT reason_code, waiter_name FROM payments').get();
  assert.equal(row.reason_code, 'too_old');
  assert.equal(row.waiter_name, null);
});

test('a dropped connection to links.et is retried once with the same idempotency key', async () => {
  const c = await login();
  let n = 0;
  const keys = [];
  globalThis.fetch = async (url, init) => {
    keys.push(init.headers['Idempotency-Key']);
    if (n++ === 0) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return new Response(JSON.stringify(receiptNow()), { status: 200 });
  };
  const data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '8', bill: '500' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.match(keys[0], /^zemba-[0-9a-f]{40}$/);
});

test('a timeout says so, is logged for the admin, and is not retried automatically', async () => {
  const c = await login('yosef');
  let n = 0;
  globalThis.fetch = async () => { n++; const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '8', bill: '500' } });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.kind, 'timeout');
  assert.match(body.error, /within 40 seconds/);
  assert.equal(n, 1);
  const a = env.DB.raw.prepare("SELECT actor, detail FROM audit_log WHERE action = 'verify_service_error'").get();
  assert.equal(a.actor, 'waiter:Yosef');
  assert.match(a.detail, /timeout/);
});

test('links.et 502 "bank has no such receipt" is a rejection, not an outage', async () => {
  const c = await login();
  linksResponses.push([502, { ok: false, providerKey: 'cbe', httpStatus: 500, error: 'upstream returned HTTP 500', cached: false }]);
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '8', bill: '500' } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.reasons[0].code, 'not_found');
  assert.equal(env.DB.raw.prepare("SELECT reason_code FROM payments").get().reason_code, 'not_found');
});

test('admin sets the receiving account: validated, shown, and used for the receiver check', async () => {
  const admin = await adminLogin();
  const post = (body) => call('/api/admin/receiver', { method: 'POST', cookie: admin, body });
  assert.equal((await post({ name: 'X', account: '1000123456348' })).status, 400);
  assert.equal((await post({ name: 'Zemba <b>', account: '1000123456348' })).status, 400);
  assert.equal((await post({ name: 'Zemba Gazebo Plc', account: '6348' })).status, 400);
  assert.equal((await post({ name: 'Zemba Gazebo Plc', account: '1000abc456348' })).status, 400);
  assert.equal((await post({ name: 'Zemba Gazebo Plc', account: '1000123456348', maxAgeMinutes: -1 })).status, 400);
  const waiter = await login();
  assert.equal((await call('/api/admin/receiver', { method: 'POST', cookie: waiter, body: { name: 'Me', account: '1000123456348' } })).status, 401);

  let me = await (await call('/api/admin/me', { cookie: admin })).json();
  assert.equal(me.settings.fromAdmin.account, false);

  const ok = await (await post({ name: '  Zemba   Gazebo Plc ', account: '1000 1234 56348', maxAgeMinutes: '7' })).json();
  assert.equal(ok.ok, true);
  me = await (await call('/api/admin/me', { cookie: admin })).json();
  assert.equal(me.settings.receiverName, 'Zemba Gazebo Plc');
  assert.equal(me.settings.receiverAccount, '1000123456348');
  assert.equal(me.settings.receiverAccountLast4, '6348');
  assert.equal(me.settings.maxAgeMinutes, 7);
  assert.equal(me.settings.fromAdmin.account, true);

  // A receipt paid to that account is accepted.
  linksResponses.push([200, receiptNow({ reference: 'FT26347CH80H' })]);
  const data = await (await call('/api/verify', { method: 'POST', cookie: waiter, body: { receiptUrl: QR, table: '6', bill: '625' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));

  // A different account set by the admin makes the same receipt fail the receiver check, with a warning.
  const w = await (await post({ name: 'Other Shop', account: '1000999990001' })).json();
  assert.match(w.warning, /ending 6348/);
  linksResponses.push([200, receiptNow({ reference: 'FT26347OTHR1' })]);
  const bad = await (await call('/api/verify', { method: 'POST', cookie: waiter, body: { receiptUrl: QR, table: '6', bill: '625' } })).json();
  assert.equal(bad.ok, false);
  assert.equal(bad.reasons[0].code, 'wrong_receiver');

  const act = await (await call('/api/admin/activity', { cookie: admin })).json();
  assert.ok(act.activity.some((a) => a.action === 'receiver_changed'));
});

test('no QR: the waiter is told to have the customer open the receipt', async () => {
  const c = await login();
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { image: 'data:image/jpeg;base64,AAAA', table: '6', bill: '200' } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /show the QR/);
  assert.equal(linksRequests.length, 0);
});

// ---- Telebirr ----
const TB_QR = Buffer.from('80180002060102910201318124000A444c45304b4547594a5763041852').toString('base64'); // shape of the real Telebirr QR (txn DLE0KEGYJW)
function telebirrNow(over = {}) {
  const t = new Date(Date.now() - 60000 + 3 * 3600000); // Addis local time
  const p = (n) => String(n).padStart(2, '0');
  const date = `${p(t.getUTCDate())}-${p(t.getUTCMonth() + 1)}-${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
  return {
    ok: true, providerKey: 'telebirr', resolvedUrl: 'https://transactioninfo.ethiotelecom.et/receipt/DLE0KEGYJW',
    receiverCheck: { match: true, account: 'not_sent', name: 'match' },
    receipt: { source: 'telebirr-html', payerName: 'Elisur Freyesus Zenebe', receiptNo: 'DLE0KEGYJW', serviceFee: '0.87 Birr', paymentDate: date,
      serviceFeeVAT: '0.13 Birr', settledAmount: '5 Birr', payerTelebirrNo: '2519****2823', totalPaidAmount: '6 Birr',
      creditedPartyName: 'Zemba Gazebo', transactionStatus: 'Completed', creditedPartyAccountNo: '2519****4852', ...over },
  };
}

test('Telebirr QR (base64 TLV) gives the transaction number', async () => {
  const { telebirrRefFromQr } = await import('../src/verify.js');
  assert.equal(telebirrRefFromQr(TB_QR), 'DLE0KEGYJW');
  // Exactly what the Telebirr app's "Payment QR code" screen holds (scanned from the user's screenshot).
  assert.equal(telebirrRefFromQr('ODAxODAwMDIwNjAxMDI5MTAyMDEzMTgxMjQwMDBBNDQ0YzQ1MzU0YTU1Mzg1NzU1NGM2MzA0OTY2NQ=='), 'DLE5JU8WUL');
  assert.equal(telebirrRefFromQr('gBgAAgYBApECATGBJAAKRExFMEtFR1lKV2MEGFI='), 'DLE0KEGYJW', 'raw bytes form too');
  assert.equal(telebirrRefFromQr('https://transactioninfo.ethiotelecom.et/receipt/DLE0KEGYJW'), 'DLE0KEGYJW');
  assert.equal(telebirrRefFromQr('DLE0KEGYJW'), 'DLE0KEGYJW');
  assert.equal(telebirrRefFromQr('https://evil.example/receipt/DLE0KEGYJW'), null);
  assert.equal(telebirrRefFromQr('hello world'), null);
  assert.equal(telebirrRefFromQr(Buffer.from('no ref in here at all').toString('base64')), null);
});

test('Telebirr is refused until the admin sets the account name', async () => {
  const c = await login();
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { qr: TB_QR, table: '3', bill: '5' } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Telebirr is not set up/);
  assert.equal(linksRequests.length, 0);
});

test('Telebirr: verified on what the restaurant received, recorded as telebirr', async () => {
  const admin = await adminLogin();
  assert.equal((await call('/api/admin/telebirr', { method: 'POST', cookie: admin, body: { name: 'Z<' } })).status, 400);
  assert.equal((await call('/api/admin/telebirr', { method: 'POST', cookie: admin, body: { name: ' Zemba  Gazebo ' } })).status, 200);
  const me = await (await call('/api/admin/me', { cookie: admin })).json();
  assert.equal(me.settings.telebirrName, 'Zemba Gazebo');
  const c = await login();

  linksResponses.push([200, telebirrNow()]);
  const data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: TB_QR, table: '3', bill: '5' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.payment.amount_cents, 500, 'settled amount, not the 6 Birr total with the fee');
  assert.equal(data.payment.reference, 'DLE0KEGYJW');
  const sent = JSON.parse(linksRequests[0].init.body);
  assert.equal(sent.reference, 'DLE0KEGYJW');
  assert.deepEqual(sent.expect, { receiverName: 'Zemba Gazebo', amount: 5 });
  const row = env.DB.raw.prepare('SELECT method, receipt_url, receiver_name FROM payments').get();
  assert.equal(row.method, 'telebirr');
  assert.equal(row.receipt_url, 'https://transactioninfo.ethiotelecom.et/receipt/DLE0KEGYJW');

  // Same receipt again is a duplicate.
  linksResponses.push([200, telebirrNow()]);
  const dup = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: TB_QR, table: '4', bill: '5' } })).json();
  assert.equal(dup.reasons[0].code, 'duplicate');

  const s = await (await call('/api/admin/summary', { cookie: admin })).json();
  assert.deepEqual(s.byMethod.map((m) => [m.method, m.total_cents]), [['telebirr', 500]]);
});

test('Telebirr: bill above the settled amount, wrong person, or money sent to a bank are rejected', async () => {
  const admin = await adminLogin();
  await call('/api/admin/telebirr', { method: 'POST', cookie: admin, body: { name: 'Zemba Gazebo' } });
  const c = await login();
  linksResponses.push([200, telebirrNow()]);
  let d = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: TB_QR, table: '3', bill: '6' } })).json();
  assert.equal(d.reasons[0].code, 'amount_short');
  linksResponses.push([200, telebirrNow({ receiptNo: 'DLE0KEGYJ2', creditedPartyName: 'Yosef Ayele Eshetu' })]);
  d = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: 'DLE0KEGYJ2', table: '3', bill: '5' } })).json();
  assert.equal(d.reasons[0].code, 'wrong_receiver');
  linksResponses.push([200, telebirrNow({ receiptNo: 'DLE0KEGYJ3', bankAccountNumber: '1000123456789' })]);
  d = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: 'DLE0KEGYJ3', table: '3', bill: '5' } })).json();
  assert.equal(d.reasons[0].code, 'wrong_receiver');
  linksResponses.push([200, telebirrNow({ receiptNo: 'DLE0KEGYJ4', transactionStatus: 'Failed' })]);
  d = await (await call('/api/verify', { method: 'POST', cookie: c, body: { qr: 'DLE0KEGYJ4', table: '3', bill: '5' } })).json();
  assert.equal(d.reasons[0].code, 'not_completed');
});

test('Telebirr server dropping the request is "try again", not a rejection', async () => {
  const admin = await adminLogin();
  await call('/api/admin/telebirr', { method: 'POST', cookie: admin, body: { name: 'Zemba Gazebo' } });
  const c = await login();
  linksResponses.push([502, { ok: false, providerKey: 'telebirr', error: 'This operation was aborted' }]);
  const res = await call('/api/verify', { method: 'POST', cookie: c, body: { qr: TB_QR, table: '3', bill: '5' } });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /Try again/);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 0);
});

test('waiters type only the table number: no bill, whatever was received is recorded', async () => {
  const c = await login();
  linksResponses.push([200, receiptNow({ transferredAmount: 480 })]);
  const data = await (await call('/api/verify', { method: 'POST', cookie: c, body: { receiptUrl: QR, table: '7' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.payment.amount_cents, 48000);
  assert.equal(data.payment.bill_cents, null);
  assert.equal(JSON.parse(linksRequests[0].init.body).expect.amount, undefined);
  const admin = await adminLogin();
  const s = await (await call('/api/admin/summary', { cookie: admin })).json();
  assert.equal(s.totals.total_cents, 48000);
  assert.equal(s.totals.over_cents, 0);
});
