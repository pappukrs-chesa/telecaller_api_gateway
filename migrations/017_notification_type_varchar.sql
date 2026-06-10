-- Phase 7: notifications.type was a restrictive ENUM that had drifted from the
-- type strings actually emitted in code (discount_approval_request,
-- reactivation_reminder, lead_handover, idle_lead_escalation, idle_lead_nudge,
-- ...). With the notification/idle/reactivation crons previously unable to
-- connect, the mismatch was latent; once they connect it causes silent
-- "Data truncated for column 'type'" insert failures. Make it a VARCHAR so the
-- notification type set is extensible without a schema change each time.
ALTER TABLE notifications MODIFY COLUMN type VARCHAR(64) NOT NULL;
