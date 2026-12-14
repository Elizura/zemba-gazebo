// The Node server runs the same app as the Worker: check it end to end over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, buildEnv } from '../server.js';
import { migrate, backup } from '../sqlite-d1.js';

let server, base, db;
mkdirSync(fileURLToPath(new URL('../../site-test/', import.meta.url)), { recursive: true });
writeFileSync(fileURLToPath(new URL('../../site-test/index.html', import.meta.url)), '<p>public site</p>');
before(async () => {
  db = new DatabaseSync(':memory:');
  migrate(db, fileURLToPath(new URL('../../worker/migrations/', import.meta.url)), () => {});
  server = createServer(buildEnv({ WAITER_PASSWORD: 'tibs123', ADMIN_PASSWORD: 'boss-pass-99', LINKS_API_KEY: 'k' }, db), { siteDir: fileURLToPath(new URL('../../site-test', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); rmSync(fileURLToPath(new URL('../../site-test/', import.meta.url)), { recursive: true, force: true }); });

// Raw HTTP so the Host header can be set, the way Caddy forwards it.
function raw(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers: { Host: 'staff.example.com', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const post = (path, body, headers = {}) => raw(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://staff.example.com', 'X-Forwarded-Proto': 'https', ...headers }, body: JSON.stringify(body) });

test('the public domain gets the website, not the staff app', async () => {
  const home = await raw('/', { headers: { Host: 'zemba.example.com' } });
  assert.equal(home.status, 200);
  assert.match(home.text, /public site/);
  assert.equal((await raw('/api/me', { headers: { Host: 'www.zemba.example.com' } })).status, 404);
  assert.equal((await raw('/admin/', { headers: { Host: 'zemba.example.com' } })).status, 404);
});

test('serves the waiter page and admin page with security headers', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Zemba payments/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const admin = await fetch(base + '/admin/');
  assert.match(await admin.text(), /Zemba admin/);
  assert.equal((await fetch(base + '/admin', { redirect: 'manual' })).status, 307);
  assert.equal((await fetch(base + '/app.css')).headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal((await fetch(base + '/../server/server.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/server/server.js')).status, 404);
});

test('admin host serves the admin page at /', async () => {
  const res = await raw('/', { headers: { Host: 'admin.example.com' } });
  assert.match(res.text, /Zemba admin/);
});

test('login sets a secure cookie and the session works', async () => {
  const res = await post('/api/login', { name: 'Abebe', password: 'tibs123' });
  assert.equal(res.status, 200);
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /^__Host-zemba_waiter=.*HttpOnly; Secure; SameSite=Strict/);
  const me = await raw('/api/me', { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(me.json().name, 'Abebe');
});

test('lockout uses the client IP Caddy reports', async () => {
  for (let i = 0; i < 5; i++) await post('/api/admin/login', { password: 'x' }, { 'CF-Connecting-IP': '1.2.3.4' });
  assert.equal((await post('/api/admin/login', { password: 'boss-pass-99' }, { 'CF-Connecting-IP': '1.2.3.4' })).status, 429);
  assert.equal((await post('/api/admin/login', { password: 'boss-pass-99' }, { 'CF-Connecting-IP': '5.6.7.8' })).status, 200);
});

test('migrations are recorded and not re-applied', () => {
  const applied = migrate(db, fileURLToPath(new URL('../../worker/migrations/', import.meta.url)), () => {});
  assert.deepEqual(applied, []);
});

test('daily backup writes a dated copy and keeps only the newest', () => {
  const dir = join(tmpdir(), 'zemba-backup-test-' + process.pid);
  for (let d = 1; d <= 4; d++) backup(db, dir, 2, new Date(`2026-12-0${d}T12:00:00Z`));
  assert.ok(existsSync(join(dir, 'zemba-2026-12-04.sqlite')));
  assert.ok(!existsSync(join(dir, 'zemba-2026-12-01.sqlite')));
  rmSync(dir, { recursive: true, force: true });
});

test('our own photo reading finds the FT number and Receipt ID in a real CBE screen capture', { skip: !process.env.OCR_SAMPLE && 'set OCR_SAMPLE=path to run' }, async () => {
  const { ocrImage } = await import('../ocr.js');
  const { readFileSync } = await import('node:fs');
  const t0 = Date.now();
  const text = await ocrImage(readFileSync(process.env.OCR_SAMPLE).toString('base64'));
  console.log('ocr ms', Date.now() - t0);
  assert.match(text, /FT26347CH80H/);
  assert.match(text, /v2-/);
});
