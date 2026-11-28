-- v3.18: a phone's role (admin / master admin) carries over to an account only through a real sign-in on
-- that phone, and only once: the first account signed in there spends it. Name-matched links never grant.
-- raised = 1 when it lifted the account's role (shown as "Admin, from phone Eli"); 0 when the account
-- already had that role or higher (the phone's role is still spent).
CREATE TABLE IF NOT EXISTS role_grants (
  phone_id TEXT PRIMARY KEY,
  phone_name TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL, -- admin | owner
  raised INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);
-- Master admin can come from a phone only once, ever.
CREATE UNIQUE INDEX IF NOT EXISTS role_grants_one_owner ON role_grants (role) WHERE role = 'owner';

-- Grants made by sign-ins before this table existed (v3.16-3.17 logged them as "<phone>, role <role>").
INSERT OR IGNORE INTO role_grants (phone_id, phone_name, account_id, role, raised, at)
SELECT substr(l.target, 7), p.name, l.actor, CASE WHEN l.details LIKE '%, role owner' THEN 'owner' ELSE 'admin' END, 1, l.at
FROM access_log l JOIN phones p ON p.id = substr(l.target, 7)
WHERE l.action = 'phone-linked' AND (l.details LIKE '%, role admin' OR l.details LIKE '%, role owner');
