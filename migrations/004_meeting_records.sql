-- Track1 §5.4 — meeting_records (shared)
-- Track 1 inserts rows with meeting_type='zoom'. Track 2 will eventually own
-- this schema and add physical-meeting fields + SLA timers; the columns
-- below cover both Zoom and (future) Physical so the schema is stable.

CREATE TABLE IF NOT EXISTS meeting_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  meeting_type ENUM('zoom','physical') NOT NULL,
  meeting_at TIMESTAMP NOT NULL,

  -- Zoom-specific (designer participation)
  layout_shared BOOLEAN NULL,
  design_fee_discussed BOOLEAN NULL,
  design_fee_paid BOOLEAN NULL,
  design_fee_declined BOOLEAN NULL,
  payment_proof_url VARCHAR(500) NULL,

  -- Physical-specific (Track 2 will populate)
  location VARCHAR(255) NULL,
  scheduled_by VARCHAR(50) NULL,
  assigned_salesperson VARCHAR(50) NULL,
  sla_timer_starts_at TIMESTAMP NULL,

  notes TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_opp_meetings (opportunity_doc_entry, meeting_at),
  INDEX idx_meeting_type (meeting_type)
);
