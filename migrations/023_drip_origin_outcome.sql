-- P1.1 — why a lead entered a drip track, so per-entry content/behaviour can
-- differ and the routing is auditable. Set by routeOutcome / enterDripForLead:
--   engaged_not_ready  — Engaged but "ready for a meeting now?" = no
--   callback_exhausted — callback no-answer retries used up (Amendment Gap 2)
--   requalification    — re-surfaced lead, fresh-captured bucket (Decision #1)
--
-- Guarded via INFORMATION_SCHEMA so it is safe to re-run.

SET @c := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'drip_sequence_state'
    AND COLUMN_NAME  = 'origin_outcome'
);
SET @d := IF(@c = 0,
  "ALTER TABLE drip_sequence_state ADD COLUMN origin_outcome ENUM('engaged_not_ready','callback_exhausted','requalification') NULL AFTER track",
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
