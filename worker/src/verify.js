// Receipt verification: ask links.et for the real CBE receipt, run the checks,
// record the scan. The receipt link and raw data stay on the server.
import { evaluate, toCents, methodOf } from './checks.js';
import { businessDay } from './time.js';
import { HttpError, readJson, clientIp } from './http.js';
import { hit, audit } from './db.js';
import { sha256hex } from './auth.js';

const LINKS_BASE = 'https://links.et';
const CBE_HOSTS = new Set(['mbreciept.cbe.com.et', 'apps.cbe.com.et', 'mb.cbe.com.et']);
const MAX_BILL_CENTS = 1_000_000 * 100; // 1,000,000 ETB
const SCANS_PER_MINUTE = 20;
const SCANS_PER_DAY = 3000; // protects the links.et quota from a runaway phone

/** A CBE receipt link, from the receipt's QR code. Only CBE's own receipt hosts. */
export function cleanReceiptUrl(value) {
  try {
    const s = String(value ?? '').trim();
    if (!s || s.length > 2000) return null;
    const u = new URL(s);
    if (u.protocol !== 'https:' || !CBE_HOSTS.has(u.hostname) || u.username || u.password) return null;
    // CBE's PDF receipts live on apps.cbe.com.et:100; nothing else may name a port.
    if (u.port && !(u.hostname === 'apps.cbe.com.et' && u.port === '100')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const TELEBIRR_HOST = 'transactioninfo.ethiotelecom.et';
const TELEBIRR_REF = /^[A-Z0-9]{8,14}$/;

/** A Telebirr transaction number from a receipt link https://transactioninfo.ethiotelecom.et/receipt/<REF>. */
export function telebirrRefFromUrl(value) {
  try {
    const u = new URL(String(value ?? '').trim());
    if (u.protocol !== 'https:' || u.hostname !== TELEBIRR_HOST || u.port || u.username || u.password) return null;
    const m = u.pathname.match(/^\/receipt\/([A-Za-z0-9]{8,14})\/?$/);
    return m ? m[1].toUpperCase() : null;
  } catch {
    return null;
  }
}

/**
 * The Telebirr app's receipt QR is not a link: it is base64 of a small (TLV) block, written as hex,
 * in which the 10-character transaction number follows a 0x0A length byte. A QR holding a
 * receipt link or the bare number is accepted too.
 */
export function telebirrRefFromQr(text) {
  const s = String(text ?? '').trim();
  if (!s || s.length > 1000) return null;
  const fromUrl = telebirrRefFromUrl(s);
  if (fromUrl) return fromUrl;
  if (/^[A-Z0-9]{10}$/.test(s)) return s;
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(s)) return null;
  let bytes;
  try {
    bytes = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  // The real QR is base64 of the block written out as hex text ("8018…000A444C45…"): undo that too.
  const asText = String.fromCharCode(...bytes);
  if (/^(?:[0-9a-fA-F]{2})+$/.test(asText)) bytes = Uint8Array.from(asText.match(/../g), (h) => parseInt(h, 16));
  const isRefChar = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a);
  for (let i = 0; i + 10 < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    const run = bytes.slice(i + 1, i + 11);
    if (run.length === 10 && run.every(isRefChar) && !(i + 11 < bytes.length && isRefChar(bytes[i + 11]))) {
      return String.fromCharCode(...run);
    }
  }
  return null;
}

/** Receipt link worth keeping for the admin: CBE's, or Telebirr's own receipt page. */
function keepableUrl(value) {
  return cleanReceiptUrl(value) || (telebirrRefFromUrl(value) ? String(value).trim() : null);
}

export function cleanTable(value) {
  const s = String(value ?? '').trim().replace(/\s+/g, ' ');
  return /^[\p{L}\p{N}][\p{L}\p{N} #/-]{0,19}$/u.test(s) ? s : null;
}

/** links.et could not give an answer (as opposed to the bank saying no). `kind` says why. */
class ServiceError extends Error {
  constructor(kind, message, detail = '') {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}

const FIRST_CALL_TIMEOUT_MS = 40000; // links.et holds the request up to waitMs while CBE answers
const LINKS_WAIT_MS = 25000;
const TOTAL_BUDGET_MS = 85000; // first call + polling, before telling the waiter to try again

function log(fields) {
  console.log(JSON.stringify({ evt: 'links', ...fields }));
}

async function fetchJson(url, init, timeoutMs, label) {
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    log({ call: label, error: timedOut ? 'timeout' : 'network', cause: String(e?.cause?.code || e?.message || e).slice(0, 120), ms: Date.now() - t0 });
    if (timedOut) {
      throw new ServiceError('timeout', `No answer from the verification service (links.et) or CBE within ${Math.round(timeoutMs / 1000)} seconds`, label);
    }
    throw new ServiceError('network', 'Could not reach the verification service', String(e?.cause?.code || e?.message || ''));
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, error: `links.et HTTP ${res.status}` }; }
  log({ call: label, status: res.status, ms: Date.now() - t0, ok: data?.ok, code: data?.code || data?.error?.code, processing: data?.processingStatus, upstream: data?.upstream ? { attempted: data.upstream.attempted, via: data.upstream.via, reason: data.upstream.reason } : undefined, cached: data?.cached || data?.upstream?.result?.cached });
  return { res, data };
}

/**
 * One verification through links.et. The Idempotency-Key makes a retry of the same
 * receipt (the waiter's "Try again") return links.et's stored answer instead of
 * starting over or counting twice.
 */
async function linksCall(env, path, body, idempotencyKey) {
  if (!env.LINKS_API_KEY) throw new ServiceError('setup', 'Verification key is not set up (LINKS_API_KEY)');
  const started = Date.now();
  const headers = { 'Content-Type': 'application/json', 'x-api-key': env.LINKS_API_KEY, 'Idempotency-Key': idempotencyKey };
  const init = { method: 'POST', headers, body: JSON.stringify({ ...body, waitMs: LINKS_WAIT_MS }) };
  const timeoutMs = FIRST_CALL_TIMEOUT_MS;
  let first;
  try {
    first = await fetchJson(LINKS_BASE + path, init, timeoutMs, path);
  } catch (e) {
    // A dropped connection is retried once; a timeout is not (the waiter already waited).
    if (!(e instanceof ServiceError) || e.kind !== 'network') throw e;
    await new Promise((r) => setTimeout(r, 1000));
    first = await fetchJson(LINKS_BASE + path, init, timeoutMs, path + ' (retry)');
  }
  let data = first.data;
  // Slow bank: links.et answers 202 and we poll its status URL until done.
  while (first.res.status === 202 && data.statusUrl && data.processingStatus !== 'done' && Date.now() - started < TOTAL_BUDGET_MS) {
    await new Promise((r) => setTimeout(r, 2000));
    const statusUrl = new URL(data.statusUrl, LINKS_BASE);
    if (statusUrl.origin !== LINKS_BASE) break; // never send our key anywhere else
    let poll;
    try {
      poll = await fetchJson(statusUrl, { headers: { 'x-api-key': env.LINKS_API_KEY } }, 10000, 'poll');
    } catch (e) {
      if (e instanceof ServiceError && Date.now() - started < TOTAL_BUDGET_MS) continue;
      throw e;
    }
    data = poll.data || data;
    if (poll.res.status !== 202 && !['queued', 'running', 'processing'].includes(data.processingStatus)) break;
  }
  if (first.res.status === 202 && data.processingStatus && data.processingStatus !== 'done' && data.ok !== true) {
    throw new ServiceError('processing', 'CBE is still processing this receipt', `${Math.round((Date.now() - started) / 1000)}s`);
  }
  return { httpStatus: first.res.status, data };
}

const SERVICE_ERRORS = new Set(['missing_key', 'invalid_key', 'revoked_key', 'rate_limited', 'quota_exceeded']);

/** Same waiter session + same receipt + same bill = same links.et request. */
async function idemKey(session, input, billCents) {
  return 'zemba-' + (await sha256hex(`${session.id}|${billCents}|${input}`)).slice(0, 40);
}

const insertSql = (cols) => `INSERT INTO payments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;

export async function handleVerify(request, env, cfg, session) {
  const scannedAt = new Date(); // the 5-minute window is measured to this moment
  const day = businessDay(scannedAt, cfg.dayStartHour);

  if ((await hit(env.DB, `scan:${session.id}`, 60)) > SCANS_PER_MINUTE) throw new HttpError(429, 'Too many scans in a minute. Wait a moment.');
  if ((await hit(env.DB, `scan-day:${day}`, 86400)) > SCANS_PER_DAY) throw new HttpError(429, 'Daily scan limit reached. Tell the manager.');

  const body = await readJson(request);
  // Waiters type only the table number. A bill amount is optional (older phones may still send one).
  const billCents = body.bill == null || body.bill === '' ? null : toCents(body.bill);
  if (billCents !== null && (billCents == null || billCents <= 0 || billCents > MAX_BILL_CENTS)) throw new HttpError(400, 'The bill amount is not a valid number.');
  const tableNo = cleanTable(body.table);
  if (!tableNo) throw new HttpError(400, 'Enter the table number (letters and numbers, up to 20).');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) || null : null;

  let receiptUrl = null;
  let call;
  try {
    // One QR scan. CBE receipts carry a link; the Telebirr app's QR carries the transaction number.
    receiptUrl = cleanReceiptUrl(body.receiptUrl);
    const telebirrRef = receiptUrl ? null : telebirrRefFromUrl(body.receiptUrl) || telebirrRefFromQr(body.qr);
    if (receiptUrl) {
      const expect = { receiverName: cfg.receiverName, ...(billCents != null && { amount: billCents / 100 }) };
      call = await linksCall(env, '/api/verify', { url: receiptUrl, expect }, await idemKey(session, receiptUrl, billCents));
    } else if (telebirrRef) {
      if (!cfg.telebirrName) throw new HttpError(400, 'Telebirr is not set up yet. Ask the manager to add the Telebirr account name on the admin page.');
      const expect = { receiverName: cfg.telebirrName, ...(billCents != null && { amount: billCents / 100 }) };
      call = await linksCall(env, '/api/verify', { reference: telebirrRef, expect }, await idemKey(session, 'telebirr:' + telebirrRef, billCents));
    } else {
      throw new HttpError(400, body.receiptUrl || body.qr
        ? 'That QR is not a CBE or Telebirr receipt.'
        : 'No receipt QR found. Ask the customer to open the receipt in the CBE or Telebirr app and show the QR.');
    }
  } catch (e) {
    if (e instanceof ServiceError) {
      await audit(env.DB, { actor: `waiter:${session.waiter_name}`, action: 'verify_service_error', detail: `${e.kind}${e.detail ? ' ' + e.detail : ''}; table ${tableNo}`, ip: clientIp(request) });
      const advice = e.kind === 'setup' ? 'Tell the manager.' : 'Tap Try again: the same receipt is safe to check again.';
      throw new HttpError(503, `${e.message}. ${advice}`, { serviceError: true, kind: e.kind });
    }
    throw e;
  }

  const result = call.data;

  const code = call.data?.code || call.data?.error?.code;
  // 502 with a JSON answer is links.et saying the bank had no valid receipt: that is a "no",
  // not an outage, so it is recorded and shown as not accepted.
  // Telebirr's server sometimes drops requests in the afternoon/evening: links.et then reports
  // "This operation was aborted", which means try again, not "no such receipt".
  const upstreamGlitch = /abort|timed? ?out|ETIMEDOUT|ECONNRESET|socket hang up/i.test(String(call.data?.error?.message || call.data?.error || ''));
  const bankSaidNo = call.httpStatus === 502 && call.data && call.data.ok === false && code !== 'detection_failed' && !upstreamGlitch;
  if (SERVICE_ERRORS.has(code) || call.httpStatus === 401 || call.httpStatus === 403 || (call.httpStatus >= 500 && !bankSaidNo)) {
    console.error('links.et service error', call.httpStatus, code);
    throw new HttpError(503, upstreamGlitch
      ? 'The bank did not answer in time. Tap Try again in a few seconds: the same receipt is safe to check again.'
      : `Verification service problem (${code || call.httpStatus}). Try again, or tell the manager.`, { serviceError: true });
  }

  const ref = result?.receipt?.reference || result?.receipt?.receiptNo || result?.receipt?.vatReceiptNo || null;
  const already = ref ? await env.DB.prepare("SELECT table_no, created_at FROM payments WHERE reference = ? AND status = 'verified'").bind(ref).first() : null;
  const outcome = evaluate({ result, billCents, scannedAt, config: cfg, alreadyVerified: already });
  const r = outcome.receipt || {};
  const row = {
    created_at: scannedAt.toISOString(),
    business_day: day,
    method: methodOf(result) || (receiptUrl ? 'cbe' : 'telebirr'),
    status: outcome.ok ? 'verified' : 'rejected',
    reasons: outcome.ok ? null : JSON.stringify(outcome.reasons),
    reason_code: outcome.ok ? null : outcome.reasons[0]?.code || 'unknown',
    table_no: tableNo,
    note,
    waiter_name: session.waiter_name,
    client_ip: clientIp(request),
    bill_cents: billCents,
    amount_cents: r.amountCents ?? null,
    reference: r.reference ?? null,
    payer_name: r.payerName ?? null,
    payer_account: r.payerAccount ?? null,
    receiver_name: r.receiverName ?? null,
    receiver_account: r.receiverAccount ?? null,
    paid_at: r.paidAt && !Number.isNaN(r.paidAt.getTime()) ? r.paidAt.toISOString() : null,
    receipt_url: receiptUrl || keepableUrl(result?.resolvedUrl) || null,
    receipt_json: result?.receipt ? JSON.stringify({ ...result.receipt, fetchedAt: result.fetchedAt ?? null }) : null,
  };

  const cols = Object.keys(row);
  try {
    await env.DB.prepare(insertSql(cols)).bind(...cols.map((c) => row[c])).run();
  } catch (e) {
    if (!(outcome.ok && /UNIQUE/i.test(String(e)))) throw e;
    // Two scans of the same receipt at once: the other one won.
    outcome.ok = false;
    outcome.reasons = [{ code: 'duplicate', message: `This receipt (${row.reference}) was already used.` }];
    outcome.tipCents = 0;
    Object.assign(row, { status: 'rejected', reasons: JSON.stringify(outcome.reasons), reason_code: 'duplicate' });
    await env.DB.prepare(insertSql(cols)).bind(...cols.map((c) => row[c])).run();
  }

  // The waiter's phone gets the outcome only: no receipt link, no raw data, no IP.
  return {
    ok: outcome.ok,
    reasons: outcome.reasons,
    tipCents: outcome.tipCents,
    payment: {
      status: row.status,
      table_no: row.table_no,
      bill_cents: row.bill_cents,
      amount_cents: row.amount_cents,
      reference: row.reference,
      payer_name: row.payer_name,
      paid_at: row.paid_at,
      created_at: row.created_at,
    },
  };
}
