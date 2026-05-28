-- Phase 5: Add delivery tracking columns to whatsapp_messages.
-- The webhook handler updates these but migration 005 didn't include them.
-- Also extend message_type enum for quotation sends.

ALTER TABLE whatsapp_messages
  ADD COLUMN delivered_at TIMESTAMP NULL AFTER sent_at,
  ADD COLUMN read_at      TIMESTAMP NULL AFTER delivered_at;

ALTER TABLE whatsapp_messages
  MODIFY COLUMN message_type ENUM('recovery','drip','manual','quotation') NOT NULL;
