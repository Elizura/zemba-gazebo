// Addis Ababa is UTC+3 all year (no daylight saving).
export const EAT_OFFSET_MINUTES = 180;

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function fromEat(y, mo, d, h, mi, s) {
  return new Date(Date.UTC(y, mo, d, h, mi, s) - EAT_OFFSET_MINUTES * 60000);
}

function to24(hour, ampm) {
  if (!ampm) return hour;
  const pm = ampm.toUpperCase() === 'PM';
  if (hour === 12 || hour === 0) return pm ? 12 : 0;
  return pm ? hour + 12 : hour;
}

/**
 * Parse a bank payment time. Times without a zone are Addis Ababa local time.
 * Handles ISO 8601, "14-12-2026 18:48:05" (Telebirr), "12/10/2026, 5:34:00 PM" and "Dec 10, 2026, 5:34 PM".
 * Returns a Date or null.
 */
export function parsePaymentDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return new Date(value);
  const s = String(value).trim();

  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    if (m[7]) return new Date(Date.parse(s.replace(' ', 'T')));
    return fromEat(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  }

  // Telebirr: "14-12-2026 18:48:05" (day first).
  m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return fromEat(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0));

  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (m) return fromEat(+m[3], +m[1] - 1, +m[2], to24(+m[4], m[7]), +m[5], +(m[6] || 0));

  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) {
    return fromEat(+m[3], MONTHS[m[1].toLowerCase()], +m[2], to24(+m[4], m[7]), +m[5], +(m[6] || 0));
  }
  return null;
}

/** The business day (YYYY-MM-DD, Addis Ababa) a moment belongs to. */
export function businessDay(date, startHour = 0) {
  const shifted = new Date(date.getTime() + (EAT_OFFSET_MINUTES - startHour * 60) * 60000);
  return shifted.toISOString().slice(0, 10);
}

/** Format a Date as Addis Ababa local time, e.g. "5:34 PM". */
export function eatClock(date) {
  const t = new Date(date.getTime() + EAT_OFFSET_MINUTES * 60000);
  let h = t.getUTCHours();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${String(t.getUTCMinutes()).padStart(2, '0')} ${ampm}`;
}
