-- CAN-6176 (reach-back): a cloud chat calls an MCP server on its owner's own
-- desktop. A DESKTOP connection names the desktop key that serves it, and
-- each proxied request is held in mcp_host_requests until that desktop
-- answers, the request is withdrawn, or its deadline passes. Both are
-- operational data and are not published to Datastream: requests carry MCP
-- request and response bodies.


-- CreateEnum
CREATE TYPE "McpHostRequestStatus" AS ENUM ('PENDING', 'DELIVERED', 'ANSWERED', 'WITHDRAWN');

-- AlterEnum
ALTER TYPE "McpConnectionKind" ADD VALUE 'DESKTOP';

-- AlterTable
ALTER TABLE "mcp_connections" ADD COLUMN     "host_api_key_id" INTEGER;

-- CreateTable
CREATE TABLE "mcp_host_requests" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "connection_id" INTEGER NOT NULL,
    "host_api_key_id" INTEGER NOT NULL,
    "status" "McpHostRequestStatus" NOT NULL DEFAULT 'PENDING',
    "withdrawn_reason" VARCHAR(32),
    "withdrawal_sequence" INTEGER,
    "chat_external_id" UUID NOT NULL,
    "chat_title" VARCHAR(120) NOT NULL,
    "method" VARCHAR(8) NOT NULL,
    "headers" JSONB NOT NULL,
    "body_base64" TEXT NOT NULL,
    "deadline_at" TIMESTAMP(3) NOT NULL,
    "delivered_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "response_status" INTEGER,
    "response_headers" JSONB,
    "response_body_base64" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_host_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_host_requests_external_id_key" ON "mcp_host_requests"("external_id");

-- CreateIndex
CREATE INDEX "mcp_host_requests_host_api_key_id_status_id_idx" ON "mcp_host_requests"("host_api_key_id", "status", "id");

-- CreateIndex
CREATE INDEX "mcp_host_requests_host_api_key_id_withdrawal_sequence_idx" ON "mcp_host_requests"("host_api_key_id", "withdrawal_sequence");

-- CreateIndex
CREATE INDEX "mcp_host_requests_connection_id_idx" ON "mcp_host_requests"("connection_id");

-- CreateIndex
CREATE INDEX "mcp_host_requests_deadline_at_idx" ON "mcp_host_requests"("deadline_at");

-- CreateIndex
CREATE INDEX "mcp_connections_host_api_key_id_idx" ON "mcp_connections"("host_api_key_id");

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_host_api_key_id_fkey" FOREIGN KEY ("host_api_key_id") REFERENCES "user_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_host_requests" ADD CONSTRAINT "mcp_host_requests_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_host_requests" ADD CONSTRAINT "mcp_host_requests_host_api_key_id_fkey" FOREIGN KEY ("host_api_key_id") REFERENCES "user_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: Prisma cannot express these.

-- An answered request records its response, and only an answered one does;
-- a withdrawal records why, and only a withdrawal does.
ALTER TABLE "mcp_host_requests"
  ADD CONSTRAINT "mcp_host_requests_answer_has_response"
  CHECK (("status" = 'ANSWERED') = ("response_status" IS NOT NULL)),
  ADD CONSTRAINT "mcp_host_requests_withdrawal_has_reason"
  CHECK (("status" = 'WITHDRAWN') = ("withdrawn_reason" IS NOT NULL)),
  ADD CONSTRAINT "mcp_host_requests_withdrawal_sequence_when_withdrawn"
  CHECK ("withdrawal_sequence" IS NULL OR "status" = 'WITHDRAWN');
