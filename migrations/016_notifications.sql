-- Phase 7: In-app notification system.
-- Stores notifications for users (SLA breaches, discount approvals, follow-up reminders, etc.)

CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  recipient VARCHAR(50) NOT NULL COMMENT 'username of the recipient',
  type ENUM(
    'sla_breach','discount_request','discount_approved','discount_rejected',
    'follow_up_due','follow_up_overdue','lead_closed','quote_delivered',
    'quote_read','system'
  ) NOT NULL,
  title VARCHAR(200) NOT NULL,
  body TEXT NULL,
  link VARCHAR(300) NULL COMMENT 'Deep link to relevant page (e.g. lead detail)',
  is_read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_notif_recipient (recipient, is_read, created_at),
  INDEX idx_notif_type (type)
);
