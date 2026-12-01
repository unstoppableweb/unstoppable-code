-- CAN-6244: an organization can own an MCP connection. Organization rows have
-- no user (so they outlive whoever signed them in), name the organization,
-- record who connected them (set null when that person is deleted) and the
-- identity the service sees. Existing rows become USER rows with their user;
-- nothing is backfilled.

-- CreateEnum
CREATE TYPE "McpConnectionOwnerType" AS ENUM ('USER', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "McpConnectionIdentityKind" AS ENUM ('USER', 'BOT');

-- AlterTable
ALTER TABLE "mcp_connections" ADD COLUMN     "connected_by_user_id" INTEGER,
ADD COLUMN     "identity_kind" "McpConnectionIdentityKind" NOT NULL DEFAULT 'USER',
ADD COLUMN     "owner_organization_id" INTEGER,
ADD COLUMN     "owner_type" "McpConnectionOwnerType" NOT NULL DEFAULT 'USER',
ALTER COLUMN "user_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "mcp_connections_owner_organization_id_idx" ON "mcp_connections"("owner_organization_id");

-- CreateIndex
CREATE INDEX "mcp_connections_connected_by_user_id_idx" ON "mcp_connections"("connected_by_user_id");

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_connected_by_user_id_fkey" FOREIGN KEY ("connected_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written: a USER row has a user and no organization; an ORGANIZATION
-- row has an organization and no user.
ALTER TABLE "mcp_connections"
  ADD CONSTRAINT "mcp_connections_owner_lane"
  CHECK (
    ("owner_type" = 'USER' AND "user_id" IS NOT NULL AND "owner_organization_id" IS NULL)
    OR ("owner_type" = 'ORGANIZATION' AND "user_id" IS NULL AND "owner_organization_id" IS NOT NULL)
  );

-- Hand-written: the organization lane's equivalent of the personal
-- (user_id, server_key, config_id) unique key.
CREATE UNIQUE INDEX "mcp_connections_organization_server_config_key"
  ON "mcp_connections"("owner_organization_id", "server_key", "config_id")
  WHERE "owner_type" = 'ORGANIZATION';
