-- Link users to their Clerk identity (Phase 1 of the Clerk migration).
--
-- Additive only. No existing value changes; organization_id and team_id are
-- left intact for Phase 2 (Clerk Organizations).
--
-- Every other table keys on users.id, and users.clerk_user_id maps that 1:1 to
-- the Clerk user, so every record reaches its Clerk user without rewriting a
-- foreign key. Clerk's external_id holds users.id for the reverse lookup.
--
-- Applied on boot by server/initDB.ts (linkUsersToClerk).
ALTER TABLE users ADD COLUMN IF NOT EXISTS clerk_user_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMP;
ALTER TABLE users ALTER COLUMN password DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_clerk_user_id ON users(clerk_user_id);
CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users(LOWER(email));
