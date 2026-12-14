const enc = new TextEncoder();
const SESSION_HOURS = 16;

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

/** Constant-time string comparison via HMAC of both sides. */
export async function safeEqual(a, b, secret) {
  const [x, y] = await Promise.all([hmac(secret, String(a)), hmac(secret, String(b))]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export async function issueToken(secret, now = Date.now()) {
  const payload = b64url(enc.encode(JSON.stringify({ role: 'waiter', exp: now + SESSION_HOURS * 3600000 })));
  return `${payload}.${await hmac(secret, payload)}`;
}

export async function checkToken(secret, token, now = Date.now()) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!(await safeEqual(sig, await hmac(secret, payload), secret))) return false;
  try {
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof json.exp === 'number' && json.exp > now;
  } catch {
    return false;
  }
}
