-- Phase 4: Store SAP CardCode on lead_extensions for quotation builder access.
-- Previously only returned in the create response, not persisted in MySQL.

ALTER TABLE lead_extensions ADD COLUMN customer_card_code VARCHAR(20) NULL AFTER opportunity_doc_entry;
ALTER TABLE lead_extensions ADD COLUMN customer_name VARCHAR(200) NULL AFTER customer_card_code;
