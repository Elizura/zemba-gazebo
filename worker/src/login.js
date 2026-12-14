// Login and logout for both roles, with per-IP lockout after repeated failures.
import { safeEqual, verifyPassword } from './auth.js';
import { HttpError, json, readJson, clientIp } from './http.js';
import { hit, peek, audit, getSetting } from './db.js';
import { createSession, getSession, revokeSession, clearCookie } from './sessions.js';

const LOCKOUT = {
  waiter: { failures: 10, windowSeconds: 15 * 60 },
  admin: { failures: 5, windowSeconds: 15 * 60 },
};

export const WAITER_PASSWORD_SETTING = 'waiter_password_hash';

/** "  abebe   kebede " -> "Abebe Kebede". Letters (any script), spaces, . ' - only. */
export function cleanWaiterName(value) {
  const s = String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}\p{M}][\p{L}\p{M} .'-]{1,39}$/u.test(s)) return null;
  return s.replace(/(^|\s)(\p{Ll})/gu, (m, sp, ch) => sp + ch.toUpperCase());
}

async function passwordOk(env, role, password) {
  if (role === 'admin') {
    if (!env.ADMIN_PASSWORD) throw new HttpError(500, 'Admin login is not set up yet (ADMIN_PASSWORD).');
    return safeEqual(password, env.ADMIN_PASSWORD);
  }
  // A password set from the admin site wins over the WAITER_PASSWORD secret.
  const stored = await getSetting(env.DB, WAITER_PASSWORD_SETTING);
  if (stored) return verifyPassword(password, stored);
  if (!env.WAITER_PASSWORD) throw new HttpError(500, 'Waiter login is not set up yet (WAITER_PASSWORD).');
  return safeEqual(password, env.WAITER_PASSWORD);
}

export async function login(request, env, role) {
  const body = await readJson(request);
  const ip = clientIp(request);
  const { failures, windowSeconds } = LOCKOUT[role];
  const key = `login:${role}:${ip}`;

  if ((await peek(env.DB, key, windowSeconds)) >= failures) {
    throw new HttpError(429, `Too many wrong passwords. Wait ${Math.round(windowSeconds / 60)} minutes and try again.`);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  let waiterName = null;
  if (role === 'waiter') {
    waiterName = cleanWaiterName(body.name);
    if (!waiterName) throw new HttpError(400, 'Enter your name (letters only, 2 to 40 characters).');
  }

  if (!password || password.length > 200 || !(await passwordOk(env, role, password))) {
    await hit(env.DB, key, windowSeconds);
    await audit(env.DB, { actor: waiterName ? `waiter:${waiterName}` : role === 'admin' ? 'admin' : 'anonymous', action: 'login_failed', detail: role, ip });
    await new Promise((r) => setTimeout(r, 400));
    throw new HttpError(401, 'Wrong password.');
  }

  const { cookie, expiresAt } = await createSession(env.DB, request, role, { waiterName });
  await audit(env.DB, { actor: role === 'admin' ? 'admin' : `waiter:${waiterName}`, action: 'login', detail: role, ip });
  return json({ ok: true, role, name: waiterName, expiresAt }, 200, { 'Set-Cookie': cookie });
}

export async function logout(request, env, role) {
  const s = await getSession(env.DB, request, role);
  if (s) {
    await revokeSession(env.DB, s.id);
    await audit(env.DB, { actor: role === 'admin' ? 'admin' : `waiter:${s.waiter_name}`, action: 'logout', ip: clientIp(request) });
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(role) });
}
