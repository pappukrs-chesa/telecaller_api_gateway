-- Phase 3 (B9): add 'failed' to quotations.status so a WhatsApp send failure
-- can be recorded. Without it, both the send-path failure handler and the
-- delivery webhook's failure update silently errored (Data truncated), and
-- retry-send — which gates on status='failed' — was permanently unreachable.
ALTER TABLE quotations
  MODIFY COLUMN status
  ENUM('draft','sent','delivered','read','accepted','rejected','expired','failed')
  DEFAULT 'draft';
