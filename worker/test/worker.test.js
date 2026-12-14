// End-to-end test of the Worker with links.et mocked and D1 emulated by node:sqlite.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return {
    prepare(sql) {
      let args = [];
      const api = {
        bind: (...a) => ((args = a), api),
        first: async () => db.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        run: async () => db.prepare(sql).run(...args),
      };
      return api;
    },
  };
}

let env;
let linksResponses;
let linksRequests;
const realFetch = globalThis.fetch;

beforeEach(() => {
  env = { DB: fakeD1(), LINKS_API_KEY: 'vk_test', WAITER_PASSWORD: 'tibs123', SESSION_SECRET: 'x'.repeat(32), ALLOWED_ORIGINS: 'https://elizura.github.io' };
  linksResponses = [];
  linksRequests = [];
  globalThis.fetch = async (url, init) => {
    linksRequests.push({ url: String(url), init });
    const [status, body] = linksResponses.shift();
    return new Response(JSON.stringify(body), { status });
  };
});
process.on('exit', () => (globalThis.fetch = realFetch));

const call = (path, { method = 'GET', body, token } = {}) =>
  worker.fetch(new Request('https://w.example' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: 'https://elizura.github.io', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env);

async function login() {
  const res = await call('/api/login', { method: 'POST', body: { password: 'tibs123' } });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

function receiptNow(over = {}) {
  return {
    ok: true, providerKey: 'cbe', receiverCheck: { match: true },
    receipt: { source: 'mb-json', status: 'COMPLETED', payerName: 'Abebe K', payerAccount: '1****0398', receiverName: 'Zemba Gazebo Plc', receiverAccount: '1****6348',
      paymentDate: new Date(Date.now() - 60000).toISOString(), reference: 'FT26347TEST1', transferredAmount: 625, ...over },
  };
}
const QR = 'https://mbreciept.cbe.com.et/v2-hfHCxOzP9p4aPbu7HcTw';

test('login rejects wrong password and API needs a token', async () => {
  assert.equal((await call('/api/login', { method: 'POST', body: { password: 'nope' } })).status, 401);
  assert.equal((await call('/api/day')).status, 401);
});

test('verified scan is added to today, second scan of same receipt is a duplicate', async () => {
  const token = await login();
  linksResponses.push([200, receiptNow()]);
  let res = await call('/api/verify', { method: 'POST', token, body: { receiptUrl: QR, table: '7', bill: '600' } });
  let data = await res.json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.tipCents, 2500);

  const sent = JSON.parse(linksRequests[0].init.body);
  assert.equal(linksRequests[0].url, 'https://links.et/api/verify');
  assert.equal(linksRequests[0].init.headers['x-api-key'], 'vk_test');
  assert.equal(sent.url, QR);
  assert.equal(sent.expect.receiverName, 'Zemba Gazebo Plc');
  assert.equal(data.payment.receipt_json, undefined, 'raw receipt is not sent back to the phone');
  const stored = await env.DB.prepare('SELECT receipt_url, receipt_json FROM payments WHERE reference = ?').bind('FT26347TEST1').first();
  assert.equal(stored.receipt_url, QR);
  assert.equal(JSON.parse(stored.receipt_json).receiverName, 'Zemba Gazebo Plc');

  linksResponses.push([200, receiptNow()]);
  data = await (await call('/api/verify', { method: 'POST', token, body: { receiptUrl: QR, table: '9', bill: '600' } })).json();
  assert.equal(data.ok, false);
  assert.equal(data.reasons[0].code, 'duplicate');
  assert.match(data.reasons[0].message, /table 7/);

  const day = await (await call('/api/day', { token })).json();
  assert.equal(day.totalCents, 62500);
  assert.equal(day.verifiedCount, 1);
  assert.equal(day.rejectedCount, 1);
});

test('rejected scans are recorded but not counted', async () => {
  const token = await login();
  linksResponses.push([200, receiptNow({ receiverName: 'Merwan Juneydi Abdulkadir', receiverAccount: '1****0016' })]);
  const data = await (await call('/api/verify', { method: 'POST', token, body: { receiptUrl: QR, table: '2', bill: '6' } })).json();
  assert.equal(data.ok, false);
  const day = await (await call('/api/day', { token })).json();
  assert.equal(day.totalCents, 0);
  assert.equal(day.rejectedCount, 1);
});

test('non-CBE QR links are refused before calling links.et', async () => {
  const token = await login();
  const res = await call('/api/verify', { method: 'POST', token, body: { receiptUrl: 'https://evil.example/receipt', table: '1', bill: '10' } });
  assert.equal(res.status, 400);
  assert.equal(linksRequests.length, 0);
});

test('slow bank: 202 then poll', async () => {
  const token = await login();
  linksResponses.push([202, { processingStatus: 'queued', requestId: 'r1', statusUrl: '/api/verify/r1' }]);
  linksResponses.push([200, { ...receiptNow(), processingStatus: 'done' }]);
  const data = await (await call('/api/verify', { method: 'POST', token, body: { receiptUrl: QR, table: '3', bill: '625' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(linksRequests[1].url, 'https://links.et/api/verify/r1');
});

test('photo fallback reads upstream.result', async () => {
  const token = await login();
  linksResponses.push([200, { ok: true, source: 'image', detected: { provider: 'cbe' }, upstream: { attempted: true, url: QR, result: receiptNow() } }]);
  const data = await (await call('/api/verify', { method: 'POST', token, body: { image: 'data:image/jpeg;base64,AAAA', table: '5', bill: '625' } })).json();
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(linksRequests[0].url, 'https://links.et/api/verify-image');
});

test('quota problem is reported as a service error, not a fake receipt', async () => {
  const token = await login();
  linksResponses.push([429, { ok: false, code: 'quota_exceeded' }]);
  const res = await call('/api/verify', { method: 'POST', token, body: { receiptUrl: QR, table: '3', bill: '625' } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).serviceError, true);
});

test('CORS only for allowed origin', async () => {
  const res = await worker.fetch(new Request('https://w.example/api/day', { method: 'OPTIONS', headers: { Origin: 'https://elizura.github.io' } }), env);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://elizura.github.io');
  const bad = await worker.fetch(new Request('https://w.example/api/day', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), env);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});

test('migration adds receipt_json to a database made with the old schema', () => {
  const db = new DatabaseSync(':memory:');
  const old = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').replace(/,\n\s*receipt_json[^\n]*\n/, '\n');
  db.exec(old);
  assert.ok(!db.prepare('PRAGMA table_info(payments)').all().some((c) => c.name === 'receipt_json'));
  db.exec(readFileSync(new URL('../migrations/0001_receipt_json.sql', import.meta.url), 'utf8'));
  assert.ok(db.prepare('PRAGMA table_info(payments)').all().some((c) => c.name === 'receipt_json'));
});
