-- Curated MCP recommendation (CAN-7856): an editorial `recommended` flag that
-- marks a server as the preferred MCP listing for its integration. It is
-- independent of platform OAuth bindings and claims nothing about sign-in.
-- Additive and defaulted, so pods on the old build keep working under a
-- rolling deploy and a rollback leaves a harmless column.
--
-- Customize marked a server recommended when an active platform OAuth client
-- was bound to it, so the backfill carries those servers over and the mark
-- does not disappear on deploy. It also marks the curated Slack listing, an
-- agreed pick that has no platform OAuth client. A key missing from an
-- environment's catalog matches nothing. From now on admins set the flag per
-- server through the catalog admin API.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `curated_mcp_servers` is published whole-table in `init`, so the new
-- non-secret column replicates automatically and needs no manual publication
-- migration.

-- AlterTable
ALTER TABLE "curated_mcp_servers" ADD COLUMN     "recommended" BOOLEAN NOT NULL DEFAULT false;

-- Backfill
UPDATE "curated_mcp_servers"
SET "recommended" = true
WHERE "key" = 'slack'
   OR "key" IN (
     SELECT unnest("server_keys") FROM "mcp_platform_oauth_clients" WHERE "active"
   );
