ALTER TABLE "mcp_connections"
  ADD COLUMN "refresh_lease_id" UUID,
  ADD COLUMN "refresh_lease_until" TIMESTAMPTZ(6);
