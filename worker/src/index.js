import { evaluate, configFromEnv, toCents } from './checks.js';
import { businessDay } from './time.js';
import { issueToken, checkToken, safeEqual } from './auth.js';

const LINKS_BASE = 'https://links.et';
const CBE_HOSTS = new Set(['mbreciept.cbe.com.et', 'apps.cbe.com.et', 'mb.cbe.com.et']);
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;

function cors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const h = { 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** A receipt link from the QR code: must be one of CBE's own receipt hosts. */
export function cleanReceiptUrl(value) {
  try {
    const u = new URL(String(value).trim());
    if (u.protocol !== 'https:' || !CBE_HOSTS.has(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

async function linksCall(env, path, body) {
  const res = await fetch(LINKS_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.LINKS_API_KEY },
    body: JSON.stringify({ ...body, waitMs: 25000 }),
  });
  let data = await res.json().catch(() => ({ ok: false, error: `links.et HTTP ${res.status}` }));
  // Slow bank: links.et answers 202 and we poll until done (or give up).
  const deadline = Date.now() + 20000;
  while (res.status === 202 && data.statusUrl && data.processingStatus !== 'done' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const poll = await fetch(new URL(data.statusUrl, LINKS_BASE), { headers: { 'x-api-key': env.LINKS_API_KEY } });
    data = await poll.json().catch(() => data);
    if (poll.status !== 202 && !['queued', 'running', 'processing'].includes(data.processingStatus)) break;
  }
  return { httpStatus: res.status, data };
}

const SERVICE_ERRORS = new Set(['missing_key', 'invalid_key', 'revoked_key', 'rate_limited', 'quota_exceeded', 'image_cap_reached', 'ocr_daily_cap_reached', 'ai_not_configured']);

async function handleVerify(request, env, cfg) {
  const scannedAt = new Date(); // the 5-minute window is measured to this moment
  const body = await request.json().catch(() => ({}));
  const billCents = toCents(body.bill);
  if (billCents == null || billCents <= 0) return { status: 400, data: { error: 'Enter the bill amount.' } };
  const tableNo = String(body.table || '').trim().slice(0, 20);
  if (!tableNo) return { status: 400, data: { error: 'Enter the table number.' } };
  const note = String(body.note || '').trim().slice(0, 200) || null;

  const expect = { receiverName: cfg.receiverName, amount: billCents / 100 };
  let call;
  let receiptUrl = null;
  if (body.receiptUrl) {
    receiptUrl = cleanReceiptUrl(body.receiptUrl);
    if (!receiptUrl) return { status: 400, data: { error: 'That QR code is not a CBE receipt.' } };
    call = await linksCall(env, '/api/verify', { url: receiptUrl, expect });
  } else if (body.image) {
    const image = String(body.image).replace(/^data:image\/\w+;base64,/, '');
    if (image.length > MAX_IMAGE_BASE64) return { status: 400, data: { error: 'Photo is too large.' } };
    call = await linksCall(env, '/api/verify-image', { images: [{ imageBase64: image }], expect });
  } else {
    return { status: 400, data: { error: 'Scan the receipt QR code or take a photo.' } };
  }

  // verify-image wraps the bank result in upstream.result.
  let result = call.data;
  if (result && result.source === 'image') {
    const up = result.upstream?.result;
    result = up ? { ...up, receiverCheck: up.receiverCheck ?? result.receiverCheck } : { ok: false, error: result.upstream?.reason || result.error || 'No CBE receipt found in the photo' };
    receiptUrl = receiptUrl || call.data.upstream?.url || null;
  }

  const code = call.data?.code || call.data?.error?.code;
  if (SERVICE_ERRORS.has(code) || call.httpStatus === 401 || call.httpStatus === 403) {
    return { status: 503, data: { error: `Verification service problem (${code || call.httpStatus}). Try again, or tell the manager.`, serviceError: true } };
  }

  const ref = result?.receipt?.reference || result?.receipt?.vatReceiptNo || null;
  const already = ref ? await env.DB.prepare("SELECT table_no, created_at FROM payments WHERE reference = ? AND status = 'verified'").bind(ref).first() : null;
  const outcome = evaluate({ result, billCents, scannedAt, config: cfg, alreadyVerified: already });
  const r = outcome.receipt || {};
  const row = {
    created_at: scannedAt.toISOString(),
    business_day: businessDay(scannedAt, cfg.dayStartHour),
    status: outcome.ok ? 'verified' : 'rejected',
    reasons: outcome.ok ? null : JSON.stringify(outcome.reasons),
    table_no: tableNo,
    note,
    bill_cents: billCents,
    amount_cents: r.amountCents ?? null,
    reference: r.reference ?? null,
    payer_name: r.payerName ?? null,
    payer_account: r.payerAccount ?? null,
    receiver_name: r.receiverName ?? null,
    receiver_account: r.receiverAccount ?? null,
    paid_at: r.paidAt && !Number.isNaN(r.paidAt.getTime()) ? r.paidAt.toISOString() : null,
    receipt_url: receiptUrl || result?.resolvedUrl || null,
    receipt_json: result?.receipt ? JSON.stringify({ ...result.receipt, fetchedAt: result.fetchedAt ?? null }) : null,
  };

  const cols = Object.keys(row);
  try {
    await env.DB.prepare(`INSERT INTO payments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...cols.map((c) => row[c])).run();
  } catch (e) {
    if (outcome.ok && /UNIQUE/i.test(String(e))) {
      // Two scans of the same receipt at once: the other one won.
      outcome.ok = false;
      outcome.reasons = [{ code: 'duplicate', message: `This receipt (${row.reference}) was already used.` }];
      row.status = 'rejected';
      row.reasons = JSON.stringify(outcome.reasons);
      await env.DB.prepare(`INSERT INTO payments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...cols.map((c) => row[c])).run();
    } else {
      throw e;
    }
  }

  const { receipt_json, ...payment } = row;
  return { status: 200, data: { ok: outcome.ok, reasons: outcome.reasons, tipCents: outcome.tipCents, payment } };
}

async function handleDay(url, env, cfg) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : businessDay(new Date(), cfg.dayStartHour);
  const { results } = await env.DB.prepare('SELECT id, created_at, business_day, status, reasons, table_no, note, bill_cents, amount_cents, reference, payer_name, payer_account, receiver_name, receiver_account, paid_at, receipt_url FROM payments WHERE business_day = ? ORDER BY created_at DESC').bind(day).all();
  const verified = results.filter((p) => p.status === 'verified');
  const totalCents = verified.reduce((s, p) => s + (p.amount_cents || 0), 0);
  const billsCents = verified.reduce((s, p) => s + (p.bill_cents || 0), 0);
  return { day, totalCents, billsCents, tipsCents: totalCents - billsCents, verifiedCount: verified.length, rejectedCount: results.length - verified.length, payments: results };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const cfg = configFromEnv(env);

    try {
      if (url.pathname === '/api/login' && request.method === 'POST') {
        const { password } = await request.json().catch(() => ({}));
        if (!env.WAITER_PASSWORD || !env.SESSION_SECRET) return json({ error: 'Server not set up yet.' }, 500, headers);
        if (!password || !(await safeEqual(password, env.WAITER_PASSWORD, env.SESSION_SECRET))) {
          await new Promise((r) => setTimeout(r, 800));
          return json({ error: 'Wrong password.' }, 401, headers);
        }
        return json({ token: await issueToken(env.SESSION_SECRET) }, 200, headers);
      }

      const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (url.pathname.startsWith('/api/') && !(await checkToken(env.SESSION_SECRET, token))) {
        return json({ error: 'Please log in again.' }, 401, headers);
      }

      if (url.pathname === '/api/verify' && request.method === 'POST') {
        const { status, data } = await handleVerify(request, env, cfg);
        return json(data, status, headers);
      }
      if (url.pathname === '/api/day' && request.method === 'GET') {
        return json(await handleDay(url, env, cfg), 200, headers);
      }
      return json({ error: 'Not found' }, 404, headers);
    } catch (e) {
      console.error(e);
      return json({ error: 'Server error. Try again.' }, 500, headers);
    }
  },
};
