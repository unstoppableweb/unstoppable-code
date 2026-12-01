-- Curated plugin catalog (v0): curated skills (multi-file, with reference
-- files shared across skills), curated plugins (a thin wrapper bundling
-- curated skills and the existing curated MCP servers), and the join/brand
-- tables that link them together (CAN "improve MCP/skills mgmt page").
--
-- curated_skill_files.content and .reference_file_id are mutually exclusive
-- per row (inline content vs. a shared curated_reference_files row). Prisma
-- schema language cannot express that, so a CHECK constraint is hand-appended
-- at the end of this migration.
--
-- Datastream: curated_skills, curated_plugins, curated_plugin_skills,
-- curated_plugin_mcp_servers, and curated_plugin_brands are new whole-table
-- publications. curated_skill_files and curated_reference_files publish an
-- explicit column list that excludes "content". The paired manual migrations
-- below must run after this migration:
-- manual-migrations/20260805_add_curated_skills_to_datastream_publication
-- manual-migrations/20260805_add_curated_plugins_to_datastream_publication
-- manual-migrations/20260805_add_curated_plugin_skills_to_datastream_publication
-- manual-migrations/20260805_add_curated_plugin_mcp_servers_to_datastream_publication
-- manual-migrations/20260805_add_curated_plugin_brands_to_datastream_publication
-- manual-migrations/20260805_add_curated_skill_files_to_datastream_publication
-- manual-migrations/20260805_add_curated_reference_files_to_datastream_publication

CREATE TABLE "curated_skills" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(96) NOT NULL,
    "short_description" VARCHAR(256) NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "source" VARCHAR(64),
    "source_id" VARCHAR(160),
    "internal_notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_skills_pkey" PRIMARY KEY ("id")
);

-- INTERNAL USE ONLY. Application code must select and return this column only
-- from authenticated admin services/routes; public catalog routes omit it.
COMMENT ON COLUMN "curated_skills"."internal_notes" IS
    'INTERNAL USE ONLY: expose only to authenticated admin users via admin routes.';

CREATE UNIQUE INDEX "curated_skills_key_key"
    ON "curated_skills"("key");
CREATE UNIQUE INDEX "curated_skills_source_source_id_key"
    ON "curated_skills"("source", "source_id");

CREATE TABLE "curated_reference_files" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "description" VARCHAR(256),
    "content" TEXT NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "size" INTEGER NOT NULL,
    "internal_notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_reference_files_pkey" PRIMARY KEY ("id")
);

-- INTERNAL USE ONLY. Application code must select and return this column only
-- from authenticated admin services/routes; public catalog routes omit it.
COMMENT ON COLUMN "curated_reference_files"."internal_notes" IS
    'INTERNAL USE ONLY: expose only to authenticated admin users via admin routes.';

CREATE UNIQUE INDEX "curated_reference_files_key_key"
    ON "curated_reference_files"("key");

CREATE TABLE "curated_skill_files" (
    "id" SERIAL NOT NULL,
    "curated_skill_id" INTEGER NOT NULL,
    "reference_file_id" INTEGER,
    "path" VARCHAR(256) NOT NULL,
    "content" TEXT,
    "content_hash" VARCHAR(64),
    "size" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_skill_files_pkey"
        PRIMARY KEY ("id"),
    CONSTRAINT "curated_skill_files_curated_skill_id_fkey"
        FOREIGN KEY ("curated_skill_id")
        REFERENCES "curated_skills"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "curated_skill_files_reference_file_id_fkey"
        FOREIGN KEY ("reference_file_id")
        REFERENCES "curated_reference_files"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_skill_files_curated_skill_id_path_key"
    ON "curated_skill_files"("curated_skill_id", "path");
CREATE INDEX "curated_skill_files_reference_file_id_idx"
    ON "curated_skill_files"("reference_file_id");

CREATE TABLE "curated_plugins" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(96) NOT NULL,
    "short_description" VARCHAR(256) NOT NULL,
    "long_description" TEXT,
    "logo_url" VARCHAR(512),
    "version" VARCHAR(32),
    "author_name" VARCHAR(96),
    "author_url" VARCHAR(512),
    "docs_url" VARCHAR(512),
    "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "popular" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "content_hash" VARCHAR(64) NOT NULL,
    "source" VARCHAR(64),
    "source_id" VARCHAR(160),
    "internal_notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_plugins_pkey" PRIMARY KEY ("id")
);

-- INTERNAL USE ONLY. Application code must select and return this column only
-- from authenticated admin services/routes; public catalog routes omit it.
COMMENT ON COLUMN "curated_plugins"."internal_notes" IS
    'INTERNAL USE ONLY: expose only to authenticated admin users via admin routes.';

CREATE UNIQUE INDEX "curated_plugins_key_key"
    ON "curated_plugins"("key");
CREATE UNIQUE INDEX "curated_plugins_source_source_id_key"
    ON "curated_plugins"("source", "source_id");

CREATE TABLE "curated_plugin_skills" (
    "id" SERIAL NOT NULL,
    "curated_plugin_id" INTEGER NOT NULL,
    "curated_skill_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_plugin_skills_pkey"
        PRIMARY KEY ("id"),
    CONSTRAINT "curated_plugin_skills_curated_plugin_id_fkey"
        FOREIGN KEY ("curated_plugin_id")
        REFERENCES "curated_plugins"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "curated_plugin_skills_curated_skill_id_fkey"
        FOREIGN KEY ("curated_skill_id")
        REFERENCES "curated_skills"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_plugin_skills_curated_plugin_id_curated_skill_id_key"
    ON "curated_plugin_skills"("curated_plugin_id", "curated_skill_id");
CREATE INDEX "curated_plugin_skills_curated_skill_id_idx"
    ON "curated_plugin_skills"("curated_skill_id");

CREATE TABLE "curated_plugin_mcp_servers" (
    "id" SERIAL NOT NULL,
    "curated_plugin_id" INTEGER NOT NULL,
    "curated_mcp_server_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_plugin_mcp_servers_pkey"
        PRIMARY KEY ("id"),
    CONSTRAINT "curated_plugin_mcp_servers_curated_plugin_id_fkey"
        FOREIGN KEY ("curated_plugin_id")
        REFERENCES "curated_plugins"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "curated_plugin_mcp_servers_curated_mcp_server_id_fkey"
        FOREIGN KEY ("curated_mcp_server_id")
        REFERENCES "curated_mcp_servers"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

-- NOTE: this unique index name is Postgres's 63-byte-truncated form of
-- curated_plugin_mcp_servers_curated_plugin_id_curated_mcp_server_id_key,
-- exactly as `prisma migrate diff` derives it for this schema.
CREATE UNIQUE INDEX "curated_plugin_mcp_servers_curated_plugin_id_curated_mcp_se_key"
    ON "curated_plugin_mcp_servers"("curated_plugin_id", "curated_mcp_server_id");
CREATE INDEX "curated_plugin_mcp_servers_curated_mcp_server_id_idx"
    ON "curated_plugin_mcp_servers"("curated_mcp_server_id");

CREATE TABLE "curated_plugin_brands" (
    "id" SERIAL NOT NULL,
    "curated_plugin_id" INTEGER NOT NULL,
    "brand_id" INTEGER NOT NULL,
    "active" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_plugin_brands_pkey"
        PRIMARY KEY ("id"),
    CONSTRAINT "curated_plugin_brands_curated_plugin_id_fkey"
        FOREIGN KEY ("curated_plugin_id")
        REFERENCES "curated_plugins"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "curated_plugin_brands_brand_id_fkey"
        FOREIGN KEY ("brand_id")
        REFERENCES "brands"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_plugin_brands_curated_plugin_id_brand_id_key"
    ON "curated_plugin_brands"("curated_plugin_id", "brand_id");
CREATE INDEX "curated_plugin_brands_brand_id_idx"
    ON "curated_plugin_brands"("brand_id");

-- Exactly one of (content, reference_file_id) must be set per row: inline
-- rows store content directly, shared rows point at a curated_reference_files
-- row. Prisma schema language cannot express CHECK constraints, so this is
-- hand-appended.
ALTER TABLE "curated_skill_files" ADD CONSTRAINT "curated_skill_files_content_xor_reference"
  CHECK (num_nonnulls("content", "reference_file_id") = 1);
