-- P2.1 — call_nudges: the rep's "a call is due" worklist and the single call-channel
-- substrate (Decision #3). One row = one scheduled call for a lead, materialised by:
--   first_contact  — the 4 opening call attempts
--   callback       — a scheduled / retried callback
--   drip_anchor    — a "call-led" drip touch
--   requalification — a re-surfaced lead needing a fresh call
-- The Calls-Due worklist (Phase 6) reads pending rows by assigned_to + scheduled_at.
-- Completing a nudge logs a disposition through logAttempt (Phase 2 wiring), which
-- stamps source_attempt_id + done_at. Idempotency (one pending per opp+reason) is
-- enforced in code (scheduleCallNudge supersedes the prior pending row).

CREATE TABLE IF NOT EXISTS call_nudges (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  reason ENUM('first_contact','callback','drip_anchor','requalification') NOT NULL,
  touch_index TINYINT NULL,
  scheduled_at DATETIME NOT NULL,
  slot ENUM('morning','evening','absolute') NULL,
  status ENUM('pending','done','skipped','cancelled','superseded') NOT NULL DEFAULT 'pending',
  assigned_to VARCHAR(190) NULL,
  source_attempt_id INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  done_at DATETIME NULL,
  INDEX idx_due (assigned_to, status, scheduled_at),
  INDEX idx_opp (opportunity_doc_entry, status)
);
