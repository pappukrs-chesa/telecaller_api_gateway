-- Log each call attempt into SAP as a Phone Call Activity on the opportunity.
-- These columns track the SAP-side mirror of a lead_attempts row:
--   sap_activity_code — the created SAP Activity's ActivityCode (OCLG.ClgCode)
--   sap_sync_status   — pending (not yet pushed) | synced | failed (retryable)
--   sap_synced_at     — when the push succeeded
-- Fire-and-forget push lives in src/utils/sapActivitySync.js; a row stays
-- 'pending' when the feature flag (SAP_PUSH_CALL_ACTIVITIES) is off.

ALTER TABLE lead_attempts
  ADD COLUMN sap_activity_code INT NULL AFTER notes,
  ADD COLUMN sap_sync_status ENUM('pending','synced','failed') NOT NULL DEFAULT 'pending' AFTER sap_activity_code,
  ADD COLUMN sap_synced_at TIMESTAMP NULL AFTER sap_sync_status;
