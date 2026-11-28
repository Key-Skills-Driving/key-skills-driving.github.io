-- v3.17: an approved phone can be linked to an account before anyone signs in on it (phones.account_id,
-- added in 0002, while status stays 'approved'). An admin who unlinks a wrong guess sets this, so the
-- name match doesn't link it again.
ALTER TABLE phones ADD COLUMN no_auto_link INTEGER NOT NULL DEFAULT 0;
