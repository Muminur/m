-- A cached translation belongs to the exact text it was made from. Drop a
-- segment's translations when its text changes, so that no outdated
-- translation is shown.
CREATE TRIGGER IF NOT EXISTS segments_translations_au
AFTER UPDATE OF text ON segments
WHEN old.text IS NOT new.text
BEGIN
  DELETE FROM translations WHERE segment_id = new.id;
END;
