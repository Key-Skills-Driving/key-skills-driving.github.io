-- Daily missing-permit-photo pings (branch permit-pings).
-- The office's lesson schedule, imported from a TDS export by an admin (worker/src/schedule.js). Student
-- names are here, so only admin accounts ever read this table, and the daily clean-up drops lessons
-- more than 14 days old: it is a working copy of the schedule, not a record.
CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY, -- random
  day TEXT NOT NULL, -- 'YYYY-MM-DD', Arizona time
  start TEXT NOT NULL, -- 'HH:MM', 24-hour, Arizona time
  instructor TEXT NOT NULL, -- as written in the export
  account_id TEXT, -- the matched instructor account; NULL when no account matched
  student TEXT NOT NULL,
  student_ref TEXT, -- the export's own student id, if it has one
  source TEXT NOT NULL, -- adapter name, e.g. 'mock'
  imported_at INTEGER NOT NULL,
  imported_by TEXT NOT NULL -- account id
);
CREATE INDEX IF NOT EXISTS lessons_day ON lessons (day, start);

-- What each morning's check found: one row per lesson with a side missing. Written whether or not a
-- ping could be sent, so the office can see what was missing and who was told. One row per lesson, so a
-- second run the same day never pings twice.
CREATE TABLE IF NOT EXISTS permit_alerts (
  lesson_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  account_id TEXT, -- who it was for (NULL: instructor not matched to an account)
  missing TEXT NOT NULL, -- 'front' | 'back' | 'both'
  pinged INTEGER NOT NULL DEFAULT 0, -- phones the ping reached
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS permit_alerts_day ON permit_alerts (day);
