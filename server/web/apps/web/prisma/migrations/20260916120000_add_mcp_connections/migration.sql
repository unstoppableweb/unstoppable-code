-- Operational OAuth credential vault. All three new tables intentionally remain
-- outside datastream_publication and external Datastream configuration. No
-- existing published table columns change; no manual publication migration is required.
-- CreateEnum
CREATE TYPE "McpConnectionKind" AS ENUM ('CURATED', 'CUSTOM');

-- CreateEnum
CREATE TYPE "McpConnectionAuthMode" AS ENUM ('OAUTH', 'BEARER', 'NONE');

-- CreateEnum
CREATE TYPE "McpConnectionStatus" AS ENUM ('PENDING', 'CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED');

-- CreateTable
CREATE TABLE "mcp_connections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "brand_id" INTEGER,
    "server_key" TEXT NOT NULL,
    "config_id" TEXT NOT NULL DEFAULT 'default',
    "kind" "McpConnectionKind" NOT NULL,
    "display_name" TEXT NOT NULL,
    "upstream_url" TEXT NOT NULL,
    "auth_mode" "McpConnectionAuthMode" NOT NULL,
    "access_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "bearer_token_enc" TEXT,
    "token_key_version" TEXT,
    "expires_at" TIMESTAMP(3),
    "scope" TEXT,
    "resource_url" TEXT NOT NULL,
    "auth_server_issuer" TEXT,
    "client_registration_id" INTEGER,
    "enabled_tools" JSONB,
    "status" "McpConnectionStatus" NOT NULL DEFAULT 'PENDING',
    "last_error" TEXT,
    "last_refresh_at" TIMESTAMP(3),
    "connected_at" TIMESTAMP(3),
    "route_id" VARCHAR(22) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "refresh_retry_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_oauth_client_registrations" (
    "id" SERIAL NOT NULL,
    "auth_server_issuer" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "client_secret_enc" TEXT,
    "token_key_version" TEXT,
    "redirect_uri" TEXT NOT NULL,
    "metadata" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_oauth_client_registrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_oauth_pending_flows" (
    "id" SERIAL NOT NULL,
    "state" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "server_key" TEXT NOT NULL,
    "config_id" TEXT NOT NULL,
    "code_verifier" TEXT NOT NULL,
    "token_key_version" TEXT NOT NULL,
    "resource_url" TEXT NOT NULL,
    "authorization_server_issuer" TEXT NOT NULL,
    "connection_id" INTEGER NOT NULL,
    "connection_version" INTEGER NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "return_to" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_oauth_pending_flows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_connections_external_id_key" ON "mcp_connections"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_connections_route_id_key" ON "mcp_connections"("route_id");

-- CreateIndex
CREATE INDEX "mcp_connections_route_id_idx" ON "mcp_connections"("route_id");

-- CreateIndex
CREATE INDEX "mcp_connections_status_auth_mode_expires_at_idx" ON "mcp_connections"("status", "auth_mode", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_connections_user_id_server_key_config_id_key" ON "mcp_connections"("user_id", "server_key", "config_id");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_oauth_client_registrations_auth_server_issuer_key" ON "mcp_oauth_client_registrations"("auth_server_issuer");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_oauth_pending_flows_state_key" ON "mcp_oauth_pending_flows"("state");

-- CreateIndex
CREATE INDEX "mcp_oauth_pending_flows_expires_at_idx" ON "mcp_oauth_pending_flows"("expires_at");

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_client_registration_id_fkey" FOREIGN KEY ("client_registration_id") REFERENCES "mcp_oauth_client_registrations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_oauth_pending_flows" ADD CONSTRAINT "mcp_oauth_pending_flows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_oauth_pending_flows" ADD CONSTRAINT "mcp_oauth_pending_flows_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
