-- Phase 0: Discount approval tracking.
-- SOP §7: Discount beyond threshold requires manager approval.

CREATE TABLE IF NOT EXISTS discount_approvals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  quotation_id INT NOT NULL,
  discount_pct DECIMAL(5,2) NOT NULL,
  threshold_pct DECIMAL(5,2) NOT NULL COMMENT 'Configured limit at time of request',

  status ENUM('pending','approved','rejected') DEFAULT 'pending',

  requested_by VARCHAR(50) NOT NULL,
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  reviewed_by VARCHAR(50) NULL,
  reviewed_at TIMESTAMP NULL,
  review_notes TEXT NULL,

  INDEX idx_approval_quote (quotation_id),
  INDEX idx_approval_status (status),
  CONSTRAINT fk_approval_quote FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE CASCADE
);
