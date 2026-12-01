-- CreateEnum
CREATE TYPE "OAuthClientKind" AS ENUM ('PRE_REGISTERED', 'CIMD');

-- CreateEnum
CREATE TYPE "McpServer" AS ENUM ('ACCOUNT', 'TASKS');

-- CreateEnum
CREATE TYPE "AgentConnectionStatus" AS ENUM ('ACTIVE', 'PAUSED', 'REVOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "AgentConnectionTokenKind" AS ENUM ('ACCESS', 'REFRESH');

-- CreateEnum
CREATE TYPE "OAuthAuthorizationCodeStatus" AS ENUM ('ACTIVE', 'CONSUMED', 'REVOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "AgentConnectionEventType" AS ENUM ('CONNECTION_CREATED', 'POLICY_CHANGED', 'STATUS_CHANGED', 'TOKEN_ISSUED', 'TOKEN_ROTATED', 'TOKEN_REUSE_DETECTED', 'TOKEN_FAMILY_REVOKED', 'MCP_CALL_COMPLETED', 'PENDING_ACTION_CREATED', 'PENDING_ACTION_TRANSITION', 'ORGANIZATION_INCLUDED', 'ORGANIZATION_ACCESS_REMOVED');

-- CreateTable
CREATE TABLE "oauth_clients" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "client_id" VARCHAR(2048) NOT NULL,
    "kind" "OAuthClientKind" NOT NULL,
    "domain" VARCHAR(253),
    "display_name" VARCHAR(120) NOT NULL,
    "redirect_uris" TEXT[],
    "owned_https_redirect_uris" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "metadata" JSONB,
    "is_enabled" BOOLEAN NOT NULL DEFAULT true,
    "metadata_fetched_at" TIMESTAMPTZ(3),
    "metadata_expires_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_connections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "oauth_client_id" INTEGER NOT NULL,
    "brand" VARCHAR(20) NOT NULL,
    "server" "McpServer" NOT NULL,
    "resource_url" VARCHAR(2048) NOT NULL,
    "issuer_url" VARCHAR(2048) NOT NULL,
    "client_name" VARCHAR(120) NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "redirect_uri" VARCHAR(2048) NOT NULL,
    "metadata_document_host" VARCHAR(253),
    "status" "AgentConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "policy" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "active_token_family_id" UUID,
    "token_family_idle_expires_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_connection_tokens" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "kind" "AgentConnectionTokenKind" NOT NULL,
    "family_id" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "retained_until" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_authorization_codes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "code_hash" CHAR(64) NOT NULL,
    "oauth_client_id" INTEGER NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "brand" VARCHAR(20) NOT NULL,
    "server" "McpServer" NOT NULL,
    "issuer_url" VARCHAR(2048) NOT NULL,
    "redirect_uri" VARCHAR(2048) NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "metadata_document_host" VARCHAR(253),
    "resource" VARCHAR(2048) NOT NULL,
    "code_challenge" VARCHAR(43) NOT NULL,
    "approved_policy" JSONB NOT NULL,
    "connection_revision" INTEGER NOT NULL,
    "granted_scopes" TEXT[],
    "status" "OAuthAuthorizationCodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_authorization_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_connection_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "event_type" "AgentConnectionEventType" NOT NULL,
    "revision" INTEGER,
    "tool_name" VARCHAR(46),
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "oauth_clients_external_id_key" ON "oauth_clients"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_clients_client_id_key" ON "oauth_clients"("client_id");

-- CreateIndex
CREATE INDEX "oauth_clients_kind_enabled_idx" ON "oauth_clients"("kind", "is_enabled");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connections_external_id_key" ON "agent_connections"("external_id");

-- CreateIndex
CREATE INDEX "agent_connections_user_status_updated_idx" ON "agent_connections"("user_id", "status", "updated_at");

-- CreateIndex
CREATE INDEX "agent_connections_client_status_idx" ON "agent_connections"("oauth_client_id", "status");

-- CreateIndex
CREATE INDEX "agent_connections_user_client_server_idx" ON "agent_connections"("user_id", "oauth_client_id", "server", "status");

-- CreateIndex
CREATE INDEX "agent_connections_status_expiry_idx" ON "agent_connections"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_tokens_external_id_key" ON "agent_connection_tokens"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_tokens_token_hash_key" ON "agent_connection_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "agent_connection_tokens_family_retention_idx" ON "agent_connection_tokens"("agent_connection_id", "family_id", "kind", "retained_until");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_tokens_generation_uq" ON "agent_connection_tokens"("agent_connection_id", "family_id", "kind", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_authorization_codes_external_id_key" ON "oauth_authorization_codes"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_authorization_codes_code_hash_key" ON "oauth_authorization_codes"("code_hash");

-- CreateIndex
CREATE INDEX "oauth_authorization_codes_client_expiry_idx" ON "oauth_authorization_codes"("oauth_client_id", "expires_at", "status");

-- CreateIndex
CREATE INDEX "oauth_authorization_codes_connection_expiry_idx" ON "oauth_authorization_codes"("agent_connection_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_events_external_id_key" ON "agent_connection_events"("external_id");

-- CreateIndex
CREATE INDEX "agent_connection_events_connection_created_idx" ON "agent_connection_events"("agent_connection_id", "created_at");

-- CreateIndex
CREATE INDEX "agent_connection_events_retention_idx" ON "agent_connection_events"("created_at");

-- AddForeignKey
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_oauth_client_id_fkey" FOREIGN KEY ("oauth_client_id") REFERENCES "oauth_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_tokens" ADD CONSTRAINT "agent_connection_tokens_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_oauth_client_id_fkey" FOREIGN KEY ("oauth_client_id") REFERENCES "oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_events" ADD CONSTRAINT "agent_connection_events_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Operational validation not expressible in the Prisma schema.
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_revision_positive_check" CHECK ("revision" > 0);
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_brand_check" CHECK ("brand" IN ('canopy', 'unstoppable-code'));
ALTER TABLE "agent_connections" ADD CONSTRAINT "agent_connections_server_resource_check" CHECK (
    ("server" = 'ACCOUNT' AND split_part(split_part("resource_url", '?', 1), '#', 1) ~ '/api/v1/mcp/account$')
    OR ("server" = 'TASKS' AND split_part(split_part("resource_url", '?', 1), '#', 1) ~ '/api/v1/mcp/tasks$')
);

ALTER TABLE "agent_connection_tokens" ADD CONSTRAINT "agent_connection_tokens_generation_nonnegative_check" CHECK ("generation" >= 0);
ALTER TABLE "agent_connection_tokens" ADD CONSTRAINT "agent_connection_tokens_hash_lower_hex64_check" CHECK ("token_hash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_revision_positive_check" CHECK ("connection_revision" > 0);
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_brand_check" CHECK ("brand" IN ('canopy', 'unstoppable-code'));
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_server_resource_check" CHECK (
    ("server" = 'ACCOUNT' AND split_part(split_part("resource", '?', 1), '#', 1) ~ '/api/v1/mcp/account$')
    OR ("server" = 'TASKS' AND split_part(split_part("resource", '?', 1), '#', 1) ~ '/api/v1/mcp/tasks$')
);
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_hash_lower_hex64_check" CHECK ("code_hash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "agent_connection_events" ADD CONSTRAINT "agent_connection_events_revision_positive_check" CHECK ("revision" IS NULL OR "revision" > 0);
