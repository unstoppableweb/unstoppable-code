-- Registration credentials and lifecycle state are intentionally excluded from
-- datastream_publication. No publication migration or Datastream change is needed.
ALTER TABLE "mcp_oauth_client_registrations"
ADD COLUMN "client_secret_expires_at" TIMESTAMPTZ(6),
ALTER COLUMN "redirect_origin" DROP NOT NULL;
