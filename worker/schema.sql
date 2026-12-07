-- The whole database as it stands, for reading. Changes go in migrations/ (applied with
-- `npx wrangler d1 migrations apply ksds-lessons --local` or `--remote`); keep this file in step.

-- Phones that have asked to use the school's AI. token_hash is a SHA-256 of a secret only the phone has.
CREATE TABLE IF NOT EXISTS phones (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | removed
  admin INTEGER NOT NULL DEFAULT 0,
  owner INTEGER NOT NULL DEFAULT 0, -- the one master admin: can't be removed, and only they can pass it on
  created_at INTEGER NOT NULL,
  approved_at INTEGER,
  last_seen INTEGER,
  day TEXT,
  day_count INTEGER NOT NULL DEFAULT 0,
  push TEXT, -- an admin's notification subscription (JSON), if they turned notifications on
  account_id TEXT, -- whose phone: set at sign-in on it (status becomes 'moved'), from its card, or by name match (a name match is a badge only, never a role)
  no_auto_link INTEGER NOT NULL DEFAULT 0 -- 1 after an admin unlinked it: don't match it by name again
);

-- The school's Gemini key, set by an admin from the app. Never sent back out.
CREATE TABLE IF NOT EXISTS settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Practice routes the school uses for road-test days, added by admins from the Routes tab. The id is
-- random and is also the student link (#/t/<id>), so anyone with the link can see that one route.
CREATE TABLE IF NOT EXISTS test_routes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL, -- JSON: start, stops, line (encoded polyline), seconds, meters, minutes, level
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

-- One row per person. role: instructor | admin | owner (the one master admin).
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE, -- lower case
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'instructor',
  status TEXT NOT NULL DEFAULT 'active', -- active | disabled
  password_hash TEXT NOT NULL, -- pbkdf2-sha256$<iterations>$<salt>$<hash>
  must_change INTEGER NOT NULL DEFAULT 1, -- 1 after create or reset: they pick their own at sign-in
  temp_expires INTEGER, -- when the temporary password stops working (72 h); 0 once it was used to sign in
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  last_sign_in INTEGER,
  last_seen INTEGER,
  day TEXT,
  day_count INTEGER NOT NULL DEFAULT 0
);

-- One row per signed-in phone. Only a hash of the token is kept; the phone has the token.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  pin_hash TEXT, -- NULL until the phone sets its PIN
  pin_fails INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL DEFAULT '', -- "iPhone, Safari"
  created_at INTEGER NOT NULL, -- the 90-day limit counts from here
  last_used INTEGER NOT NULL, -- 30 days unused ends it; 12 hours unused asks for the PIN
  push TEXT
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id);

-- A phone's admin / master admin role, given once to the first account that really signed in on it
-- (never by a name-matched link). raised = 0 when the account already had that role or higher.
CREATE TABLE IF NOT EXISTS role_grants (
  phone_id TEXT PRIMARY KEY,
  phone_name TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL, -- admin | owner
  raised INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS role_grants_one_owner ON role_grants (role) WHERE role = 'owner';

-- Every sign-in, PIN and password try, for the limits. Trimmed after 2 days by the daily cron.
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  kind TEXT NOT NULL -- sign-in | pin | password
);
CREATE INDEX IF NOT EXISTS login_attempts_user ON login_attempts (username, at);
CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts (ip, at);

-- A username that's locked until a time. A password reset sets until = now, which also clears the count.
CREATE TABLE IF NOT EXISTS lockouts (
  username TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);

-- Who did what. Append-only: no route edits or deletes rows.
CREATE TABLE IF NOT EXISTS access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL, -- account id, "phone:<id>", or the username tried
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS access_log_at ON access_log (at);

-- Permit photos (migration 0006): names seen by admins only; photos in private R2 ksds-permits.
CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  course_start TEXT,
  course_completed TEXT,
  delete_on TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS students_name ON students (name_key);
CREATE TABLE IF NOT EXISTS permits (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  side TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS permits_student ON permits (student_id);
CREATE INDEX IF NOT EXISTS permits_uploader ON permits (uploaded_by, uploaded_at);

-- Lesson schedule and morning permit checks (migration 0007): admin-only, lessons kept 14 days.
CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  start TEXT NOT NULL,
  instructor TEXT NOT NULL,
  account_id TEXT,
  student TEXT NOT NULL,
  student_ref TEXT,
  source TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  imported_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lessons_day ON lessons (day, start);
CREATE TABLE IF NOT EXISTS permit_alerts (
  lesson_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  account_id TEXT,
  missing TEXT NOT NULL,
  pinged INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS permit_alerts_day ON permit_alerts (day);
