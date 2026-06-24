-- Amendment 2 (Theme 7) — physical-meeting booking reconfirms the lead address.
-- Stamp WHEN it was reconfirmed (the address itself lives in lead_extensions.address).
-- Guarded ADD COLUMN.

SET @c := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_extensions' AND COLUMN_NAME='address_reconfirmed_at');
SET @d := IF(@c=0, 'ALTER TABLE lead_extensions ADD COLUMN address_reconfirmed_at TIMESTAMP NULL', 'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
