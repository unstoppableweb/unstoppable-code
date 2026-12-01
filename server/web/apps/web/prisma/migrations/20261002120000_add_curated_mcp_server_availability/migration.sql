-- CreateEnum
CREATE TYPE "CuratedMcpAvailability" AS ENUM ('ALL', 'DESKTOP');

-- AlterTable: existing rows backfill to ALL through the column default.
ALTER TABLE "curated_mcp_servers" ADD COLUMN "availability" "CuratedMcpAvailability" NOT NULL DEFAULT 'ALL';
