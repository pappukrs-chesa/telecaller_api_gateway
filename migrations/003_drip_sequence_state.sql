-- Track1 §5.3 — drip_sequence_state
-- One row per lead actively in a drip track. The drip-engine queue uses
-- next_message_at + status to pick up rows that need a send.

CREATE TABLE IF NOT EXISTS drip_sequence_state (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL UNIQUE,
  track ENUM('1_month','3_month','6_plus_month') NOT NULL,
  current_message_index TINYINT DEFAULT 0,
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_message_sent_at TIMESTAMP NULL,
  next_message_at TIMESTAMP NULL,
  status ENUM(
    'active','exited_replied','exited_meeting_booked',
    'exited_completed','exited_manual'
  ) DEFAULT 'active',
  exited_at TIMESTAMP NULL,
  exit_reason VARCHAR(100) NULL,
  INDEX idx_next (next_message_at, status)
);
