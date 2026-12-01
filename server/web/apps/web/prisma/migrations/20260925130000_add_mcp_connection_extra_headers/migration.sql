-- REG-3012: encrypted extra upstream headers on account MCP connections.
-- mcp_connections is absent from init and every dated publication migration,
-- so these columns stay out of Datastream; no publication change is required.
ALTER TABLE "mcp_connections"
  ADD COLUMN "extra_headers_enc" TEXT,
  ADD COLUMN "extra_headers_key_version" TEXT;
