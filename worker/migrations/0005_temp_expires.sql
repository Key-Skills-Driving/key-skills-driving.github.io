-- v3.19: a temporary password (new account or reset) works for one sign-in, within 72 hours.
-- temp_expires is the time (ms) it stops working; the first sign-in with it sets it to 0 (used).
-- NULL or 0 while must_change = 1 means it's spent: an admin resets the password for a new one.
ALTER TABLE accounts ADD COLUMN temp_expires INTEGER;

-- Temporary passwords already handed out get the full 72 hours from now.
UPDATE accounts SET temp_expires = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 72 * 3600 * 1000 WHERE must_change = 1;

-- /admin/claim works only while no master admin has ever existed. Record that one did, for this DB.
INSERT OR IGNORE INTO settings (name, value)
SELECT 'owner_claimed', 'before-0005'
WHERE EXISTS (SELECT 1 FROM phones WHERE owner = 1 OR admin = 1)
   OR EXISTS (SELECT 1 FROM accounts WHERE role IN ('owner', 'admin'))
   OR EXISTS (SELECT 1 FROM role_grants WHERE role = 'owner');
