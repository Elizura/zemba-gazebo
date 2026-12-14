import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, toCents, configFromEnv } from '../src/checks.js';
import { parsePaymentDate, businessDay } from '../src/time.js';

const cfg = configFromEnv({});

// Shape of links.et's CBE "mb-json" result, filled with the real sample receipt
// FT2634421Q25 (Dec 10, 2026, 5:34 PM Addis = 14:34 UTC).
function sample(over = {}) {
  return {
    ok: true,
    providerKey: 'cbe',
    receipt: {
      source: 'mb-json',
      status: 'COMPLETED',
      payerName: 'Elisur Freyesus Zenebe',
      payerAccount: '1****0398',
      receiverName: 'Zemba Gazebo Plc',
      receiverAccount: '1****6348',
      paymentDate: '2026-12-10T14:34:00Z',
      reference: 'FT2634421Q25',
      transferredAmount: 625,
      totalAmount: 625.61,
      ...over,
    },
    receiverCheck: { match: true },
  };
}
const at = (iso) => new Date(iso);

test('sample receipt passes when scanned 3 minutes after payment', () => {
  const out = evaluate({ result: sample(), billCents: 60000, scannedAt: at('2026-12-10T14:37:00Z'), config: cfg });
  assert.equal(out.ok, true, JSON.stringify(out.reasons));
  assert.equal(out.tipCents, 2500);
  assert.equal(out.receipt.amountCents, 62500);
});

test('fees are not income: transferred amount is used, not total debited', () => {
  const out = evaluate({ result: sample(), billCents: 62561, scannedAt: at('2026-12-10T14:36:00Z'), config: cfg });
  assert.equal(out.ok, false);
  assert.equal(out.reasons[0].code, 'amount_short');
});

test('rejects payment to someone else (the first screenshot)', () => {
  const r = sample({ receiverName: 'Merwan Juneydi Abdulkadir', receiverAccount: '1****0016' });
  const out = evaluate({ result: r, billCents: 600, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['wrong_receiver']);
});

test('rejects right name but wrong account digits', () => {
  const out = evaluate({ result: sample({ receiverAccount: '1****9999' }), billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['wrong_receiver']);
});

test('rejects when links.et receiverCheck says mismatch', () => {
  const r = sample();
  r.receiverCheck = { match: false };
  const out = evaluate({ result: r, billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['wrong_receiver']);
});

test('5-minute window: 4m59s passes, 5m01s fails when bank gives seconds', () => {
  const r = () => sample({ paymentDate: '2026-12-10T14:34:10Z' });
  assert.equal(evaluate({ result: r(), billCents: 100, scannedAt: at('2026-12-10T14:39:09Z'), config: cfg }).ok, true);
  const late = evaluate({ result: r(), billCents: 100, scannedAt: at('2026-12-10T14:39:11Z'), config: cfg });
  assert.deepEqual(late.reasons.map((x) => x.code), ['too_old']);
});

test('minute-only bank time gets the rest of that minute', () => {
  const r = () => sample({ source: 'cbe-pdf', status: undefined, paymentDate: 'Dec 10, 2026, 5:34 PM' });
  assert.equal(evaluate({ result: r(), billCents: 100, scannedAt: at('2026-12-10T14:39:50Z'), config: cfg }).ok, true);
  assert.equal(evaluate({ result: r(), billCents: 100, scannedAt: at('2026-12-10T14:40:01Z'), config: cfg }).ok, false);
});

test('the Dec 10 sample is rejected as too old on Dec 13', () => {
  const out = evaluate({ result: sample(), billCents: 100, scannedAt: at('2026-12-13T15:00:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['too_old']);
  assert.match(out.reasons[0].message, /5:34 PM/);
});

test('rejects future payment time beyond drift', () => {
  const out = evaluate({ result: sample(), billCents: 100, scannedAt: at('2026-12-10T14:30:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['future_time']);
});

test('rejects non-completed status', () => {
  const out = evaluate({ result: sample({ status: 'PENDING' }), billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg });
  assert.deepEqual(out.reasons.map((x) => x.code), ['not_completed']);
});

test('rejects receipts from other providers, and Telebirr while it is not set up', () => {
  const r = sample({ source: 'awash-html' });
  r.providerKey = 'awash';
  assert.deepEqual(evaluate({ result: r, billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg }).reasons.map((x) => x.code), ['not_cbe']);
  const t = sample({ source: 'telebirr-html' });
  t.providerKey = 'telebirr';
  assert.deepEqual(evaluate({ result: t, billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg }).reasons.map((x) => x.code), ['telebirr_off']);
});

test('Telebirr date "14-12-2026 18:48:05" is Addis time', async () => {
  const { parsePaymentDate } = await import('../src/time.js');
  assert.equal(parsePaymentDate('14-12-2026 18:48:05').toISOString(), '2026-12-14T15:48:05.000Z');
});

test('rejects already-used receipt', () => {
  const out = evaluate({ result: sample(), billCents: 100, scannedAt: at('2026-12-10T14:35:00Z'), config: cfg, alreadyVerified: { table_no: '4', created_at: '2026-12-10T14:35:00Z' } });
  assert.deepEqual(out.reasons.map((x) => x.code), ['duplicate']);
  assert.match(out.reasons[0].message, /table 4/);
});

test('reports bank lookup failure', () => {
  const out = evaluate({ result: { ok: false, error: 'Receipt Data is not correct.' }, billCents: 100, scannedAt: new Date(), config: cfg });
  assert.equal(out.reasons[0].code, 'not_found');
});

test('time-shift setting corrects mislabelled bank times', () => {
  const c = { ...cfg, timeShiftMinutes: -180 };
  const r = sample({ paymentDate: '2026-12-10T17:34:00Z' }); // local time labelled UTC
  assert.equal(evaluate({ result: r, billCents: 100, scannedAt: at('2026-12-10T14:36:00Z'), config: c }).ok, true);
});

test('parsePaymentDate formats', () => {
  assert.equal(parsePaymentDate('Dec 10, 2026, 5:34 PM').toISOString(), '2026-12-10T14:34:00.000Z');
  assert.equal(parsePaymentDate('12/10/2026, 5:34:20 PM').toISOString(), '2026-12-10T14:34:20.000Z');
  assert.equal(parsePaymentDate('1/1/2026, 00:00:00 AM').toISOString(), '2025-12-31T21:00:00.000Z');
  assert.equal(parsePaymentDate('2026-12-10T17:34:00').toISOString(), '2026-12-10T14:34:00.000Z');
  assert.equal(parsePaymentDate('2026-12-10T14:34:00Z').toISOString(), '2026-12-10T14:34:00.000Z');
  assert.equal(parsePaymentDate('Dec 13, 2026 12:05 AM').toISOString(), '2026-12-12T21:05:00.000Z');
  assert.equal(parsePaymentDate('garbage'), null);
});

test('businessDay uses Addis time and start hour', () => {
  assert.equal(businessDay(at('2026-12-10T21:30:00Z')), '2026-12-11'); // 00:30 Addis
  assert.equal(businessDay(at('2026-12-10T21:30:00Z'), 6), '2026-12-10');
});

test('toCents', () => {
  assert.equal(toCents('625.00 ETB'), 62500);
  assert.equal(toCents('1,250.5'), 125050);
  assert.equal(toCents(6.61), 661);
  assert.equal(toCents(''), null);
});

test('MAX_AGE_MINUTES=0 turns the age limit off (testing), other checks still apply', () => {
  const off = configFromEnv({ MAX_AGE_MINUTES: '0' });
  const old = evaluate({ result: sample(), billCents: 60000, scannedAt: at('2026-12-13T09:00:00Z'), config: off });
  assert.equal(old.ok, true, JSON.stringify(old.reasons));
  const wrong = evaluate({ result: sample({ receiverName: 'Someone Else', receiverAccount: '1****0016' }), billCents: 60000, scannedAt: at('2026-12-13T09:00:00Z'), config: off });
  assert.equal(wrong.ok, false);
  assert.equal(evaluate({ result: sample(), billCents: 60000, scannedAt: at('2026-12-13T09:00:00Z'), config: cfg }).reasons[0].code, 'too_old');
});
