-- CreateTable
CREATE TABLE "worktree_summaries" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_snapshot_id" VARCHAR(128) NOT NULL,
    "summary" TEXT NOT NULL,
    "generated_at" TIMESTAMP(3) NOT NULL,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "worktree_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "worktree_summaries_external_id_key" ON "worktree_summaries"("external_id");

-- CreateIndex
CREATE INDEX "worktree_summaries_worktree_id_generated_at_idx" ON "worktree_summaries"("worktree_id", "generated_at");

-- CreateIndex
CREATE UNIQUE INDEX "worktree_summaries_worktree_id_client_snapshot_id_key" ON "worktree_summaries"("worktree_id", "client_snapshot_id");

-- AddForeignKey
ALTER TABLE "worktree_summaries" ADD CONSTRAINT "worktree_summaries_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_summaries" ADD CONSTRAINT "worktree_summaries_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
