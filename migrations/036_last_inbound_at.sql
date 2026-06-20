-- P4.7 — WhatsApp 24h customer-care window. last_inbound_at records when the
-- customer last messaged us; free-form (non-template) sends are only allowed
-- within 24h of it (template sends — all of ours today — are exempt). Updated on
-- every matched inbound in the webhook. Guarded ADD COLUMN.

SET @c := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions' AND COLUMN_NAME = 'last_inbound_at'
);
SET @d := IF(@c = 0,
  'ALTER TABLE lead_extensions ADD COLUMN last_inbound_at TIMESTAMP NULL',
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
