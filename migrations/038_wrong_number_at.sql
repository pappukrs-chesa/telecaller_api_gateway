-- P5.3/P5.6 — wrong-number 7-day recovery clock. Set when a call is logged
-- 'wrong_number'; cleared when the number is recovered (re-seeds FIRST CONTACT).
-- The timeout scanner archives leads still set after 7 days. Guarded ADD COLUMN.

SET @c := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_extensions' AND COLUMN_NAME='wrong_number_at');
SET @d := IF(@c=0, 'ALTER TABLE lead_extensions ADD COLUMN wrong_number_at TIMESTAMP NULL', 'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
