-- D1.4 — WhatsApp opt-out flag on lead_extensions.
--
-- Set when an inbound message is a STOP/UNSUBSCRIBE (DS.4). The drip scan and any
-- future outbound messaging must skip opted-out leads (Meta policy + basic
-- courtesy). Added ahead of the DS.4 STOP-detection wiring so the column exists
-- when that lands.
--
-- Two columns, each guarded via INFORMATION_SCHEMA so the migration is safe to
-- re-run against a hand-patched schema.

SET @c1 := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'lead_extensions'
    AND COLUMN_NAME  = 'whatsapp_opted_out'
);
SET @d1 := IF(@c1 = 0,
  'ALTER TABLE lead_extensions ADD COLUMN whatsapp_opted_out BOOLEAN NOT NULL DEFAULT FALSE',
  'DO 0'
);
PREPARE s1 FROM @d1; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @c2 := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'lead_extensions'
    AND COLUMN_NAME  = 'whatsapp_opted_out_at'
);
SET @d2 := IF(@c2 = 0,
  'ALTER TABLE lead_extensions ADD COLUMN whatsapp_opted_out_at TIMESTAMP NULL AFTER whatsapp_opted_out',
  'DO 0'
);
PREPARE s2 FROM @d2; EXECUTE s2; DEALLOCATE PREPARE s2;
