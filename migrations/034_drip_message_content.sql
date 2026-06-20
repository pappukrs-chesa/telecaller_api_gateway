-- P3.1 — per-touch drip content + channel (Decision #4). One row per (track,
-- touch_index): channel = 'call' (worker materialises a drip_anchor call_nudge) or
-- 'whatsapp' (worker sends template_name). Seeded from DRIP_CONTENT via
-- `npm run seed:drip` (idempotent); the worker falls back to that constant if a
-- row is missing, so the table is an editable override, not a hard dependency.

CREATE TABLE IF NOT EXISTS drip_message_content (
  id INT AUTO_INCREMENT PRIMARY KEY,
  track ENUM('1_month','3_month','6_plus_month') NOT NULL,
  touch_index TINYINT NOT NULL,
  channel ENUM('call','whatsapp') NOT NULL DEFAULT 'whatsapp',
  template_name VARCHAR(100) NULL,
  call_slot ENUM('morning','evening') NULL,
  content_label VARCHAR(150) NULL,
  body_vars JSON NULL,
  UNIQUE KEY uq_track_touch (track, touch_index)
);
