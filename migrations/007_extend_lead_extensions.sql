-- Phase 0: Add missing qualification + SLA columns to lead_extensions.
-- phone_verified already exists from 001. Adding:
--   - competitor_evaluated   (SOP §3 G3 — mandatory at qualification)
--   - purchase_type_class    (SOP §3 G4 — re-confirmation at qualification)
--   - timeline               (SOP §3 — 3-tier: 1_month / 3_months / 6_plus_months)
--   - crm_locked             (SOP §4B — lock CRM actions on quote SLA breach)
--   - crm_locked_reason      (reason for lock)
--   - reactivation_flag      (SOP §9 — auto-move to 6+ month funnel)
--   - reactivate_by          (target date for re-engagement)

ALTER TABLE lead_extensions
  ADD COLUMN competitor_evaluated VARCHAR(150) NULL AFTER funding_method,
  ADD COLUMN purchase_type_class ENUM('new_setup','upgrade','replacement','expansion') NULL AFTER competitor_evaluated,
  ADD COLUMN timeline ENUM('1_month','3_months','6_plus_months') NULL AFTER purchase_type_class,
  ADD COLUMN crm_locked BOOLEAN DEFAULT FALSE AFTER archive_reason,
  ADD COLUMN crm_locked_reason VARCHAR(255) NULL AFTER crm_locked,
  ADD COLUMN reactivation_flag BOOLEAN DEFAULT FALSE AFTER crm_locked_reason,
  ADD COLUMN reactivate_by DATE NULL AFTER reactivation_flag;
