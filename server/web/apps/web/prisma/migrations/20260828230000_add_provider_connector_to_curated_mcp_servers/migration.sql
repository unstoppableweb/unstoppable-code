-- Which agent providers can supply this capability through their own account
-- connector, for capabilities Canopy cannot authenticate itself.
--
-- `curated_mcp_servers` is published to `datastream_publication` as a whole
-- table (see init_add_datastream_publication_and_replication_support), not as
-- an explicit column list, so an added column is republished automatically and
-- needs no accompanying publication migration.
--
-- Infrastructure Datastream configuration: assessed, no change required. The
-- external stream selects `curated_mcp_servers` whole-table to match the
-- publication, so a nullable JSONB column is picked up without a stream edit.
-- Recording the decision rather than omitting it, per
-- docs/web-datastream-publication-changes.md, whose decision table marks the
-- infra column "Assess" — an explicit decision, not a skip.
ALTER TABLE "curated_mcp_servers"
  ADD COLUMN "provider_connector" JSONB;
