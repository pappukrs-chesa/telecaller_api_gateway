-- Amendment 2 (Theme 8) — editable Zoom outcome + the pluggable design-fee payment seam.
-- Adds outcome-edit columns (the rep edits the zoom call-log row post-meeting) and the
-- payment-link seam columns (NO real provider wired — see services/paymentLink.js).
-- Guarded per-column ADDs (INFORMATION_SCHEMA check + PREPARE/EXECUTE).

SET @c1 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='meeting_records' AND COLUMN_NAME='outcome_notes');
SET @d1 := IF(@c1=0, 'ALTER TABLE meeting_records ADD COLUMN outcome_notes TEXT NULL', 'DO 0');
PREPARE s FROM @d1; EXECUTE s; DEALLOCATE PREPARE s;

SET @c2 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='meeting_records' AND COLUMN_NAME='outcome_recorded_at');
SET @d2 := IF(@c2=0, 'ALTER TABLE meeting_records ADD COLUMN outcome_recorded_at TIMESTAMP NULL', 'DO 0');
PREPARE s FROM @d2; EXECUTE s; DEALLOCATE PREPARE s;

SET @c3 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='meeting_records' AND COLUMN_NAME='design_fee_payment_status');
SET @d3 := IF(@c3=0, "ALTER TABLE meeting_records ADD COLUMN design_fee_payment_status ENUM('none','link_sent','paid','declined') NOT NULL DEFAULT 'none'", 'DO 0');
PREPARE s FROM @d3; EXECUTE s; DEALLOCATE PREPARE s;

SET @c4 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='meeting_records' AND COLUMN_NAME='design_fee_payment_link_url');
SET @d4 := IF(@c4=0, 'ALTER TABLE meeting_records ADD COLUMN design_fee_payment_link_url VARCHAR(500) NULL', 'DO 0');
PREPARE s FROM @d4; EXECUTE s; DEALLOCATE PREPARE s;

SET @c5 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='meeting_records' AND COLUMN_NAME='design_fee_payment_ref');
SET @d5 := IF(@c5=0, 'ALTER TABLE meeting_records ADD COLUMN design_fee_payment_ref VARCHAR(100) NULL', 'DO 0');
PREPARE s FROM @d5; EXECUTE s; DEALLOCATE PREPARE s;
