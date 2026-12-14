import { parsePaymentDate, eatClock } from './time.js';

/** "625.00 ETB", "1,250.5", 625 -> integer cents, or null. */
export function toCents(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) : null;
  const m = String(value).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Math.round(parseFloat(m[0]) * 100) : null;
}

export function formatEtb(cents) {
  if (cents == null) return '?';
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ETB';
}

function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function namesMatch(actual, expected) {
  const a = normName(actual);
  const e = normName(expected);
  if (!a || !e) return false;
  const strip = (x) => x.replace(/(plc|sc|share company|plcs)$/, '');
  return a === e || strip(a) === strip(e);
}

/** True when the visible trailing digits of a masked account agree with last4. */
function accountMatches(masked, last4) {
  const tail = String(masked || '').match(/(\d+)\s*$/);
  if (!tail || !last4) return false;
  const shown = tail[1];
  const n = Math.min(shown.length, last4.length);
  return n >= 4 && shown.slice(-n) === last4.slice(-n);
}

const CBE_SOURCES = new Set(['mb-json', 'cbe-pdf']);

/** Pull the fields we use out of a links.et verify response. */
export function readReceipt(result) {
  const r = (result && result.receipt) || {};
  const rawDate = r.paymentDate ?? r.processingDate ?? null;
  return {
    source: r.source || null,
    status: r.status ?? null,
    reference: r.reference || r.vatReceiptNo || null,
    payerName: r.payerName || null,
    payerAccount: r.payerAccount || null,
    receiverName: r.receiverName || null,
    receiverAccount: r.receiverAccount || null,
    amountCents: toCents(r.transferredAmount),
    rawDate,
    paidAt: parsePaymentDate(rawDate),
  };
}

/**
 * Decide whether a links.et result is an acceptable CBE payment to us.
 * Returns { ok, reasons: [{code, message}], receipt, tipCents }.
 */
export function evaluate({ result, billCents, scannedAt, config, alreadyVerified = null }) {
  const reasons = [];
  const fail = (code, message) => reasons.push({ code, message });

  if (!result || result.ok !== true) {
    const err = result && (result.error?.message || result.error || result.code);
    fail('not_found', `CBE could not confirm this receipt${err ? ` (${typeof err === 'string' ? err : JSON.stringify(err)})` : ''}.`);
    return { ok: false, reasons, receipt: null, tipCents: 0 };
  }

  const receipt = readReceipt(result);
  const isCbe = CBE_SOURCES.has(receipt.source) || String(result.providerKey || '').toLowerCase() === 'cbe';
  if (!isCbe) {
    fail('not_cbe', 'Only CBE receipts are accepted.');
    return { ok: false, reasons, receipt, tipCents: 0 };
  }

  if (receipt.status != null && String(receipt.status).toUpperCase() !== 'COMPLETED') {
    fail('not_completed', `Payment status is ${receipt.status}, not COMPLETED.`);
  }

  const nameOk = namesMatch(receipt.receiverName, config.receiverName);
  const acctOk = accountMatches(receipt.receiverAccount, config.receiverAccountLast4);
  if (!nameOk || !acctOk || result.receiverCheck?.match === false) {
    fail('wrong_receiver', `Paid to ${receipt.receiverName || 'unknown'} (${receipt.receiverAccount || 'no account'}), not ${config.receiverName}.`);
  }

  if (receipt.amountCents == null) {
    fail('no_amount', 'Receipt shows no amount.');
  } else if (billCents != null && receipt.amountCents < billCents) {
    fail('amount_short', `Paid ${formatEtb(receipt.amountCents)}, bill is ${formatEtb(billCents)} (short ${formatEtb(billCents - receipt.amountCents)}).`);
  }

  if (!receipt.paidAt || Number.isNaN(receipt.paidAt.getTime())) {
    fail('no_time', `Could not read the payment time${receipt.rawDate ? ` ("${receipt.rawDate}")` : ''}.`);
  } else {
    const paidAt = new Date(receipt.paidAt.getTime() + config.timeShiftMinutes * 60000);
    receipt.paidAt = paidAt;
    // CBE often shows the time to the minute only; give that minute the benefit of the doubt.
    const minuteOnly = paidAt.getUTCSeconds() === 0 && !/:\d{2}:\d{2}/.test(String(receipt.rawDate));
    const maxMs = config.maxAgeMinutes * 60000 + (minuteOnly ? 59000 : 0);
    const ageMs = scannedAt.getTime() - paidAt.getTime();
    // MAX_AGE_MINUTES = 0 turns the age limit off (testing only).
    if (config.maxAgeMinutes > 0 && ageMs > maxMs) {
      const mins = Math.floor(ageMs / 60000);
      fail('too_old', `Paid at ${eatClock(paidAt)}, ${mins >= 120 ? Math.round(mins / 60) + ' hours' : mins + ' minutes'} ago. Limit is ${config.maxAgeMinutes} minutes.`);
    } else if (ageMs < -config.maxFutureMinutes * 60000) {
      fail('future_time', `Payment time ${eatClock(paidAt)} is in the future.`);
    }
  }

  if (!receipt.reference) {
    fail('no_reference', 'Receipt has no FT reference.');
  } else if (alreadyVerified) {
    fail('duplicate', `This receipt (${receipt.reference}) was already used${alreadyVerified.table_no ? ` for table ${alreadyVerified.table_no}` : ''} at ${eatClock(new Date(alreadyVerified.created_at))}.`);
  }

  const tipCents = reasons.length === 0 && billCents != null ? receipt.amountCents - billCents : 0;
  return { ok: reasons.length === 0, reasons, receipt, tipCents };
}

const num = (v, fallback) => (v == null || v === '' || !Number.isFinite(Number(v)) ? fallback : Number(v));

export function configFromEnv(env) {
  return {
    receiverName: env.RECEIVER_NAME || 'Zemba Gazebo Plc',
    receiverAccountLast4: String(env.RECEIVER_ACCOUNT_LAST4 || '6348'),
    // Last 8 digits of the restaurant's CBE account: lets an FT number alone be looked up.
    receiverAccountLast8: /^\d{8}$/.test(String(env.RECEIVER_ACCOUNT_LAST8 || '')) ? String(env.RECEIVER_ACCOUNT_LAST8) : null,
    maxAgeMinutes: num(env.MAX_AGE_MINUTES, 5),
    maxFutureMinutes: num(env.MAX_FUTURE_MINUTES, 2),
    timeShiftMinutes: num(env.PAYMENT_TIME_SHIFT_MINUTES, 0),
    dayStartHour: num(env.BUSINESS_DAY_START_HOUR, 0),
  };
}

/** Settings the admin saved on the admin page win over the environment defaults. */
export function applySettings(cfg, settings) {
  const out = { ...cfg };
  const acct = settings.receiver_account;
  if (settings.receiver_name) out.receiverName = settings.receiver_name;
  if (acct && /^\d{8,20}$/.test(acct)) {
    out.receiverAccount = acct;
    out.receiverAccountLast4 = acct.slice(-4);
    out.receiverAccountLast8 = acct.slice(-8);
  }
  if (settings.max_age_minutes != null && settings.max_age_minutes !== '' && Number.isFinite(Number(settings.max_age_minutes))) out.maxAgeMinutes = Number(settings.max_age_minutes);
  out.fromAdmin = { name: !!settings.receiver_name, account: !!acct, maxAge: settings.max_age_minutes != null };
  return out;
}
