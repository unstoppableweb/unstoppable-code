-- AlterTable
ALTER TABLE "mcp_oauth_client_registrations" ADD COLUMN     "platform_client_id" INTEGER;

-- CreateTable
CREATE TABLE "mcp_platform_oauth_clients" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "issuer" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "client_secret_enc" TEXT,
    "token_key_version" TEXT,
    "authorization_endpoint" TEXT NOT NULL,
    "token_endpoint" TEXT NOT NULL,
    "server_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "secret_updated_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_platform_oauth_clients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_platform_oauth_clients_external_id_key" ON "mcp_platform_oauth_clients"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_platform_oauth_clients_issuer_key" ON "mcp_platform_oauth_clients"("issuer");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_oauth_client_registrations_platform_client_redirect_uri_key" ON "mcp_oauth_client_registrations"("platform_client_id", "redirect_uri");

-- AddForeignKey
ALTER TABLE "mcp_oauth_client_registrations" ADD CONSTRAINT "mcp_oauth_client_registrations_platform_client_id_fkey" FOREIGN KEY ("platform_client_id") REFERENCES "mcp_platform_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
