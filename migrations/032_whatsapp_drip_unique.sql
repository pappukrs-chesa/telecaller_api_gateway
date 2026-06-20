-- P3.0 — drip send idempotency. drip_track/drip_index were defined (migration 005)
-- but never populated; the worker now CLAIMS a touch by inserting this row before
-- sending, so a repeated tick can't double-send. A UNIQUE on (lead, track, index)
-- enforces at-most-one log per touch. Existing rows have NULL drip_track/drip_index
-- (UNIQUE ignores NULL tuples), so this is safe to add to live data.
--
-- Guarded so it is safe to re-run.

SET @idx := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_messages' AND INDEX_NAME = 'uq_drip_touch'
);
SET @ddl := IF(@idx = 0,
  'ALTER TABLE whatsapp_messages ADD UNIQUE KEY uq_drip_touch (opportunity_doc_entry, drip_track, drip_index)',
  'DO 0'
);
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
