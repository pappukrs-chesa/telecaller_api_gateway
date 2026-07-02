-- 24-month "already purchased" long-cycle drip track.
--
-- The already-purchased not-interested branch used to PARK the lead dormant for 24
-- months with no sequence running (routeOutcome.scheduleReTouch). It now enters a real
-- drip track ('24_month') so a mid-cycle reply has content to run, and the drip engine
-- re-seeds FIRST CONTACT when the track completes at term (flowchart: already-purchased
-- → 24-month re-touch → FIRST CONTACT). `track` is an ENUM in three tables, so extend
-- all three. Each MODIFY is guarded (idempotent) — only runs if '24_month' is absent.

-- drip_sequence_state.track
SET @has := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drip_sequence_state'
    AND COLUMN_NAME = 'track' AND COLUMN_TYPE LIKE '%24_month%');
SET @d := IF(@has = 0,
  "ALTER TABLE drip_sequence_state MODIFY COLUMN track ENUM('1_month','3_month','6_plus_month','24_month') NOT NULL",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;

-- drip_sequence_history.track
SET @has := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drip_sequence_history'
    AND COLUMN_NAME = 'track' AND COLUMN_TYPE LIKE '%24_month%');
SET @d := IF(@has = 0,
  "ALTER TABLE drip_sequence_history MODIFY COLUMN track ENUM('1_month','3_month','6_plus_month','24_month') NOT NULL",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;

-- drip_message_content.track
SET @has := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drip_message_content'
    AND COLUMN_NAME = 'track' AND COLUMN_TYPE LIKE '%24_month%');
SET @d := IF(@has = 0,
  "ALTER TABLE drip_message_content MODIFY COLUMN track ENUM('1_month','3_month','6_plus_month','24_month') NOT NULL",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
