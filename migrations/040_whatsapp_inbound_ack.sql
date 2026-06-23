-- Issue 3 — "replied" unread state on inbound WhatsApp messages. acknowledged_at is
-- NULL until the rep opens the lead's Replies tab (POST /leads/:id/replies/ack),
-- which sets it to NOW(). Queue rows surface a "Replied" badge while any inbound for
-- the lead is still unacknowledged. Guarded ADD COLUMN (idempotent re-run safe).

SET @c := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_inbound' AND COLUMN_NAME = 'acknowledged_at'
);
SET @d := IF(@c = 0,
  'ALTER TABLE whatsapp_inbound ADD COLUMN acknowledged_at TIMESTAMP NULL',
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
