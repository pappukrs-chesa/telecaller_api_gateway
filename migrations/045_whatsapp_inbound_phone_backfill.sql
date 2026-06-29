-- WhatsApp Replies — one-time backfill. The webhook now matches inbound to a lead by
-- the lead's own stored number (last-10 digits) when no outbound-message match exists,
-- so unprompted replies (e.g. opp 3099's "Please call me Monday at 3pm") thread into
-- the lead's Replies tab instead of falling to "unmatched". This repairs rows that were
-- captured BEFORE that fix: attach each previously-unmatched inbound to whichever lead
-- owns the sender's phone. Idempotent — only touches rows still unmatched, runs once.

UPDATE whatsapp_inbound i
SET i.opportunity_doc_entry = (
      SELECT le.opportunity_doc_entry FROM lead_extensions le
       WHERE le.phone LIKE CONCAT('%', RIGHT(REPLACE(i.from_phone, '+', ''), 10))
          OR le.whatsapp_number LIKE CONCAT('%', RIGHT(REPLACE(i.from_phone, '+', ''), 10))
       ORDER BY le.updated_at DESC
       LIMIT 1),
    i.matched = 1
WHERE i.opportunity_doc_entry IS NULL
  AND CHAR_LENGTH(REPLACE(i.from_phone, '+', '')) >= 10
  AND EXISTS (
      SELECT 1 FROM lead_extensions le
       WHERE le.phone LIKE CONCAT('%', RIGHT(REPLACE(i.from_phone, '+', ''), 10))
          OR le.whatsapp_number LIKE CONCAT('%', RIGHT(REPLACE(i.from_phone, '+', ''), 10)));

-- Keep the denormalized 24h-window column truthful for every lead that has inbound
-- (the phone-match backfill above set opportunity_doc_entry but not last_inbound_at, so
-- the reply window read as "closed" even within 24h). Set it to the latest inbound.
UPDATE lead_extensions le
SET le.last_inbound_at = (
      SELECT MAX(wi.received_at) FROM whatsapp_inbound wi
       WHERE wi.opportunity_doc_entry = le.opportunity_doc_entry)
WHERE EXISTS (
        SELECT 1 FROM whatsapp_inbound wi WHERE wi.opportunity_doc_entry = le.opportunity_doc_entry)
  AND (le.last_inbound_at IS NULL
       OR le.last_inbound_at < (
        SELECT MAX(wi.received_at) FROM whatsapp_inbound wi
         WHERE wi.opportunity_doc_entry = le.opportunity_doc_entry));
