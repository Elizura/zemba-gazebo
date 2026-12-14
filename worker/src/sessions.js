// Server-side sessions. The browser holds a random token in an HttpOnly,
// Secure, SameSite=Strict cookie; D1 holds only its SHA-256, so a database
// leak does not leak live sessions, and any session can be revoked at once.
import { randomToken, sha256hex } from './auth.js';
import { HttpError, clientIp } from './http.js';

export const ROLES = {
  waiter: { cookie: '__Host-zemba_waiter', hours: 16, idleMinutes: null },
  admin: { cookie: '__Host-zemba_admin', hours: 12, idleMinutes: 120 },
};

const TOUCH_EVERY_MS = 5 * 60000;

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function cookieHeader(name, value, maxAgeSeconds) {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}

export async function createSession(db, request, role, { waiterName = null } = {}) {
  const spec = ROLES[role];
  const token = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + spec.hours * 3600000);
  await db
    .prepare('INSERT INTO sessions (id, role, waiter_name, created_at, last_seen_at, expires_at, client_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256hex(token), role, waiterName, now.toISOString(), now.toISOString(), expires.toISOString(), clientIp(request), (request.headers.get('User-Agent') || '').slice(0, 200))
    .run();
  return { cookie: cookieHeader(spec.cookie, token, spec.hours * 3600), expiresAt: expires.toISOString() };
}

/** The live session for this role, or null. */
export async function getSession(db, request, role, now = Date.now()) {
  const spec = ROLES[role];
  const token = readCookie(request, spec.cookie);
  if (!token || token.length > 100) return null;
  const id = await sha256hex(token);
  const s = await db.prepare('SELECT * FROM sessions WHERE id = ? AND role = ? AND revoked_at IS NULL').bind(id, role).first();
  if (!s) return null;
  if (Date.parse(s.expires_at) <= now) return null;
  const lastSeen = Date.parse(s.last_seen_at);
  if (spec.idleMinutes && now - lastSeen > spec.idleMinutes * 60000) return null;
  if (now - lastSeen > TOUCH_EVERY_MS) {
    await db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').bind(new Date(now).toISOString(), id).run();
  }
  return s;
}

export async function requireSession(db, request, role) {
  const s = await getSession(db, request, role);
  if (!s) throw new HttpError(401, 'Please log in again.');
  return s;
}

export async function revokeSession(db, id) {
  await db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(new Date().toISOString(), id).run();
}

export async function revokeRole(db, role) {
  const r = await db.prepare('UPDATE sessions SET revoked_at = ? WHERE role = ? AND revoked_at IS NULL').bind(new Date().toISOString(), role).run();
  return r?.meta?.changes ?? r?.changes ?? 0;
}

export function clearCookie(role) {
  return cookieHeader(ROLES[role].cookie, '', 0);
}
