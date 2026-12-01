-- CAN-6243: the organization project each chat uses shared connections in,
-- recorded on the first claim so a chat never moves between projects.
-- Operational only; not published to Datastream.

-- CreateTable
CREATE TABLE "shared_connection_chat_claims" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "chat_id" VARCHAR(256) NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_connection_chat_claims_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_connection_chat_claims_external_id_key" ON "shared_connection_chat_claims"("external_id");

-- CreateIndex
CREATE INDEX "shared_connection_chat_claims_tracked_workspace_id_idx" ON "shared_connection_chat_claims"("tracked_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_connection_chat_claims_user_id_chat_id_key" ON "shared_connection_chat_claims"("user_id", "chat_id");

-- AddForeignKey
ALTER TABLE "shared_connection_chat_claims" ADD CONSTRAINT "shared_connection_chat_claims_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_chat_claims" ADD CONSTRAINT "shared_connection_chat_claims_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

