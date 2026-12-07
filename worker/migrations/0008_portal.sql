-- Office portal (plans/office-portal.md): hand confirmations, each with who and when.
-- accounts.role gains 'office' (portal only); role is plain TEXT, so no schema change is needed for it.

-- A permit photo checked against the paper permit by an admin or office account.
ALTER TABLE permits ADD COLUMN verified_by TEXT; -- account id
ALTER TABLE permits ADD COLUMN verified_at INTEGER;

-- A missing-photo flag handled by hand (e.g. "paper copy in the office").
ALTER TABLE permit_alerts ADD COLUMN resolved_by TEXT; -- account id
ALTER TABLE permit_alerts ADD COLUMN resolved_at INTEGER;
ALTER TABLE permit_alerts ADD COLUMN resolved_note TEXT;

-- Who recorded the course completion date (which sets delete_on), and when.
ALTER TABLE students ADD COLUMN completed_by TEXT; -- account id
ALTER TABLE students ADD COLUMN completed_at INTEGER;
