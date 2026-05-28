-- Phase 0: Add physical meeting SLA + quotation tracking columns.
-- SOP §4B: meeting summary (6h SLA), quotation (12h SLA), decision timeline.

ALTER TABLE meeting_records
  ADD COLUMN meeting_summary_url VARCHAR(500) NULL AFTER sla_timer_starts_at,
  ADD COLUMN meeting_summary_uploaded_at TIMESTAMP NULL AFTER meeting_summary_url,
  ADD COLUMN quotation_id INT NULL AFTER meeting_summary_uploaded_at,
  ADD COLUMN decision_timeline_confirmed BOOLEAN DEFAULT FALSE AFTER quotation_id,
  ADD COLUMN sla_summary_breached BOOLEAN DEFAULT FALSE AFTER decision_timeline_confirmed,
  ADD COLUMN sla_quote_breached BOOLEAN DEFAULT FALSE AFTER sla_summary_breached;
