-- Smart Call Log — allow correcting a mis-logged FIRST attempt.
-- Only Attempt #1 is editable (outcome + notes), and the edit is chain-validated
-- so it can't contradict later attempts. These columns make the correction
-- auditable: who touched it and when. A non-null edited_at => the row was
-- corrected after the fact (the UI shows an "edited" marker).
ALTER TABLE lead_attempts
  ADD COLUMN edited_at TIMESTAMP NULL AFTER attempted_at,
  ADD COLUMN edited_by VARCHAR(50) NULL AFTER edited_at;
