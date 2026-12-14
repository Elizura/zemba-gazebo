-- 0002: who recorded each payment, server-side sessions, rate limits,
-- settings (waiter password set from the admin site) and an audit log.

ALTER TABLE payments ADD COLUMN waiter_name TEXT;
ALTER TABLE payments ADD COLUMN reason_code TEXT;   -- first failed check, for filtering
ALTER TABLE payments ADD COLUMN client_ip TEXT;

-- Fill reason_code for scans recorded before this migration.
UPDATE payments SET reason_code = json_extract(reasons, '$[0].code')
  WHERE status = 'rejected' AND reasons IS NOT NULL AND json_valid(reasons);

CREATE INDEX IF NOT EXISTS payments_created ON payments (created_at);
CREATE INDEX IF NOT EXISTS payments_reference ON payments (reference);

-- A session is a random token in an HttpOnly cookie; only its SHA-256 is stored.
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,               -- sha256(token), hex
  role          TEXT NOT NULL CHECK (role IN ('waiter', 'admin')),
  waiter_name   TEXT,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT,
  client_ip     TEXT,
  user_agent    TEXT
);
CREATE INDEX IF NOT EXISTS sessions_role ON sessions (role, revoked_at, expires_at);

-- Fixed-window counters: login failures, scans per session.
CREATE TABLE IF NOT EXISTS rate_limits (
  key           TEXT PRIMARY KEY,
  window_start  INTEGER NOT NULL,               -- unix seconds
  count         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL,
  actor         TEXT NOT NULL,                  -- 'admin', 'waiter:<name>', 'system', 'anonymous'
  action        TEXT NOT NULL,                  -- login, login_failed, logout, password_changed, ...
  detail        TEXT,
  client_ip     TEXT
);
CREATE INDEX IF NOT EXISTS audit_created ON audit_log (created_at);
