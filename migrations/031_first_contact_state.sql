-- P2.2 — first_contact_state: one row per lead in the automated FIRST CONTACT
-- campaign (flowchart: "6 touches / 12 days · 4 call attempts"). The worker
-- (P2.4) advances current_touch_index by calendar; call touches materialise a
-- call_nudge, WhatsApp touches send a creative (DRY-RUN until go-live).
--   call_attempts_used — of FIRST_CONTACT_CALL_LIMIT (4); bumped when a
--                        first_contact call nudge is dispositioned no-contact.
--   status: active → reached (a contact was made; reach-cancel)
--                  → exhausted (touches done / 4 calls used, no contact → ARCHIVED)
--                  → cancelled (lead left first contact another way)
--   last_slot — drives morning/evening alternation across call touches.

CREATE TABLE IF NOT EXISTS first_contact_state (
  opportunity_doc_entry INT NOT NULL PRIMARY KEY,
  current_touch_index TINYINT NOT NULL DEFAULT 0,
  call_attempts_used TINYINT NOT NULL DEFAULT 0,
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  next_touch_at DATETIME NULL,
  status ENUM('active','reached','exhausted','cancelled') NOT NULL DEFAULT 'active',
  last_slot ENUM('morning','evening') NULL,
  ended_at DATETIME NULL,
  end_reason VARCHAR(120) NULL
);
