-- Track1 §5.1 — lead_extensions
-- Owned by Track 1; Track 2 reads from this table after handoff. The
-- single column `assigned_to` flips between telecaller and salesperson at
-- handoff time. `stage` mirrors the SAP Opportunity stage so the dashboards
-- can render funnel state without round-tripping to SAP.

CREATE TABLE IF NOT EXISTS lead_extensions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL UNIQUE,

  -- Identity
  purchase_type ENUM('new_setup','upgrade','replacement','expansion') NULL,
  equipment_interest VARCHAR(255) NULL,
  phone_verified BOOLEAN DEFAULT FALSE,

  -- Qualification
  decision_maker VARCHAR(150) NULL,
  dentist_type ENUM(
    'general_practitioner','orthodontist','endodontist',
    'prosthodontist_implantologist','oral_maxillofacial_surgeon','other'
  ) NULL,
  dentist_type_other VARCHAR(100) NULL,
  practice_type ENUM(
    'solo_practice','group_clinic','multi_specialty_clinic',
    'chain_corporate','hospital_or_academic','other'
  ) NULL,
  practice_type_other VARCHAR(100) NULL,
  budget_range ENUM('<5L','5-10L','10-25L','25L+') NULL,
  funding_method ENUM('cash','loan','not_sure') NULL,

  -- Ownership + stage
  assigned_to VARCHAR(50) NOT NULL,
  stage VARCHAR(50) NOT NULL,
  handed_off_at TIMESTAMP NULL,
  handoff_from VARCHAR(50) NULL,

  -- Routing decision (set at first successful call)
  first_call_route ENUM('online_meeting','physical_meeting','drip_info','pending')
    DEFAULT 'pending',

  -- Dormancy tracking
  dormant_since TIMESTAMP NULL,
  archive_reason VARCHAR(100) NULL,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  INDEX idx_assigned (assigned_to, stage),
  INDEX idx_dormant (dormant_since)
);
