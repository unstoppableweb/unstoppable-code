-- CAN-6226: several accounts per connector. A person names each account of a
-- server and picks one as their default. Both columns are additive; readers
-- fall back to the `default` config, else the oldest row, when no row is
-- flagged, so no backfill is needed.
ALTER TABLE "mcp_connections" ADD COLUMN "label" VARCHAR(80);
ALTER TABLE "mcp_connections" ADD COLUMN "is_default" BOOLEAN NOT NULL DEFAULT false;
