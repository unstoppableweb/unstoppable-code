-- Organization agent policy (web MCP plan phase 10, D8 and S4).
--
-- `organization_configs` is published whole-table to Datastream, so the new
-- non-secret `external_agent_access` column is covered automatically and needs
-- no manual publication migration (precedent:
-- 20260926000000_add_external_shared_container_access). It defaults to
-- ALLOWED, the effective value of a missing row, so adding it changes nothing.
--
-- The inclusion and notice-delivery tables are private operational security
-- records: they stay out of every publication.
-- CreateEnum
CREATE TYPE "OrganizationExternalAgentAccess" AS ENUM ('ALLOWED', 'READ_ONLY', 'NOT_ALLOWED');

-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "external_agent_access" "OrganizationExternalAgentAccess" NOT NULL DEFAULT 'ALLOWED';

-- CreateTable
CREATE TABLE "agent_connection_organization_accesses" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "first_included_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notice_queued_at" TIMESTAMPTZ(3) NOT NULL,
    "notice_fanned_out_at" TIMESTAMPTZ(3),
    "owner_removed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_organization_accesses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_connection_organization_notice_deliveries" (
    "id" SERIAL NOT NULL,
    "inclusion_id" INTEGER NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_organization_notice_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_organization_accesses_external_id_key" ON "agent_connection_organization_accesses"("external_id");

-- CreateIndex
CREATE INDEX "agent_connection_organization_access_owner_list_idx" ON "agent_connection_organization_accesses"("organization_id", "first_included_at", "external_id");

-- CreateIndex
CREATE INDEX "agent_connection_organization_access_notice_idx" ON "agent_connection_organization_accesses"("notice_fanned_out_at", "notice_queued_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_organization_access_pair_uq" ON "agent_connection_organization_accesses"("agent_connection_id", "organization_id");

-- CreateIndex
CREATE INDEX "agent_connection_organization_notice_deliveries_due_idx" ON "agent_connection_organization_notice_deliveries"("delivered_at", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_organization_notice_deliveries_pair_uq" ON "agent_connection_organization_notice_deliveries"("inclusion_id", "recipient_user_id");

-- AddForeignKey
ALTER TABLE "agent_connection_organization_accesses" ADD CONSTRAINT "agent_connection_organization_accesses_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_organization_accesses" ADD CONSTRAINT "agent_connection_organization_accesses_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_organization_notice_deliveries" ADD CONSTRAINT "agent_connection_organization_notice_deliveries_inclusion__fkey" FOREIGN KEY ("inclusion_id") REFERENCES "agent_connection_organization_accesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_organization_notice_deliveries" ADD CONSTRAINT "agent_connection_organization_notice_deliveries_recipient__fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
