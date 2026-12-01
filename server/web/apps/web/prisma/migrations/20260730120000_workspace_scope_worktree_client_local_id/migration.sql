-- DropIndex
DROP INDEX "worktrees_created_by_user_id_client_local_id_key";

-- CreateIndex
CREATE UNIQUE INDEX "worktrees_workspace_id_created_by_user_id_client_local_id_key" ON "worktrees"("workspace_id", "created_by_user_id", "client_local_id");
