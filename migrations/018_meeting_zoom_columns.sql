-- Zoom integration: store the generated Zoom meeting on the meeting record.
ALTER TABLE meeting_records
  ADD COLUMN zoom_meeting_id BIGINT NULL,
  ADD COLUMN zoom_join_url VARCHAR(600) NULL,
  ADD COLUMN zoom_start_url VARCHAR(1200) NULL,
  ADD COLUMN zoom_passcode VARCHAR(50) NULL,
  ADD COLUMN duration_minutes INT NULL;
