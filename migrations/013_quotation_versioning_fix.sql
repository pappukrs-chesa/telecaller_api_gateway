-- Phase 4: Fix quotation versioning — allow multiple versions with same quote_number.
-- Original migration 010 had UNIQUE on quote_number alone, which blocks version creation.

ALTER TABLE quotations DROP INDEX quote_number;
ALTER TABLE quotations ADD UNIQUE INDEX idx_quote_number_version (quote_number, version);
