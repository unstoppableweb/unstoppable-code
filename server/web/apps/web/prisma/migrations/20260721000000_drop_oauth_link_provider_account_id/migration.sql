-- ---------------------------------------------------------------------------
-- Drop OAuthLink.providerAccountId (CAN-1539 / Epic 1 · G2).
--
-- The `provider_account_id` (UD user id) column was written on every UD link but
-- never read for any resolution or billing decision — the External Billing API
-- keys owners on verified email only, and the UD subject continues to live in
-- Better Auth's own `Account` table. Physically drop the dead column.
-- ---------------------------------------------------------------------------
ALTER TABLE "oauth_links" DROP COLUMN "provider_account_id";
