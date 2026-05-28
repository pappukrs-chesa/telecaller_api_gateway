-- Phase 0: Quotation tables.
-- SOP §5: All quotations created in-system. Auto-numbered DE-YYYY-MM-XXXX.
-- Version-controlled — edits create new version, previous immutable.

CREATE TABLE IF NOT EXISTS quotations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opportunity_doc_entry INT NOT NULL,
  quote_number VARCHAR(20) NOT NULL UNIQUE COMMENT 'Format: DE-YYYY-MM-XXXX',
  version INT NOT NULL DEFAULT 1,
  is_latest BOOLEAN DEFAULT TRUE,

  -- Customer
  customer_card_code VARCHAR(20) NOT NULL,
  customer_name VARCHAR(200) NULL,

  -- Totals
  subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
  discount_pct DECIMAL(5,2) DEFAULT 0,
  discount_amount DECIMAL(12,2) DEFAULT 0,
  tax_total DECIMAL(12,2) NOT NULL DEFAULT 0,
  grand_total DECIMAL(12,2) NOT NULL DEFAULT 0,

  -- Terms
  validity_date DATE NOT NULL,
  payment_terms VARCHAR(100) NOT NULL,

  -- Status
  status ENUM('draft','sent','delivered','read','accepted','rejected','expired') DEFAULT 'draft',

  -- WhatsApp delivery tracking
  wa_message_id VARCHAR(100) NULL,
  sent_at TIMESTAMP NULL,
  delivered_at TIMESTAMP NULL,
  read_at TIMESTAMP NULL,

  -- PDF
  pdf_url VARCHAR(500) NULL,

  -- SAP sync
  sap_doc_entry INT NULL COMMENT 'SAP Quotation DocEntry once synced',

  -- Audit
  created_by VARCHAR(50) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  INDEX idx_quote_lead (opportunity_doc_entry),
  INDEX idx_quote_status (status),
  INDEX idx_quote_latest (is_latest, opportunity_doc_entry)
);

CREATE TABLE IF NOT EXISTS quotation_line_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  quotation_id INT NOT NULL,
  line_number INT NOT NULL,

  item_code VARCHAR(50) NOT NULL,
  description VARCHAR(500) NULL,
  quantity INT NOT NULL DEFAULT 1,
  unit_price DECIMAL(12,2) NOT NULL,
  tax_group VARCHAR(20) NULL COMMENT 'SAP VatGroup e.g. GST18',
  tax_amount DECIMAL(12,2) DEFAULT 0,
  line_total DECIMAL(12,2) NOT NULL,

  INDEX idx_lineitem_quote (quotation_id),
  CONSTRAINT fk_lineitem_quote FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE CASCADE
);
