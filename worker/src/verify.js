// Receipt verification: ask links.et for the real CBE receipt, run the checks,
// record the scan. The receipt link and raw data stay on the server.
import { evaluate, toCents } from './checks.js';
import { businessDay } from './time.js';
import { HttpError, readJson, clientIp } from './http.js';
import { hit, audit } from './db.js';
import { sha256hex } from './auth.js';

const LINKS_BASE = 'https://links.et';
const CBE_HOSTS = new Set(['mbreciept.cbe.com.et', 'apps.cbe.com.et', 'mb.cbe.com.et']);
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
const MAX_BILL_CENTS = 1_000_000 * 100; // 1,000,000 ETB
const SCANS_PER_MINUTE = 20;
const SCANS_PER_DAY = 3000; // protects the links.et quota from a runaway phone

/** A CBE receipt link (from the QR, typed, or read from a photo). Only CBE's own receipt hosts. */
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

/**
 * Our own text reading of a receipt photo (env.OCR, available on the VPS server).
 * Returns { ft, v2 } (either may be null), or null if reading is unavailable or failed.
 */
async function readIdsFromPhoto(env, imageBase64) {
  const t0 = Date.now();
  try {
    const text = await env.OCR(imageBase64);
    const ft = (text.match(/\bFT\d{5}[A-Z0-9]{5}\b/) || [])[0] || null;
    const v2raw = (text.match(/\bv2-[A-Za-z0-9]{10,40}/) || [])[0] || null;
    log({ call: 'ocr', ms: Date.now() - t0, ft: !!ft, v2: !!v2raw });
    return { ft, v2: v2raw && V2_ID.test(v2raw) ? v2raw : null };
  } catch (e) {
    log({ call: 'ocr', ms: Date.now() - t0, error: String(e?.code || e?.message || e).slice(0, 80) });
    return null;
  }
}

const V2_ID = /^v2-[A-Za-z0-9_-]{6,80}$/;
const FT_REF = /^FT[A-Z0-9]{8,14}$/;

/** The CBE receipt link for an FT number, using the restaurant's own account digits. */
export function ftReceiptUrl(ref, last8) {
  return `https://apps.cbe.com.et:100/?id=${ref}${last8}`;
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
// Reading a photo (links.et's AI finds the Receipt ID, then asks CBE) is much slower than a QR link.
const IMAGE_CALL_TIMEOUT_MS = 80000;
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
      const what = label.includes('verify-image')
        ? `Reading the photo took longer than ${Math.round(timeoutMs / 1000)} seconds at the verification service (links.et)`
        : `No answer from the verification service (links.et) or CBE within ${Math.round(timeoutMs / 1000)} seconds`;
      throw new ServiceError('timeout', what, label);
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
  const timeoutMs = path === '/api/verify-image' ? IMAGE_CALL_TIMEOUT_MS : FIRST_CALL_TIMEOUT_MS;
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

const SERVICE_ERRORS = new Set(['missing_key', 'invalid_key', 'revoked_key', 'rate_limited', 'quota_exceeded', 'image_cap_reached', 'ocr_daily_cap_reached', 'ai_not_configured']);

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
  const billCents = toCents(body.bill);
  if (billCents == null || billCents <= 0 || billCents > MAX_BILL_CENTS) throw new HttpError(400, 'Enter the bill amount.');
  const tableNo = cleanTable(body.table);
  if (!tableNo) throw new HttpError(400, 'Enter the table number (letters and numbers, up to 20).');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) || null : null;

  const expect = { receiverName: cfg.receiverName, amount: billCents / 100 };
  let receiptUrl = null;
  let readFromPhoto = null; // 'ft' or 'v2' when we read the id from a photo ourselves
  let call;
  try {
    if (body.receiptUrl) {
      receiptUrl = cleanReceiptUrl(body.receiptUrl);
      if (!receiptUrl) throw new HttpError(400, 'That QR code is not a CBE receipt.');
      call = await linksCall(env, '/api/verify', { url: receiptUrl, expect }, await idemKey(session, receiptUrl, billCents));
    } else if (body.image) {
      const image = String(body.image).replace(/^data:image\/[a-z+.-]+;base64,/i, '');
      if (image.length > MAX_IMAGE_BASE64) throw new HttpError(413, 'Photo is too large.');
      if (!/^[A-Za-z0-9+/]+=*$/.test(image)) throw new HttpError(400, 'Photo could not be read.');
      const read = env.OCR ? await readIdsFromPhoto(env, image) : null;
      if (read && (read.ft && cfg.receiverAccountLast8)) {
        // FT numbers are read reliably; with our own account digits CBE shows the receipt only
        // if the money went to (or came from) the restaurant's account.
        receiptUrl = ftReceiptUrl(read.ft, cfg.receiverAccountLast8);
        readFromPhoto = 'ft';
        call = await linksCall(env, '/api/verify', { url: receiptUrl, expect }, await idemKey(session, receiptUrl, billCents));
      } else if (read && read.v2) {
        receiptUrl = `https://mbreciept.cbe.com.et/${read.v2}`;
        readFromPhoto = 'v2';
        call = await linksCall(env, '/api/verify', { url: receiptUrl, expect }, await idemKey(session, receiptUrl, billCents));
      } else if (read) {
        throw new HttpError(422, read.ft
          ? 'The photo shows only the FT number, which is not set up yet. Ask the customer to tap "View receipt" and scan its QR.'
          : 'Could not find the Receipt ID or FT number in the photo. Ask the customer to tap "View receipt" and scan its QR, or hold the camera closer to the transaction details.');
      } else {
        call = await linksCall(env, '/api/verify-image', { images: [{ imageBase64: image }], expect }, await idemKey(session, image, billCents));
        // A CBE app screen shows only the FT number (no QR, no Receipt ID): links.et can't look
        // that up alone, but with the restaurant's own account digits it can.
        const up = call.data?.upstream;
        const ref = String(call.data?.detected?.reference || '').toUpperCase().replace(/\s+/g, '');
        if (up && up.attempted === false && up.reason === 'provider_needs_full_url' && FT_REF.test(ref) && cfg.receiverAccountLast8) {
          receiptUrl = ftReceiptUrl(ref, cfg.receiverAccountLast8);
          call = await linksCall(env, '/api/verify', { url: receiptUrl, expect }, await idemKey(session, receiptUrl, billCents));
        }
      }
    } else {
      throw new HttpError(400, 'Scan the receipt QR code or take a photo of the receipt screen.');
    }
  } catch (e) {
    if (e instanceof ServiceError) {
      await audit(env.DB, { actor: `waiter:${session.waiter_name}`, action: 'verify_service_error', detail: `${e.kind}${e.detail ? ' ' + e.detail : ''}; table ${tableNo}`, ip: clientIp(request) });
      const advice = e.kind === 'setup' ? 'Tell the manager.' : 'Tap Try again: the same receipt is safe to check again.';
      throw new HttpError(503, `${e.message}. ${advice}`, { serviceError: true, kind: e.kind });
    }
    throw e;
  }

  // verify-image wraps the bank result in upstream.result.
  let result = call.data;
  if (result && result.source === 'image') {
    const up = result.upstream?.result;
    const PHOTO_REASONS = {
      no_reference: 'no QR code or Receipt ID (v2-...) could be read in the photo; ask the customer to open the receipt or the transaction details and try again',
      provider_needs_full_url: 'the photo shows only the FT number; ask the customer to open the transaction details so the Receipt ID (v2-...) shows, or the receipt with its QR',
      unsupported_provider: 'this is not a CBE receipt',
    };
    const reason = result.upstream?.reason;
    result = up ? { ...up, receiverCheck: up.receiverCheck ?? result.receiverCheck } : { ok: false, error: PHOTO_REASONS[reason] || reason || result.error || 'no CBE receipt found in the photo' };
    receiptUrl = receiptUrl || cleanReceiptUrl(call.data.upstream?.url) || null;
  }

  const code = call.data?.code || call.data?.error?.code;
  // 502 with a JSON answer is links.et saying the bank had no valid receipt: that is a "no",
  // not an outage, so it is recorded and shown as not accepted.
  const bankSaidNo = call.httpStatus === 502 && call.data && call.data.ok === false && code !== 'detection_failed';
  if (SERVICE_ERRORS.has(code) || call.httpStatus === 401 || call.httpStatus === 403 || (call.httpStatus >= 500 && !bankSaidNo)) {
    console.error('links.et service error', call.httpStatus, code);
    throw new HttpError(503, `Verification service problem (${code || call.httpStatus}). Try again, or tell the manager.`, { serviceError: true });
  }

  const ref = result?.receipt?.reference || result?.receipt?.vatReceiptNo || null;
  const already = ref ? await env.DB.prepare("SELECT table_no, created_at FROM payments WHERE reference = ? AND status = 'verified'").bind(ref).first() : null;
  const outcome = evaluate({ result, billCents, scannedAt, config: cfg, alreadyVerified: already });
  if (!outcome.ok && readFromPhoto === 'v2' && outcome.reasons[0]?.code === 'not_found') {
    // Receipt IDs mix look-alike letters (0/O, l/I); our reading may be off by one character.
    outcome.reasons[0].message = 'CBE has no receipt with the Receipt ID read from the photo (it may have been misread). Ask the customer to tap "View receipt" and scan its QR.';
  }
  const r = outcome.receipt || {};
  const row = {
    created_at: scannedAt.toISOString(),
    business_day: day,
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
    receipt_url: receiptUrl || cleanReceiptUrl(result?.resolvedUrl) || null,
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
