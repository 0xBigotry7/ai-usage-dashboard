-- Additive migration for post-login display handle choice and custom-handle persistence.
-- Existing OAuth accounts remain anonymous-by-default (handle_custom = 0) until the owner
-- explicitly selects their account name or a moderated custom display name.
ALTER TABLE sync_accounts ADD COLUMN provider_handle TEXT;
ALTER TABLE sync_accounts ADD COLUMN handle_custom INTEGER NOT NULL DEFAULT 0 CHECK(handle_custom IN (0, 1));
UPDATE sync_accounts
SET handle_custom = 1
WHERE provider IN ('recovery', 'email')
  AND NOT (handle LIKE 'Ringer-%' AND length(handle) = 19);
