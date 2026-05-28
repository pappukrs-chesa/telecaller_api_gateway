-- Phase 0: Lead closure records.
-- SOP §9: WON requires fulfillment details. LOST requires competitive intel.

CREATE TABLE IF NOT EXISTS closure_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL UNIQUE,
  outcome ENUM('won','lost') NOT NULL,

  -- WON fields (SOP §9.2)
  signed_quote_url VARCHAR(500) NULL,
  advance_payment_proof_url VARCHAR(500) NULL,
  dispatch_date DATE NULL,
  installation_date DATE NULL,

  -- LOST fields (SOP §9.3)
  lost_reason ENUM(
    'price','timing','competitor','features','budget',
    'no_response','went_local','other'
  ) NULL,
  competitor_name VARCHAR(150) NULL,
  price_gap_range ENUM('<5%','5-10%','10-20%','>20%') NULL,
  reactivation_flag BOOLEAN DEFAULT FALSE COMMENT 'If true, auto-move to 6+ month funnel',

  -- SAP sync
  sap_order_doc_entry INT NULL COMMENT 'SAP Sales Order DocEntry (WON only)',

  closed_by VARCHAR(50) NOT NULL,
  closed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_closure_outcome (outcome)
);
