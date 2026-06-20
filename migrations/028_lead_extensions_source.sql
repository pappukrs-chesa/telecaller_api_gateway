-- D0.6 — codify lead_extensions.source.
--
-- The column is INSERTed (leads.js:403/415) and SELECTed (queues.js getSixMonthQueue)
-- but no migration ever created it: it was hand-added to staging out-of-band, so a
-- fresh `npm run migrate` produced a schema where createLead + the six-month queue
-- throw. This migration creates it to match staging exactly
-- (varchar(100) NULL, after equipment_interest).
--
-- Guarded via INFORMATION_SCHEMA so it no-ops on the already-patched staging DB and
-- is safe to re-run.

SET @col := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'lead_extensions'
    AND COLUMN_NAME  = 'source'
);
SET @ddl := IF(@col = 0,
  'ALTER TABLE lead_extensions ADD COLUMN source VARCHAR(100) NULL AFTER equipment_interest',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
