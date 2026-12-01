-- Pending OAuth state is operational authorization data, intentionally excluded
-- from datastream_publication. No manual publication or Datastream change is needed.
-- Nullable with no backfill: a flow started before this column existed lives at
-- most ten minutes, and its start never offered the sign-in page that reads it.
-- Deploy schema before application code; the new start writes this column.
ALTER TABLE "mcp_oauth_pending_flows"
ADD COLUMN "authorization_url" TEXT;
