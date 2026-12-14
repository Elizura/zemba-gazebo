-- 0003: Telebirr payments next to CBE. Every earlier row is a CBE payment.
ALTER TABLE payments ADD COLUMN method TEXT NOT NULL DEFAULT 'cbe';
