-- Squash of the three Cowork POC migrations (add_cowork_tables,
-- add_cowork_chat_workspace_grouping, add_cowork_chat_tabs) into the
-- cloud_* schema. Those migration directories were deleted, so this must
-- run both on databases that still carry the POC tables and on fresh ones.
-- The POC tables are staging-only scratch data with no rows worth keeping.

-- DropTable
DROP TABLE IF EXISTS "cowork_chats";

-- DropTable
DROP TABLE IF EXISTS "cowork_accounts";

-- CreateTable
CREATE TABLE "cloud_accounts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "core_context_account_id" TEXT NOT NULL,
    "core_billing_profile_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_workspaces" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "account_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "core_sandbox_id" TEXT,
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_chats" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "workspace_id" INTEGER NOT NULL,
    "core_agent_session_id" TEXT NOT NULL,
    "title" TEXT,
    "model_definition_id" TEXT,
    "task_chat_external_id" UUID,
    "billed_through_core_message_id" TEXT,
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chats_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_accounts_external_id_key" ON "cloud_accounts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_accounts_user_id_key" ON "cloud_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspaces_external_id_key" ON "cloud_workspaces"("external_id");

-- CreateIndex
CREATE INDEX "cloud_workspaces_account_id_created_at_idx" ON "cloud_workspaces"("account_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_chats_external_id_key" ON "cloud_chats"("external_id");

-- CreateIndex
CREATE INDEX "cloud_chats_workspace_id_created_at_idx" ON "cloud_chats"("workspace_id", "created_at");

-- AddForeignKey
ALTER TABLE "cloud_accounts" ADD CONSTRAINT "cloud_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_workspaces" ADD CONSTRAINT "cloud_workspaces_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "cloud_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_chats" ADD CONSTRAINT "cloud_chats_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
