-- Mandatory predicted-closing-date on every call attempt. The telecaller picks a
-- predicted close when logging a call; logAttempt stores the latest here and PATCHes
-- it to SAP SalesOpportunities.PredictedClosingDate directly. Guarded ADD COLUMN.

SET @c := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions' AND COLUMN_NAME = 'predicted_closing_date'
);
SET @d := IF(@c = 0,
  'ALTER TABLE lead_extensions ADD COLUMN predicted_closing_date DATE NULL',
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
