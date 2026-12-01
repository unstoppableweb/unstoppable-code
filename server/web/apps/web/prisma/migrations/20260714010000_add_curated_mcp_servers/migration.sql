-- ---------------------------------------------------------------------------
-- Curated MCP server catalog.
--
-- Brand-scoped config-as-data served to authenticated desktop clients. The
-- catalog is HTTP-only today, but the transport enum keeps the stored shape
-- forward-compatible. OAuth metadata is a non-secret JSON subset; the admin
-- API rejects client secrets before persistence.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "CuratedMcpTransport" AS ENUM ('HTTP');

-- CreateTable
CREATE TABLE "curated_mcp_servers" (
    "id" SERIAL NOT NULL,
    "brand" VARCHAR(64) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(96) NOT NULL,
    "short_description" VARCHAR(256) NOT NULL,
    "long_description" TEXT,
    "logo_url" VARCHAR(512),
    "url" VARCHAR(512) NOT NULL,
    "transport" "CuratedMcpTransport" NOT NULL DEFAULT 'HTTP',
    "oauth_hints" JSONB,
    "author_name" VARCHAR(96),
    "author_url" VARCHAR(512),
    "docs_url" VARCHAR(512),
    "support_url" VARCHAR(512),
    "privacy_policy_url" VARCHAR(512),
    "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "popular" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_mcp_servers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "curated_mcp_servers_brand_key_key" ON "curated_mcp_servers"("brand", "key");
