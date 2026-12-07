-- Phase 3 piece 2a: permit photos (plans/permit-photos.md, Part 2).
-- A student's name lives only here, seen only by admins. Photos are in the private R2 bucket
-- ksds-permits under random keys; these rows say whose they are.

-- One row per permit capture started by an instructor. No matching by name on upload, so an instructor
-- never learns whether a student is already on file. Dates are 'YYYY-MM-DD' text, filled in later.
CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY, -- random
  name TEXT NOT NULL,
  name_key TEXT NOT NULL, -- lower case, single spaces, for search
  course_start TEXT,
  course_completed TEXT, -- the 3-year clock (R17-5-315) starts here
  delete_on TEXT, -- completion + 3 years; never deleted while empty
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL -- account id
);
CREATE INDEX IF NOT EXISTS students_name ON students (name_key);

-- One row per uploaded side. A retake adds a row; the newest of each side is the one shown.
CREATE TABLE IF NOT EXISTS permits (
  id TEXT PRIMARY KEY, -- random
  student_id TEXT NOT NULL,
  side TEXT NOT NULL, -- front | back
  r2_key TEXT NOT NULL UNIQUE, -- random, no names
  bytes INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL, -- account id
  uploaded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS permits_student ON permits (student_id);
CREATE INDEX IF NOT EXISTS permits_uploader ON permits (uploaded_by, uploaded_at);
