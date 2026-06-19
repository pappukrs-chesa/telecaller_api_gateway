-- D0.3 — bounded-retry counter for the drip engine.
--
-- The engine now advances a track only when a message actually sends (see
-- dripEngine.processor.js). This column counts CONSECUTIVE failed sends
-- (missing/invalid number, Meta error). After MAX_SEND_ATTEMPTS the row is
-- parked as status='exited_manual' (exit_reason 'needs_attention: ...') for
-- manual review, instead of wedging the tick forever or — as the old code did —
-- silently advancing and archiving a lead that received nothing. Reset to 0 on
-- every successful send.
--
-- Guarded via INFORMATION_SCHEMA so it is safe to re-run against a staging
-- schema that may have been hand-patched out-of-band.

SET @col := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'drip_sequence_state'
    AND COLUMN_NAME  = 'send_attempts'
);
SET @ddl := IF(@col = 0,
  'ALTER TABLE drip_sequence_state ADD COLUMN send_attempts TINYINT NOT NULL DEFAULT 0 AFTER current_message_index',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
