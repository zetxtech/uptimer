ALTER TABLE incidents
  ADD COLUMN show_on_status_page INTEGER NOT NULL DEFAULT 1
  CHECK (show_on_status_page IN (0, 1));

UPDATE incidents
SET show_on_status_page = CASE WHEN outage_id IS NULL THEN 1 ELSE 0 END;
