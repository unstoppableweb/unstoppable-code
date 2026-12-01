-- CreateEnum
CREATE TYPE "PortalClientPlatform" AS ENUM ('WINDOWS', 'MAC', 'LINUX');

-- AlterTable
ALTER TABLE "portal_sessions" ADD COLUMN "client_platform" "PortalClientPlatform";

-- AlterTable
ALTER TABLE "agent_remote_identities" ADD COLUMN "host_code" VARCHAR(10);

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_identities_host_code_key" ON "agent_remote_identities"("host_code");
