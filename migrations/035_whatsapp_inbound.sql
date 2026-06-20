-- P4.1/P4.8/P4.9 — persist every inbound WhatsApp message. The UNIQUE wa_message_id
-- dedups Meta redeliveries (P4.0 idempotency); unmatched rows (opportunity_doc_entry
-- NULL) are kept for the reconciliation report (P4.8). intent is the classifier
-- verdict (P4.2). context_message_id is the outbound the customer replied to (P4.3).

CREATE TABLE IF NOT EXISTS whatsapp_inbound (
  id INT AUTO_INCREMENT PRIMARY KEY,
  wa_message_id VARCHAR(120) NULL UNIQUE,
  from_phone VARCHAR(32) NOT NULL,
  context_message_id VARCHAR(120) NULL,
  opportunity_doc_entry INT NULL,
  body TEXT NULL,
  intent ENUM('stop','meeting','zoom','vague') NULL,
  matched BOOLEAN NOT NULL DEFAULT FALSE,
  received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_opp (opportunity_doc_entry, intent),
  INDEX idx_unmatched (matched, received_at)
);
