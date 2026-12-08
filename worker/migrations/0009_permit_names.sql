-- Permit names (v3.26.0): the name on the permit vs the name on file.

-- "Fix spelling on file?": an instructor matched a scanned permit to one of their lessons whose name was
-- spelled differently, and put the permit's spelling on file. The old spelling and who/when stay here.
ALTER TABLE students ADD COLUMN name_was TEXT; -- the spelling before the fix
ALTER TABLE students ADD COLUMN name_fixed_by TEXT; -- account id
ALTER TABLE students ADD COLUMN name_fixed_at INTEGER;

-- Each fix, so the next schedule import (which still has the old spelling until the office fixes it in TDS)
-- gets the permit's spelling too, and older permit records under the old spelling still count.
CREATE TABLE IF NOT EXISTS name_fixes (
  from_key TEXT PRIMARY KEY, -- matchKey of the old spelling
  from_name TEXT NOT NULL,
  to_name TEXT NOT NULL,
  to_key TEXT NOT NULL,
  student_id TEXT, -- the permit record it was fixed from
  fixed_by TEXT NOT NULL, -- account id
  fixed_at INTEGER NOT NULL
);

-- A scanned permit whose name fits none of the instructor's lessons (not even closely), sent on as it is
-- after the instructor confirmed it. Only the name, never anything else from the card.
CREATE TABLE IF NOT EXISTS unmatched_permits (
  id TEXT PRIMARY KEY, -- random
  name TEXT NOT NULL, -- as on the permit
  account_id TEXT NOT NULL, -- the instructor
  student_id TEXT, -- the permit record made for it
  lesson_id TEXT, -- their lesson nearest the time it was sent, today (NULL: none today)
  lesson_day TEXT,
  lesson_start TEXT,
  lesson_student TEXT, -- that lesson's name on the schedule
  at INTEGER NOT NULL,
  resolved_by TEXT, -- account id; an admin or the office handled it
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS unmatched_permits_at ON unmatched_permits (resolved_at, at);
