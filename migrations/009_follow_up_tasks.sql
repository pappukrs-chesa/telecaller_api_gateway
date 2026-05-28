-- Phase 0: Follow-up task tracking.
-- SOP §8: Auto-created at T+1, T+3, T+7, T+14 after quote delivery.
-- Each completion requires objection_type + next_action_date.

CREATE TABLE IF NOT EXISTS follow_up_tasks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  quotation_id INT NULL,

  -- Schedule
  task_number TINYINT NOT NULL COMMENT '1=T+1d, 2=T+3d, 3=T+7d, 4=T+14d',
  due_at TIMESTAMP NOT NULL,
  status ENUM('pending','completed','overdue','cancelled') DEFAULT 'pending',

  -- Completion fields (mandatory on complete)
  objection_type ENUM('price','timing','competitor','features','budget','other') NULL,
  next_action_date DATE NULL,
  notes TEXT NULL,

  -- Ownership
  assigned_to VARCHAR(50) NOT NULL,
  completed_at TIMESTAMP NULL,
  completed_by VARCHAR(50) NULL,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_followup_lead (opportunity_doc_entry),
  INDEX idx_followup_due (status, due_at),
  INDEX idx_followup_assigned (assigned_to, status)
);
