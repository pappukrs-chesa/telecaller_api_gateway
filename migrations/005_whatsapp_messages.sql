-- Outbound WhatsApp log. Both recovery and drip writes land here so
-- replies (handled by the webhook in the main gateway) can match by
-- whatsapp_message_id to figure out which lead replied.

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  phone VARCHAR(20) NOT NULL,
  template_name VARCHAR(100) NOT NULL,
  message_type ENUM('recovery','drip','manual') NOT NULL,
  drip_track ENUM('1_month','3_month','6_plus_month') NULL,
  drip_index TINYINT NULL,
  whatsapp_message_id VARCHAR(120) NULL,
  payload JSON NULL,
  sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_opp (opportunity_doc_entry, sent_at),
  INDEX idx_wamid (whatsapp_message_id)
);
