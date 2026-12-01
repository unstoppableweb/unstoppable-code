-- CAN-6176: a DESKTOP connection names the desktop key that serves it, and
-- only a DESKTOP connection does. Hand-written, and separate from the
-- migration that adds the enum value, which Postgres cannot use in the same
-- transaction.
ALTER TABLE "mcp_connections"
  ADD CONSTRAINT "mcp_connections_desktop_has_host_key"
  CHECK (("kind" = 'DESKTOP') = ("host_api_key_id" IS NOT NULL));
