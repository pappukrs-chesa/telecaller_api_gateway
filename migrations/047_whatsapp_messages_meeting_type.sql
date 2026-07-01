-- Meeting confirmations (Zoom join link / physical venue) are now sent to the customer
-- over WhatsApp on booking and LOGGED to whatsapp_messages so they appear in the lead's
-- Replies thread with delivery receipts (same as recovery/quotation sends). Extend the
-- message_type ENUM with 'meeting'. Guarded (idempotent) — only MODIFYs if not present.

SET @has := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_messages'
    AND COLUMN_NAME = 'message_type' AND COLUMN_TYPE LIKE '%meeting%');
SET @d := IF(@has = 0,
  "ALTER TABLE whatsapp_messages MODIFY COLUMN message_type ENUM('recovery','drip','manual','quotation','meeting') NOT NULL",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
