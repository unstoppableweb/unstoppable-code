-- Commit this constraint before cleanup so its table lock is released.
-- Fence older web instances during a rolling deploy.
ALTER TABLE "mcp_connections"
  ADD CONSTRAINT "mcp_connections_slack_personal_only"
  CHECK ("owner_type" <> 'ORGANIZATION' OR "server_key" <> 'slack') NOT VALID;
