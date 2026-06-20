-- P1.3 — Not-Interested "Ask WHY" one-tap 3-way split. Required when
-- outcome='not_interested' (routeOutcome 422s without it):
--   genuine_no       -> ARCHIVED
--   timing_budget    -> RE-QUALIFICATION
--   already_purchased -> 24-month re-touch -> FIRST CONTACT
--
-- Guarded via INFORMATION_SCHEMA so it is safe to re-run.

SET @c := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'lead_attempts'
    AND COLUMN_NAME  = 'not_interested_reason'
);
SET @d := IF(@c = 0,
  "ALTER TABLE lead_attempts ADD COLUMN not_interested_reason ENUM('genuine_no','timing_budget','already_purchased') NULL AFTER outcome",
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
