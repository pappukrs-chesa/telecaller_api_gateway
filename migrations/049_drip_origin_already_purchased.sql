-- The 24-month "already purchased" long-cycle drip (migration 048) enters the drip with
-- origin_outcome='already_purchased' (routeOutcome.js). drip_sequence_state.origin_outcome
-- is an ENUM (migration 023) that predates this origin, so extend it. Guarded (idempotent)
-- — only MODIFYs if 'already_purchased' is not already a member.

SET @has := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drip_sequence_state'
    AND COLUMN_NAME = 'origin_outcome' AND COLUMN_TYPE LIKE '%already_purchased%');
SET @d := IF(@has = 0,
  "ALTER TABLE drip_sequence_state MODIFY COLUMN origin_outcome ENUM('engaged_not_ready','callback_exhausted','requalification','already_purchased') NULL",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
