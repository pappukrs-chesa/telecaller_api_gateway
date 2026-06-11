-- Persist the customer contact / location / interest the telecaller captures at
-- intake directly on lead_extensions. Previously these went ONLY to SAP (BP +
-- opportunity), so the dashboard had nothing to show whenever the live SAP BP
-- fetch was slow or down — every lead rendered blank. Storing them locally makes
-- the lead-detail view instant and reliable; SAP stays a best-effort enrichment.
ALTER TABLE lead_extensions
  ADD COLUMN phone           VARCHAR(32)  NULL,
  ADD COLUMN whatsapp_number VARCHAR(32)  NULL,
  ADD COLUMN email           VARCHAR(190) NULL,
  ADD COLUMN city            VARCHAR(120) NULL,
  ADD COLUMN state           VARCHAR(120) NULL,
  ADD COLUMN pincode         VARCHAR(20)  NULL,
  ADD COLUMN address         VARCHAR(255) NULL,
  ADD COLUMN product1_id     VARCHAR(60)  NULL,
  ADD COLUMN product2_id     VARCHAR(60)  NULL,
  ADD COLUMN category        VARCHAR(80)  NULL,
  ADD COLUMN interest_level  VARCHAR(40)  NULL;
