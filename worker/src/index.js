// Zemba Gazebo staff app: one Worker serves the waiter tool, the admin site and their API.
//
//   /            waiter tool (log in, scan CBE receipt QR)
//   /admin/      admin site (separate login)
//   /api/...     waiter API
//   /api/admin/  admin API
//
// On a custom domain whose name starts with "admin." the admin site is served at "/".
import { configFromEnv, applySettings } from './checks.js';
import { businessDay } from './time.js';
import { HttpError, json, withSecurityHeaders, assertSameOrigin } from './http.js';
import { cleanup, allSettings } from './db.js';
import { requireSession } from './sessions.js';
import { login, logout } from './login.js';
import { handleVerify, cleanReceiptUrl } from './verify.js';
import { handleAdmin } from './admin.js';

export { cleanReceiptUrl };

async function todayForWaiter(env, cfg, session) {
  const day = businessDay(new Date(), cfg.dayStartHour);
  const { results } = await env.DB.prepare(
    'SELECT created_at, status, reasons, table_no, bill_cents, amount_cents, reference, payer_name, paid_at FROM payments WHERE business_day = ? AND waiter_name IS ? ORDER BY created_at DESC LIMIT 200',
  ).bind(day, session.waiter_name).all();
  const verified = results.filter((p) => p.status === 'verified');
  return {
    day,
    name: session.waiter_name,
    verifiedCount: verified.length,
    rejectedCount: results.length - verified.length,
    myTotalCents: verified.reduce((s, p) => s + (p.amount_cents || 0), 0),
    payments: results.map((p) => {
      let reasons = [];
      try { reasons = p.reasons ? JSON.parse(p.reasons).map((r) => r.message) : []; } catch { /* ignore */ }
      const { reasons: _r, ...rest } = p;
      return { ...rest, reasons };
    }),
  };
}

async function api(request, env, url) {
  const cfg = applySettings(configFromEnv(env), await allSettings(env.DB));
  const { pathname: p } = url;
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') assertSameOrigin(request);

  if (p === '/api/health' && method === 'GET') return json({ ok: true });

  // Admin
  if (p === '/api/admin/login' && method === 'POST') return login(request, env, 'admin');
  if (p === '/api/admin/logout' && method === 'POST') return logout(request, env, 'admin');
  if (p.startsWith('/api/admin/')) {
    const session = await requireSession(env.DB, request, 'admin');
    return handleAdmin(request, env, cfg, session, url);
  }

  // Waiter
  if (p === '/api/login' && method === 'POST') return login(request, env, 'waiter');
  if (p === '/api/logout' && method === 'POST') return logout(request, env, 'waiter');
  const session = await requireSession(env.DB, request, 'waiter');
  if (p === '/api/me' && method === 'GET') return json({ role: 'waiter', name: session.waiter_name, expiresAt: session.expires_at, timeLimitOff: !(cfg.maxAgeMinutes > 0) });
  if (p === '/api/today' && method === 'GET') return json(await todayForWaiter(env, cfg, session));
  if (p === '/api/verify' && method === 'POST') return json(await handleVerify(request, env, cfg, session));
  throw new HttpError(404, 'Not found');
}

async function assets(request, env, url) {
  // admin.<domain>/ serves the admin site (its scripts and styles use absolute paths).
  if (url.hostname.startsWith('admin.') && (url.pathname === '/' || url.pathname === '/index.html')) {
    const u = new URL(url);
    u.pathname = '/admin/';
    request = new Request(u, request);
  }
  const res = await env.ASSETS.fetch(request);
  const out = new Response(res.body, res);
  if ((out.headers.get('Content-Type') || '').includes('text/html')) out.headers.set('Cache-Control', 'no-cache');
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const requestId = crypto.randomUUID().slice(0, 8);
    let res;
    try {
      res = url.pathname.startsWith('/api/') ? await api(request, env, url) : await assets(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) {
        res = json({ error: e.message, ...e.extra }, e.status);
      } else {
        console.error(JSON.stringify({ requestId, path: url.pathname, error: String(e?.stack || e) }));
        res = json({ error: 'Server error. Try again.', requestId }, 500);
      }
    }
    return withSecurityHeaders(res);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env.DB));
  },
};
