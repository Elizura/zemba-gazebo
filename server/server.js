// Runs the Zemba staff app (waiter tool + admin site + API) as a plain Node
// server, for a VPS. The request handling is the exact same code the
// Cloudflare Worker runs (worker/src); this file only supplies what
// Cloudflare would: the database (SQLite), static files and the daily job.
//
// Listens on 127.0.0.1 only; Caddy in front handles HTTPS and sets
// CF-Connecting-IP to the real client address.
//
// Settings come from environment variables (see deploy/zemba.env.example).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import app from '../worker/src/index.js';
import { openDatabase, d1, migrate, backup } from './sqlite-d1.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'worker', 'public');
const MIGRATIONS_DIR = join(here, '..', 'worker', 'migrations');
const MAX_BODY = 10 * 1024 * 1024;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};

/** Static files from worker/public, with the same URL rules as Workers assets. */
export function assetFetcher(root = PUBLIC_DIR) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let path;
      try { path = decodeURIComponent(url.pathname); } catch { return new Response('Bad path', { status: 400 }); }
      if (path.includes('\0')) return new Response('Bad path', { status: 400 });
      let file = normalize(join(root, path));
      if (file !== root && !file.startsWith(root + '/')) return new Response('Not found', { status: 404 });
      try {
        let s = await stat(file);
        if (s.isDirectory()) {
          if (!url.pathname.endsWith('/')) return new Response(null, { status: 307, headers: { Location: url.pathname + '/' + url.search } });
          file = join(file, 'index.html');
          s = await stat(file);
        }
        const type = TYPES[extname(file)] || 'application/octet-stream';
        // Pages, scripts and styles must always match each other after a deploy, so the browser
        // re-checks every file each time (a cheap 304 when nothing changed). Images may be cached.
        const cache = /^(text\/|application\/javascript)/.test(type) ? 'no-cache' : 'public, max-age=3600';
        const etag = `"${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}"`;
        const headers = { 'Content-Type': type, 'Cache-Control': cache, ETag: etag };
        if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
        const body = await readFile(file);
        return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Length': String(s.size) } });
      } catch {
        return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      }
    },
  };
}

export function buildEnv(processEnv, db) {
  const keep = ['LINKS_API_KEY', 'WAITER_PASSWORD', 'ADMIN_PASSWORD', 'RECEIVER_NAME', 'RECEIVER_ACCOUNT_LAST4', 'MAX_AGE_MINUTES', 'MAX_FUTURE_MINUTES', 'PAYMENT_TIME_SHIFT_MINUTES', 'BUSINESS_DAY_START_HOUR'];
  const env = { DB: d1(db), ASSETS: assetFetcher() };
  for (const k of keep) if (processEnv[k] != null && processEnv[k] !== '') env[k] = processEnv[k];
  return env;
}

/** Node request -> Fetch Request. Trusts Host and CF-Connecting-IP only because we sit behind Caddy on localhost. */
function toRequest(req, body) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.startsWith(':')) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  if (!headers.get('CF-Connecting-IP')) headers.set('CF-Connecting-IP', req.socket.remoteAddress || 'unknown');
  const host = req.headers.host || 'localhost';
  // Caddy always sends X-Forwarded-Proto: https; a direct local connection is plain http.
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return new Request(`${proto}://${host}${req.url}`, { method: req.method, headers, body: body && body.length ? body : undefined });
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const SITE_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

/** The staff app answers on staff.* and admin.* (and localhost); any other host gets the public website. */
export function isAppHost(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
  return h.startsWith('staff.') || h.startsWith('admin.') || h === 'localhost' || h === '127.0.0.1' || h.endsWith('.workers.dev');
}

export function createServer(env, { siteDir = null } = {}) {
  const site = siteDir ? assetFetcher(siteDir) : null;
  return http.createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      const request = toRequest(req, body);
      let response;
      if (site && !isAppHost(req.headers.host)) {
        response = req.method === 'GET' || req.method === 'HEAD' ? await site.fetch(request) : new Response('Method not allowed', { status: 405 });
        response = new Response(response.body, response);
        for (const [k, v] of Object.entries(SITE_HEADERS)) response.headers.set(k, v);
      } else {
        response = await app.fetch(request, env, { waitUntil() {} });
      }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = k === 'set-cookie' ? response.headers.getSetCookie() : v; });
      res.writeHead(response.status, headers);
      if (response.body && req.method !== 'HEAD') Readable.fromWeb(response.body).pipe(res);
      else res.end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.status === 413 ? 'Request is too large.' : 'Server error. Try again.' }));
      if (e.status !== 413) console.error(e);
    }
  });
}

// ---- Main ----
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dbFile = process.env.DATABASE_PATH || join(here, '..', 'data', 'zemba.sqlite');
  const db = openDatabase(dbFile);
  const importIdx = process.argv.indexOf('--import');
  if (importIdx > 0) {
    // One-time copy of the Cloudflare D1 data: `wrangler d1 export ... --output dump.sql`.
    const hasPayments = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payments'").get();
    if (hasPayments) { console.error('refusing to import: this database already has a payments table'); process.exit(1); }
    db.exec((await readFile(process.argv[importIdx + 1], 'utf8')).replace(/^PRAGMA defer_foreign_keys\s*=\s*\w+;\s*$/gim, ''));
    console.log('imported', db.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 'payments');
  }
  migrate(db, MIGRATIONS_DIR);
  if (process.argv.includes('--migrate-only')) process.exit(0);

  const env = buildEnv(process.env, db);
  for (const k of ['LINKS_API_KEY', 'WAITER_PASSWORD', 'ADMIN_PASSWORD']) if (!env[k]) console.warn(`warning: ${k} is not set`);

  const port = Number(process.env.PORT || 8787);
  const siteDir = process.env.PUBLIC_SITE_DIR || null;
  const server = createServer(env, { siteDir });
  server.requestTimeout = 150000; // photo reading can take up to ~85 s, plus a slow upload
  server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`zemba app listening on ${process.env.HOST || '127.0.0.1'}:${port}, db ${dbFile}`));

  // Same housekeeping as the Worker's daily cron, plus a dated copy of the database.
  const backupDir = process.env.BACKUP_DIR || join(dirname(dbFile), 'backups');
  const daily = () => {
    app.scheduled({}, env, { waitUntil: (p) => p.catch((e) => console.error('cleanup failed', e)) });
    try { backup(db, backupDir, Number(process.env.BACKUP_KEEP_DAYS || 30)); } catch (e) { console.error('backup failed', e); }
  };
  setTimeout(daily, 60000);
  setInterval(daily, 24 * 3600000).unref();

  const stop = () => server.close(() => { db.close(); process.exit(0); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
