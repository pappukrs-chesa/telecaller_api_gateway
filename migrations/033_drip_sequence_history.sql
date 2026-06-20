-- P3.5 — re-entry audit. drip_sequence_state is keyed UNIQUE per lead, so a
-- re-surfaced lead re-entering a drip resets the row (index→0, status→active) and
-- loses the prior run. enterDripForLead now snapshots the existing row here first,
-- so re-qualification / callback-exhaustion re-entries keep an audit trail instead
-- of silently overwriting.

CREATE TABLE IF NOT EXISTS drip_sequence_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  track ENUM('1_month','3_month','6_plus_month') NOT NULL,
  origin_outcome VARCHAR(40) NULL,
  current_message_index TINYINT NULL,
  status VARCHAR(40) NULL,
  started_at TIMESTAMP NULL,
  ended_at TIMESTAMP NULL,
  exit_reason VARCHAR(120) NULL,
  archived_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_opp (opportunity_doc_entry)
);
