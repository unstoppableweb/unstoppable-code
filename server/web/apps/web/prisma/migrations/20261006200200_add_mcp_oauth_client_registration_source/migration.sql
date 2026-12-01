-- Records where each MCP OAuth client registration's client came from, so a
-- shared dynamic registration that was retired (its redirect_origin cleared)
-- is never mistaken for a client the user supplied. The value is written with
-- the row and never changed.
--
-- This operational credential table is intentionally not published in
-- datastream_publication. No manual publication or external Datastream change
-- is required.

-- CreateEnum
CREATE TYPE "McpOAuthClientRegistrationSource" AS ENUM ('SUPPLIED', 'DYNAMIC', 'PLATFORM', 'METADATA_DOCUMENT');

-- AlterTable
ALTER TABLE "mcp_oauth_client_registrations" ADD COLUMN "source" "McpOAuthClientRegistrationSource";

-- Backfill, first match wins:
--   PLATFORM           platform_client_id is set. Only platform materialization
--                      sets it, and the row is deleted with its platform client
--                      (ON DELETE CASCADE), so it is never cleared.
--   METADATA_DOCUMENT  metadata carries "client_id_metadata_document": true,
--                      which every Client ID Metadata Document row has stored
--                      since that client was introduced, and no other row does.
--   DYNAMIC            redirect_origin is set: only a dynamic registration
--                      takes the shared (issuer, callback origin) slot.
--   DYNAMIC            redirect_origin is null but client_secret_expires_at is
--                      set: a retired shared registration. Retirement clears
--                      redirect_origin only once the row is stale, which
--                      requires an expiry (a rejected client gets 1970-01-01),
--                      and nothing clears the expiry afterwards. A supplied
--                      client, a metadata document client and a platform
--                      client are always stored without an expiry.
--   SUPPLIED           everything else: no origin, no expiry, no platform
--                      client and no metadata document marker, which only a
--                      client the user brought is written as. Defaulting here
--                      keeps the client form for users who brought their own.
UPDATE "mcp_oauth_client_registrations"
SET "source" = (
  CASE
    WHEN "platform_client_id" IS NOT NULL THEN 'PLATFORM'
    WHEN "metadata" -> 'client_id_metadata_document' = 'true'::jsonb THEN 'METADATA_DOCUMENT'
    WHEN "redirect_origin" IS NOT NULL THEN 'DYNAMIC'
    WHEN "client_secret_expires_at" IS NOT NULL THEN 'DYNAMIC'
    ELSE 'SUPPLIED'
  END
)::"McpOAuthClientRegistrationSource";

ALTER TABLE "mcp_oauth_client_registrations" ALTER COLUMN "source" SET NOT NULL;

-- Rolling-deploy safety: `prisma migrate deploy` runs before the new pods
-- roll out, so pre-REG-3048 pods (and an app rolled back past this release)
-- still insert registrations without `source`. A BEFORE INSERT trigger runs
-- before the NOT NULL check and fills it with the backfill's rule above, so
-- those inserts keep working. Current writers always set `source`, which the
-- trigger leaves alone.
--
-- Transitional: drop the trigger and its function in a follow-up migration
-- once no pre-REG-3048 writer can reach this database (see
-- docs/mcp-account-connections.md).
CREATE FUNCTION mcp_oauth_client_registration_legacy_source()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."source" IS NULL THEN
    NEW."source" := (
      CASE
        WHEN NEW."platform_client_id" IS NOT NULL THEN 'PLATFORM'
        WHEN NEW."metadata" -> 'client_id_metadata_document' = 'true'::jsonb THEN 'METADATA_DOCUMENT'
        WHEN NEW."redirect_origin" IS NOT NULL THEN 'DYNAMIC'
        WHEN NEW."client_secret_expires_at" IS NOT NULL THEN 'DYNAMIC'
        ELSE 'SUPPLIED'
      END
    )::"McpOAuthClientRegistrationSource";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "mcp_oauth_client_registrations_legacy_source"
BEFORE INSERT ON "mcp_oauth_client_registrations"
FOR EACH ROW
EXECUTE FUNCTION mcp_oauth_client_registration_legacy_source();
