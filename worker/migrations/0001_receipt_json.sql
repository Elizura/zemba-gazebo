-- Keep the full receipt data CBE returned (via links.et) with each scan, for records.
ALTER TABLE payments ADD COLUMN receipt_json TEXT;
