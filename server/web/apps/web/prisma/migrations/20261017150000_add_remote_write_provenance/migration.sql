-- AlterTable
ALTER TABLE "portal_commands" ADD COLUMN "origin" JSONB;

-- AlterTable
ALTER TABLE "portal_chat_messages" ADD COLUMN "agent_sent" JSONB;

-- CreateTable
CREATE TABLE "agent_remote_task_origins" (
    "id" SERIAL NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "task_external_id" UUID NOT NULL,
    "connection_external_id" UUID NOT NULL,
    "client_name" VARCHAR(120) NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_remote_task_origins_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_remote_task_origins_client_name_check" CHECK (length("client_name") > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_task_origins_remote_task_uq" ON "agent_remote_task_origins"("agent_remote_identity_id", "task_external_id");

-- CreateIndex
CREATE INDEX "agent_remote_task_origins_remote_connection_idx" ON "agent_remote_task_origins"("agent_remote_identity_id", "connection_external_id");

-- AddForeignKey
ALTER TABLE "agent_remote_task_origins" ADD CONSTRAINT "agent_remote_task_origins_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;
