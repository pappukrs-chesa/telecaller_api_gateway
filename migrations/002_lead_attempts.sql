-- Track1 §5.2 — lead_attempts
-- Every call attempt + WhatsApp recovery action lands here. The no-response
-- state machine reads `attempt_number` and `outcome` to decide next step.

CREATE TABLE IF NOT EXISTS lead_attempts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  attempt_type ENUM('call','whatsapp_recovery','retry_call') NOT NULL,
  attempt_number TINYINT NOT NULL,
  outcome ENUM(
    'no_response','wrong_number','not_interested',
    'call_back_requested','engaged','replied'
  ) NOT NULL,
  attempted_by VARCHAR(50) NOT NULL,
  notes TEXT NULL,
  attempted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_opp_attempts (opportunity_doc_entry, attempted_at)
);
