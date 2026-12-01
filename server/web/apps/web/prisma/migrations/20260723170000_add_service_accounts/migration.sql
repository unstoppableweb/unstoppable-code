-- Service accounts: API-only automation principals flagged on `users`.
-- A flagged user can never sign in or hold a browser/bearer session (Better
-- Auth `session.create`/`account.create` hooks plus the `getFreshSessionUser`
-- funnel reject them); access is exclusively via `csk_` API keys, which
-- already reject non-ACTIVE users, so the existing `status` column doubles as
-- the deactivate/reactivate switch. No index on the new column: the flagged
-- set is tiny and only the admin list view filters by it.
ALTER TABLE "users" ADD COLUMN "is_service_account" BOOLEAN NOT NULL DEFAULT false;

-- Provenance for API keys minted by a human admin on behalf of a service
-- account (mirrors the GUEST addition in 20260706120000_add_guest_mode).
-- Safe inside the migration transaction: the new value is not used in this
-- migration.
ALTER TYPE "UserApiKeySource" ADD VALUE 'SERVICE_ACCOUNT';
