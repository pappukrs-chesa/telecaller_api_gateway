-- Predicted-closing-date PROVENANCE. The predicted close is no longer a value the rep
-- must hand-type on every call: it is auto-derived from the drip track (auto_track),
-- confirmed by the customer (drip_confirmed = rep logs an engaged call after a reply), or
-- explicitly overridden by the rep (manual). Precedence drip_confirmed > manual > auto_track
-- means the drip engine's per-touch re-projection can keep the auto value fresh without ever
-- clobbering a customer-confirmed or manually-set date. Two guarded ADD COLUMNs + a backfill.

-- predicted_close_source
SET @c := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions'
    AND COLUMN_NAME = 'predicted_close_source');
SET @d := IF(@c = 0,
  "ALTER TABLE lead_extensions ADD COLUMN predicted_close_source ENUM('auto_track','manual','drip_confirmed') NULL AFTER predicted_closing_date",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;

-- predicted_close_confirmed_at (stamped when a customer confirmation locks the date)
SET @c := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lead_extensions'
    AND COLUMN_NAME = 'predicted_close_confirmed_at');
SET @d := IF(@c = 0,
  "ALTER TABLE lead_extensions ADD COLUMN predicted_close_confirmed_at DATETIME NULL AFTER predicted_close_source",
  'DO 0');
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;

-- Backfill provenance for leads that already have a predicted close: a lead currently in
-- an ACTIVE drip is tagged auto_track (so the engine keeps it fresh); everything else is
-- treated as manual (rep-entered under the old flow) so it is not clobbered by the engine.
UPDATE lead_extensions le
LEFT JOIN drip_sequence_state d
  ON d.opportunity_doc_entry = le.opportunity_doc_entry AND d.status = 'active'
SET le.predicted_close_source = IF(d.opportunity_doc_entry IS NOT NULL, 'auto_track', 'manual')
WHERE le.predicted_closing_date IS NOT NULL AND le.predicted_close_source IS NULL;
