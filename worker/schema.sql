-- Every scan is recorded; only status = 'verified' counts as revenue.
CREATE TABLE IF NOT EXISTS payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT    NOT NULL,          -- scan time, UTC ISO
  business_day     TEXT    NOT NULL,          -- YYYY-MM-DD, Addis Ababa
  status           TEXT    NOT NULL CHECK (status IN ('verified', 'rejected')),
  reasons          TEXT,                      -- JSON array of failed checks
  table_no         TEXT,
  note             TEXT,
  bill_cents       INTEGER,
  amount_cents     INTEGER,                   -- transferred amount, excludes fees
  reference        TEXT,                      -- CBE FT number
  payer_name       TEXT,
  payer_account    TEXT,
  receiver_name    TEXT,
  receiver_account TEXT,
  paid_at          TEXT,                      -- bank payment time, UTC ISO
  receipt_url      TEXT,
  receipt_json     TEXT                       -- full bank receipt data, for records
);

-- One FT number can be revenue only once.
CREATE UNIQUE INDEX IF NOT EXISTS payments_verified_reference
  ON payments (reference) WHERE status = 'verified';

CREATE INDEX IF NOT EXISTS payments_day ON payments (business_day, status);
