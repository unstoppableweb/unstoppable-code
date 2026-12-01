-- This operational credential table is intentionally not published in
-- datastream_publication. No manual publication or external Datastream change is required.
ALTER TABLE "mcp_oauth_client_registrations" ADD COLUMN "redirect_origin" TEXT;

-- Existing redirect URIs were serialized by URL, so their scheme and authority
-- already form the canonical origin (including any non-default port).
UPDATE "mcp_oauth_client_registrations"
SET "redirect_origin" = substring("redirect_uri" from '^https?://[^/?#]+');

ALTER TABLE "mcp_oauth_client_registrations" ALTER COLUMN "redirect_origin" SET NOT NULL;

DROP INDEX "mcp_oauth_client_registrations_auth_server_issuer_key";
CREATE UNIQUE INDEX "mcp_oauth_client_registrations_issuer_redirect_origin_key"
ON "mcp_oauth_client_registrations"("auth_server_issuer", "redirect_origin");
