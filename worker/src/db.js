// D1 helpers: rate limits, settings and the audit log.

const nowIso = () => new Date().toISOString();

/**
 * Fixed-window counter. Adds one hit and returns the count in the current window.
 * One statement, so concurrent requests cannot both slip under the limit.
 */
export async function hit(db, key, windowSeconds, now = Date.now()) {
  const windowStart = Math.floor(now / 1000 / windowSeconds) * windowSeconds;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first();
  return row ? row.count : 1;
}

/** Current count in the window without adding a hit. */
export async function peek(db, key, windowSeconds, now = Date.now()) {
  const windowStart = Math.floor(now / 1000 / windowSeconds) * windowSeconds;
  const row = await db.prepare('SELECT count FROM rate_limits WHERE key = ? AND window_start = ?').bind(key, windowStart).first();
  return row ? row.count : 0;
}

export async function getSetting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(db, key, value) {
  await db
    .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(key, value, nowIso())
    .run();
}

export async function audit(db, { actor, action, detail = null, ip = null }) {
  try {
    await db
      .prepare('INSERT INTO audit_log (created_at, actor, action, detail, client_ip) VALUES (?, ?, ?, ?, ?)')
      .bind(nowIso(), actor, action, detail == null ? null : String(detail).slice(0, 500), ip)
      .run();
  } catch (e) {
    // The audit log must never break the request it describes.
    console.error('audit failed', e);
  }
}

/** Daily housekeeping (cron): drop dead sessions and old counters. */
export async function cleanup(db, now = Date.now()) {
  const weekAgo = new Date(now - 7 * 86400000).toISOString();
  await db.prepare('DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)').bind(weekAgo, weekAgo).run();
  await db.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(Math.floor(now / 1000) - 86400).run();
}

export async function allSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}
