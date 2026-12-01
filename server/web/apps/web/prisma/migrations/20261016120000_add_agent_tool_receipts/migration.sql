-- MCP write replay receipts (web MCP plan phase 12, S4).
--
-- One row per keyed create or confirmed revisioned write, settled inside the
-- service's own commit. Rows hold only hashes and the affected resource's
-- external ID, never arguments or results. This is private operational
-- security state: it stays out of every Datastream publication.
-- CreateEnum
CREATE TYPE "AgentToolReceiptStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- CreateTable
CREATE TABLE "agent_tool_receipts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "tool_name" VARCHAR(46) NOT NULL,
    "receipt_key_hash" CHAR(64) NOT NULL,
    "argument_hash" CHAR(64) NOT NULL,
    "status" "AgentToolReceiptStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "resource_kind" VARCHAR(32),
    "resource_external_id" UUID,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_tool_receipts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_tool_receipts_hashes_hex" CHECK ("receipt_key_hash" ~ '^[0-9a-f]{64}$' AND "argument_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_tool_receipts_completed_resource" CHECK (("status" = 'COMPLETED') = ("completed_at" IS NOT NULL))
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_tool_receipts_external_id_key" ON "agent_tool_receipts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_tool_receipts_key_uq" ON "agent_tool_receipts"("agent_connection_id", "tool_name", "receipt_key_hash");

-- CreateIndex
CREATE INDEX "agent_tool_receipts_admission_idx" ON "agent_tool_receipts"("agent_connection_id", "tool_name", "created_at");

-- CreateIndex
CREATE INDEX "agent_tool_receipts_retention_idx" ON "agent_tool_receipts"("created_at");

-- AddForeignKey
ALTER TABLE "agent_tool_receipts" ADD CONSTRAINT "agent_tool_receipts_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
