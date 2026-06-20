-- P1.2 — Call Back scheduling + Amendment Gap 2 per-callback-request retry counter.
--   callback_at          — the next scheduled callback time (cb_sch: customer time / next day)
--   callback_retry_count — no-answer tries for the CURRENT callback request. Reset
--                          to 0 when a NEW call_back_requested is logged; at the cap
--                          (1-2) the lead is handed to a drip, NEVER a fresh callback
--                          loop — so the path always terminates.
--
-- Each column guarded via INFORMATION_SCHEMA so it is safe to re-run.

SET @c1 := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions' AND COLUMN_NAME = 'callback_at'
);
SET @d1 := IF(@c1 = 0,
  'ALTER TABLE lead_extensions ADD COLUMN callback_at DATETIME NULL',
  'DO 0'
);
PREPARE s1 FROM @d1; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @c2 := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions' AND COLUMN_NAME = 'callback_retry_count'
);
SET @d2 := IF(@c2 = 0,
  'ALTER TABLE lead_extensions ADD COLUMN callback_retry_count TINYINT NOT NULL DEFAULT 0',
  'DO 0'
);
PREPARE s2 FROM @d2; EXECUTE s2; DEALLOCATE PREPARE s2;
