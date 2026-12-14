// Admin API: everything recorded, with totals and breakdowns over any period.
import { businessDay } from './time.js';
import { HttpError, json, readJson, clientIp } from './http.js';
import { audit, setSetting, allSettings } from './db.js';
import { configFromEnv, applySettings } from './checks.js';
import { hashPassword } from './auth.js';
import { revokeRole, revokeSession } from './sessions.js';
import { WAITER_PASSWORD_SETTING } from './login.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 400;

function validDay(s) {
  return DAY_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
}

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD (business days, inclusive). Defaults to today. */
export function parseRange(url, cfg) {
  const today = businessDay(new Date(), cfg.dayStartHour);
  const from = url.searchParams.get('from') || today;
  const to = url.searchParams.get('to') || from;
  if (!validDay(from) || !validDay(to)) throw new HttpError(400, 'Dates must look like 2026-12-14.');
  if (from > to) throw new HttpError(400, 'The start date is after the end date.');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > MAX_RANGE_DAYS) throw new HttpError(400, `Pick at most ${MAX_RANGE_DAYS} days.`);
  return { from, to };
}

const VERIFIED_SUMS = `
  COALESCE(SUM(CASE WHEN status = 'verified' THEN amount_cents END), 0) AS total_cents,
  COALESCE(SUM(CASE WHEN status = 'verified' AND bill_cents IS NOT NULL THEN amount_cents - bill_cents END), 0) AS over_cents,
  SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) AS verified,
  SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
  SUM(CASE WHEN reason_code = 'duplicate' THEN 1 ELSE 0 END) AS duplicates`;

async function summary(env, range) {
  const db = env.DB;
  const where = 'WHERE business_day BETWEEN ? AND ?';
  const b = [range.from, range.to];
  const [totals, byDay, byWaiter, byTable, byHour, byReason, byMethod] = await Promise.all([
    db.prepare(`SELECT ${VERIFIED_SUMS} FROM payments ${where}`).bind(...b).first(),
    db.prepare(`SELECT business_day AS day, ${VERIFIED_SUMS} FROM payments ${where} GROUP BY business_day ORDER BY business_day`).bind(...b).all(),
    db.prepare(`SELECT COALESCE(waiter_name, '(no name)') AS waiter, ${VERIFIED_SUMS} FROM payments ${where} GROUP BY 1 ORDER BY total_cents DESC`).bind(...b).all(),
    db.prepare(`SELECT table_no AS table_no, ${VERIFIED_SUMS} FROM payments ${where} GROUP BY table_no ORDER BY total_cents DESC`).bind(...b).all(),
    db.prepare(`SELECT CAST(strftime('%H', created_at, '+3 hours') AS INTEGER) AS hour, ${VERIFIED_SUMS} FROM payments ${where} GROUP BY 1 ORDER BY 1`).bind(...b).all(),
    db.prepare(`SELECT reason_code AS code, COUNT(*) AS count FROM payments ${where} AND status = 'rejected' GROUP BY reason_code ORDER BY count DESC`).bind(...b).all(),
    db.prepare(`SELECT method, ${VERIFIED_SUMS} FROM payments ${where} GROUP BY method ORDER BY total_cents DESC`).bind(...b).all(),
  ]);
  return {
    range,
    totals: { ...totals, verified: totals?.verified || 0, rejected: totals?.rejected || 0, duplicates: totals?.duplicates || 0, over_cents: totals?.over_cents || 0 },
    byDay: byDay.results,
    byWaiter: byWaiter.results,
    byTable: byTable.results,
    byHour: byHour.results,
    byReason: byReason.results,
    byMethod: byMethod.results,
  };
}

const LIST_COLS = 'id, created_at, business_day, method, status, reasons, reason_code, table_no, note, waiter_name, bill_cents, amount_cents, reference, payer_name, payer_account, receiver_name, receiver_account, paid_at, receipt_url';

function paymentFilters(url, range) {
  const where = ['business_day BETWEEN ? AND ?'];
  const binds = [range.from, range.to];
  const status = url.searchParams.get('status');
  if (status === 'verified' || status === 'rejected') { where.push('status = ?'); binds.push(status); }
  if (status === 'duplicate') where.push("reason_code = 'duplicate'");
  const reason = url.searchParams.get('reason');
  if (reason && /^[a-z_]{1,30}$/.test(reason)) { where.push('reason_code = ?'); binds.push(reason); }
  const waiter = url.searchParams.get('waiter');
  if (waiter) { where.push(waiter === '(no name)' ? 'waiter_name IS NULL' : 'waiter_name = ?'); if (waiter !== '(no name)') binds.push(waiter.slice(0, 40)); }
  const table = url.searchParams.get('table');
  if (table) { where.push('table_no = ?'); binds.push(table.slice(0, 20)); }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
  if (q) {
    where.push("(reference LIKE ? ESCAPE '\\' OR payer_name LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')");
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    binds.push(like, like, like);
  }
  return { sql: 'WHERE ' + where.join(' AND '), binds };
}

async function listPayments(env, url, range) {
  const { sql, binds } = paymentFilters(url, range);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 50, 1), 200);
  const offset = Math.max(parseInt(url.searchParams.get('offset'), 10) || 0, 0);
  const [rows, count] = await Promise.all([
    env.DB.prepare(`SELECT ${LIST_COLS} FROM payments ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).bind(...binds, limit, offset).all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM payments ${sql}`).bind(...binds).first(),
  ]);
  return { range, total: count?.n || 0, limit, offset, payments: rows.results };
}

async function getPayment(env, id) {
  const row = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'No such payment.');
  let receipt = null;
  try { receipt = row.receipt_json ? JSON.parse(row.receipt_json) : null; } catch { receipt = null; }
  const { receipt_json, ...rest } = row;
  return { payment: rest, receipt };
}

/** Spreadsheet-safe CSV cell: quote, and defuse formulas (=, +, -, @). */
function csvCell(v) {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv(env, url, range) {
  const { sql, binds } = paymentFilters(url, range);
  const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM payments ${sql} ORDER BY created_at`).bind(...binds).all();
  const head = ['id', 'scanned_at_utc', 'business_day', 'method', 'status', 'reason', 'waiter', 'table', 'bill_etb', 'paid_etb', 'reference', 'payer', 'payer_account', 'receiver', 'receiver_account', 'paid_at_utc', 'receipt_url', 'note'];
  const etb = (c) => (c == null ? '' : (c / 100).toFixed(2));
  const lines = [head.join(',')];
  for (const p of results) {
    let reason = '';
    try { reason = p.reasons ? JSON.parse(p.reasons).map((r) => r.message).join(' ') : ''; } catch { reason = p.reason_code || ''; }
    lines.push([p.id, p.created_at, p.business_day, p.method, p.status, reason, p.waiter_name, p.table_no, etb(p.bill_cents), etb(p.amount_cents), p.reference, p.payer_name, p.payer_account, p.receiver_name, p.receiver_account, p.paid_at, p.receipt_url, p.note].map(csvCell).join(','));
  }
  return new Response('﻿' + lines.join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="zemba-payments-${range.from}_to_${range.to}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}

async function listSessions(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, role, waiter_name, created_at, last_seen_at, expires_at, client_ip, user_agent FROM sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC LIMIT 200",
  ).bind(new Date().toISOString()).all();
  // The id is a hash of the cookie, never the cookie itself; a short prefix is enough to revoke.
  return { sessions: results.map((s) => ({ ...s, id: s.id.slice(0, 16) })) };
}

export async function handleAdmin(request, env, cfg, session, url) {
  const path = url.pathname.slice('/api/admin'.length);
  const method = request.method;
  const ip = clientIp(request);

  if (path === '/me' && method === 'GET') {
    return json({
      role: 'admin',
      expiresAt: session.expires_at,
      today: businessDay(new Date(), cfg.dayStartHour),
      settings: {
        receiverName: cfg.receiverName,
        receiverAccount: cfg.receiverAccount || null,
        receiverAccountLast4: cfg.receiverAccountLast4,
        telebirrName: cfg.telebirrName || null,
        maxAgeMinutes: cfg.maxAgeMinutes,
        dayStartHour: cfg.dayStartHour,
        fromAdmin: cfg.fromAdmin,
      },
    });
  }
  if (path === '/summary' && method === 'GET') return json(await summary(env, parseRange(url, cfg)));
  if (path === '/payments' && method === 'GET') return json(await listPayments(env, url, parseRange(url, cfg)));
  if (path === '/export.csv' && method === 'GET') {
    const range = parseRange(url, cfg);
    await audit(env.DB, { actor: 'admin', action: 'export', detail: `${range.from}..${range.to}`, ip });
    return exportCsv(env, url, range);
  }
  const m = path.match(/^\/payments\/(\d{1,12})$/);
  if (m && method === 'GET') return json(await getPayment(env, Number(m[1])));

  if (path === '/sessions' && method === 'GET') return json(await listSessions(env));
  if (path === '/sessions/revoke' && method === 'POST') {
    const body = await readJson(request);
    if (body.all === 'waiter') {
      const n = await revokeRole(env.DB, 'waiter');
      await audit(env.DB, { actor: 'admin', action: 'revoke_all_waiters', detail: `${n} sessions`, ip });
      return json({ ok: true, revoked: n });
    }
    const prefix = typeof body.id === 'string' && /^[0-9a-f]{16}$/.test(body.id) ? body.id : null;
    if (!prefix) throw new HttpError(400, 'Which session?');
    const s = await env.DB.prepare('SELECT id, role, waiter_name FROM sessions WHERE id LIKE ? AND revoked_at IS NULL').bind(prefix + '%').first();
    if (!s) throw new HttpError(404, 'That session has already ended.');
    await revokeSession(env.DB, s.id);
    await audit(env.DB, { actor: 'admin', action: 'revoke_session', detail: s.role === 'admin' ? 'admin' : `waiter:${s.waiter_name}`, ip });
    return json({ ok: true, self: s.id === session.id });
  }

  if (path === '/waiter-password' && method === 'POST') {
    const body = await readJson(request);
    const pw = typeof body.password === 'string' ? body.password : '';
    if (pw.length < 6 || pw.length > 100) throw new HttpError(400, 'Use 6 to 100 characters.');
    await setSetting(env.DB, WAITER_PASSWORD_SETTING, await hashPassword(pw));
    const n = await revokeRole(env.DB, 'waiter');
    await audit(env.DB, { actor: 'admin', action: 'waiter_password_changed', detail: `${n} waiter sessions signed out`, ip });
    return json({ ok: true, revoked: n });
  }

  if (path === '/receiver' && method === 'POST') {
    const body = await readJson(request);
    const name = typeof body.name === 'string' ? body.name.normalize('NFC').trim().replace(/\s+/g, ' ') : '';
    const account = typeof body.account === 'string' ? body.account.replace(/[\s-]/g, '') : '';
    if (name.length < 2 || name.length > 100 || /[<>]/.test(name)) throw new HttpError(400, 'Enter the account name exactly as CBE shows it.');
    if (!/^\d{10,16}$/.test(account)) throw new HttpError(400, 'Enter the full CBE account number (digits only, usually 13).');
    let maxAge = null;
    if (body.maxAgeMinutes !== undefined && body.maxAgeMinutes !== null && body.maxAgeMinutes !== '') {
      maxAge = Number(body.maxAgeMinutes);
      if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 1440) throw new HttpError(400, 'Time limit must be 0 to 1440 minutes (0 = no limit, for testing).');
    }
    const before = applySettings(configFromEnv(env), await allSettings(env.DB));
    await setSetting(env.DB, 'receiver_name', name);
    await setSetting(env.DB, 'receiver_account', account);
    if (maxAge !== null) await setSetting(env.DB, 'max_age_minutes', String(maxAge));
    await audit(env.DB, {
      actor: 'admin',
      action: 'receiver_changed',
      detail: `${before.receiverName} …${before.receiverAccountLast4} -> ${name} …${account.slice(-4)}${maxAge !== null ? `; time limit ${maxAge || 'off'}` : ''}`,
      ip,
    });
    // Past verified payments show which account they went to: warn if it doesn't match.
    const last = await env.DB.prepare("SELECT receiver_name, receiver_account FROM payments WHERE status = 'verified' AND receiver_account IS NOT NULL ORDER BY id DESC LIMIT 1").first();
    const lastDigits = last ? (String(last.receiver_account).match(/(\d+)\s*$/) || [])[1] : null;
    const warning = lastDigits && !account.endsWith(lastDigits) ? `The last verified payment went to an account ending ${lastDigits}, not ${account.slice(-4)}. Check the number.` : null;
    return json({ ok: true, warning });
  }

  if (path === '/telebirr' && method === 'POST') {
    const body = await readJson(request);
    const name = typeof body.name === 'string' ? body.name.normalize('NFC').trim().replace(/\s+/g, ' ') : '';
    if (name && (name.length < 2 || name.length > 100 || /[<>]/.test(name))) throw new HttpError(400, 'Enter the Telebirr account name exactly as it shows on a Telebirr receipt.');
    const before = cfg.telebirrName || 'off';
    await setSetting(env.DB, 'telebirr_name', name);
    await audit(env.DB, { actor: 'admin', action: 'telebirr_changed', detail: `${before} -> ${name || 'off'}`, ip });
    // Warn if a verified Telebirr payment went to a different name.
    const last = await env.DB.prepare("SELECT receiver_name FROM payments WHERE status = 'verified' AND method = 'telebirr' ORDER BY id DESC LIMIT 1").first();
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const warning = name && last && norm(last.receiver_name) !== norm(name) ? `The last verified Telebirr payment went to "${last.receiver_name}". Check the spelling.` : null;
    return json({ ok: true, warning });
  }

  if (path === '/activity' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT id, created_at, actor, action, detail, client_ip FROM audit_log ORDER BY id DESC LIMIT 200').all();
    return json({ activity: results });
  }

  throw new HttpError(404, 'Not found');
}
