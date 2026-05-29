-- Migration 018: store lead source in MySQL for fast display
-- Previously source was only synced to SAP UDFs; now stored locally too.

ALTER TABLE lead_extensions
  ADD COLUMN source VARCHAR(100) NULL AFTER equipment_interest;
