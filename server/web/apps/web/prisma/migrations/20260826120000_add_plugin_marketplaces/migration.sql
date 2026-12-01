CREATE TYPE "PluginMarketplaceOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION', 'SYSTEM');
CREATE TYPE "PluginMarketplaceSyncStatus" AS ENUM ('PENDING', 'SYNCED', 'ERROR');

CREATE TABLE "plugin_marketplaces" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "system_key" VARCHAR(64),
    "display_name" VARCHAR(96) NOT NULL,
    "source_spec" JSONB NOT NULL,
    "pinned_revision" VARCHAR(64),
    "sync_status" "PluginMarketplaceSyncStatus" NOT NULL DEFAULT 'PENDING',
    "last_sync_at" TIMESTAMP(3),
    "last_sync_error" TEXT,
    "created_by_user_id" INTEGER,
    "owner_type" "PluginMarketplaceOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "plugin_marketplaces_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "plugin_marketplaces_owner_check" CHECK (
      ("owner_type" = 'USER' AND "owner_user_id" IS NOT NULL AND "owner_organization_team_id" IS NULL AND "owner_organization_id" IS NULL) OR
      ("owner_type" = 'TEAM' AND "owner_user_id" IS NULL AND "owner_organization_team_id" IS NOT NULL AND "owner_organization_id" IS NULL) OR
      ("owner_type" = 'ORGANIZATION' AND "owner_user_id" IS NULL AND "owner_organization_team_id" IS NULL AND "owner_organization_id" IS NOT NULL) OR
      ("owner_type" = 'SYSTEM' AND "owner_user_id" IS NULL AND "owner_organization_team_id" IS NULL AND "owner_organization_id" IS NULL)
    ),
    CONSTRAINT "plugin_marketplaces_creator_check" CHECK (
      ("owner_type" = 'SYSTEM' AND "created_by_user_id" IS NULL) OR
      ("owner_type" <> 'SYSTEM' AND "created_by_user_id" IS NOT NULL)
    )
);

CREATE TABLE "marketplace_plugins" (
    "id" SERIAL NOT NULL,
    "marketplace_id" INTEGER NOT NULL,
    "plugin_key" VARCHAR(128) NOT NULL,
    "name" VARCHAR(128) NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "version" VARCHAR(64),
    "author" JSONB,
    "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "content_hash" VARCHAR(64),
    "capability_materializer_version" INTEGER,
    "member_inventory" JSONB,
    "claude_tree_manifest" JSONB,
    "codex_projection_manifest" JSONB,
    "skill_audit" JSONB,
    "has_skills" BOOLEAN NOT NULL DEFAULT false,
    "has_commands" BOOLEAN NOT NULL DEFAULT false,
    "has_agents" BOOLEAN NOT NULL DEFAULT false,
    "mcp_only" BOOLEAN NOT NULL DEFAULT false,
    "hooks_stripped" BOOLEAN NOT NULL DEFAULT false,
    "sync_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "marketplace_plugins_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "marketplace_plugins_artifact_check" CHECK (
      "sync_error" IS NOT NULL OR
      ("content_hash" IS NOT NULL AND "capability_materializer_version" IS NOT NULL AND "member_inventory" IS NOT NULL AND "claude_tree_manifest" IS NOT NULL AND "codex_projection_manifest" IS NOT NULL)
    )
);

CREATE TABLE "plugin_marketplace_brands" (
    "id" SERIAL NOT NULL,
    "marketplace_id" INTEGER NOT NULL,
    "brand_id" INTEGER NOT NULL,
    "active" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "plugin_marketplace_brands_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "plugin_marketplaces_external_id_key" ON "plugin_marketplaces"("external_id");
CREATE UNIQUE INDEX "plugin_marketplaces_system_key_key" ON "plugin_marketplaces"("system_key");
CREATE INDEX "plugin_marketplaces_owner_type_owner_user_id_updated_at_idx" ON "plugin_marketplaces"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "plugin_marketplaces_created_by_user_id_updated_at_idx" ON "plugin_marketplaces"("created_by_user_id", "updated_at");
CREATE INDEX "plugin_marketplaces_owner_type_owner_organization_team_id_updated_at_idx" ON "plugin_marketplaces"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "plugin_marketplaces_owner_type_owner_organization_id_updated_at_idx" ON "plugin_marketplaces"("owner_type", "owner_organization_id", "updated_at");
CREATE INDEX "plugin_marketplaces_sync_status_updated_at_idx" ON "plugin_marketplaces"("sync_status", "updated_at");
CREATE UNIQUE INDEX "marketplace_plugins_marketplace_id_plugin_key_key" ON "marketplace_plugins"("marketplace_id", "plugin_key");
CREATE INDEX "marketplace_plugins_content_hash_idx" ON "marketplace_plugins"("content_hash");
CREATE UNIQUE INDEX "plugin_marketplace_brands_marketplace_id_brand_id_key" ON "plugin_marketplace_brands"("marketplace_id", "brand_id");
CREATE INDEX "plugin_marketplace_brands_brand_id_idx" ON "plugin_marketplace_brands"("brand_id");

ALTER TABLE "plugin_marketplaces" ADD CONSTRAINT "plugin_marketplaces_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plugin_marketplaces" ADD CONSTRAINT "plugin_marketplaces_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plugin_marketplaces" ADD CONSTRAINT "plugin_marketplaces_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plugin_marketplaces" ADD CONSTRAINT "plugin_marketplaces_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "marketplace_plugins" ADD CONSTRAINT "marketplace_plugins_marketplace_id_fkey" FOREIGN KEY ("marketplace_id") REFERENCES "plugin_marketplaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plugin_marketplace_brands" ADD CONSTRAINT "plugin_marketplace_brands_marketplace_id_fkey" FOREIGN KEY ("marketplace_id") REFERENCES "plugin_marketplaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plugin_marketplace_brands" ADD CONSTRAINT "plugin_marketplace_brands_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;
