-- Wrong-number recovery (P5.3) — void the call attempts that were made against the
-- BAD number so the Smart Call Log stops locking calling on the CORRECTED number.
-- The disposition state machine (utils/callLogState.js) locks calling whenever the
-- call history contains 'wrong_number'; that history is append-only, so recovering
-- the number could never unlock it. We MARK the voided attempts superseded (history
-- preserved for audit) and every disposition read excludes superseded rows, giving
-- the corrected number a clean, callable slate. Guarded ADD COLUMN (no-op for existing
-- rows — superseded_at defaults NULL until a recovery sets it).

SET @c := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_attempts' AND COLUMN_NAME = 'superseded_at');
SET @d := IF(@c = 0,
  'ALTER TABLE lead_attempts ADD COLUMN superseded_at DATETIME NULL DEFAULT NULL',
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
