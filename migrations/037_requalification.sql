-- P5.1 — re-qualification as a real work item. A re-surfaced lead (drip reply
-- "changed details", not-interested-timing) needs a FRESH timeline+budget capture
-- before re-entering a drip (Amendment Gap 3). requalify_pending flags it for the
-- re-qual queue; the rep's fresh capture clears it. Guarded ADD COLUMN.

SET @c1 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_extensions' AND COLUMN_NAME='requalify_pending');
SET @d1 := IF(@c1=0, 'ALTER TABLE lead_extensions ADD COLUMN requalify_pending BOOLEAN NOT NULL DEFAULT FALSE', 'DO 0');
PREPARE s1 FROM @d1; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @c2 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_extensions' AND COLUMN_NAME='requalify_reason');
SET @d2 := IF(@c2=0, 'ALTER TABLE lead_extensions ADD COLUMN requalify_reason VARCHAR(150) NULL', 'DO 0');
PREPARE s2 FROM @d2; EXECUTE s2; DEALLOCATE PREPARE s2;

SET @c3 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lead_extensions' AND COLUMN_NAME='requalify_at');
SET @d3 := IF(@c3=0, 'ALTER TABLE lead_extensions ADD COLUMN requalify_at TIMESTAMP NULL', 'DO 0');
PREPARE s3 FROM @d3; EXECUTE s3; DEALLOCATE PREPARE s3;
