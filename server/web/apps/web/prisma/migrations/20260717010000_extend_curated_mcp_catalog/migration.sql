-- Extend curated MCP metadata for upstream imports and non-trivial setup.
--
-- required_config_fields describes values the user must provide, but never
-- stores those values. url_options preserves regional/data-residency endpoint
-- choices. source/source_id gives importers a stable upsert identity even when
-- an upstream display name or slug changes.

ALTER TABLE "curated_mcp_servers"
    ADD COLUMN "required_config_fields" JSONB,
    ADD COLUMN "url_options" JSONB,
    ADD COLUMN "setup_instructions" TEXT,
    ADD COLUMN "source" VARCHAR(64),
    ADD COLUMN "source_id" VARCHAR(160),
    ADD COLUMN "internal_notes" TEXT;

-- INTERNAL USE ONLY. Application code must select and return this column only
-- from authenticated admin services/routes; public catalog routes omit it.
COMMENT ON COLUMN "curated_mcp_servers"."internal_notes" IS
    'INTERNAL USE ONLY: expose only to authenticated admin users via admin routes.';

CREATE UNIQUE INDEX "curated_mcp_servers_brand_source_source_id_key"
    ON "curated_mcp_servers"("brand", "source", "source_id");
