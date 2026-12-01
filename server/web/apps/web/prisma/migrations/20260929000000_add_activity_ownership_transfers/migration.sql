-- CAN-3418: record each authorized move of a converted project's
-- already-uploaded Personal activity to its organization, and its reversal.
-- Operational authorization history (ids, timestamps and counts only). Like
-- the other organization-project tables (tracked_workspaces,
-- workspace_instances, telemetry_workspace_tracked_bindings) it is
-- intentionally excluded from datastream_publication, so no manual
-- publication migration is required. The same holds for
-- activity_ownership_transfer_rows, which names each row a move changed so a
-- reversal returns exactly those rows. The moved activity rows themselves stay
-- in their already-published tables; only their owner columns are updated.

-- CreateEnum
CREATE TYPE "ActivityOwnershipTransferRowKind" AS ENUM ('WORKSPACE', 'WORKTREE', 'TRANSCRIPT_TURN', 'PLAN', 'PULL_REQUEST', 'PIPELINE_RUN');

-- CreateTable
CREATE TABLE "activity_ownership_transfers" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "workspace_id" INTEGER NOT NULL,
    "active_workspace_id" INTEGER,
    "tracked_workspace_id" INTEGER NOT NULL,
    "from_user_id" INTEGER NOT NULL,
    "to_organization_id" INTEGER NOT NULL,
    "actor_user_id" INTEGER NOT NULL,
    "moved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),
    "reversed_by_user_id" INTEGER,
    "worktree_count" INTEGER NOT NULL,
    "turn_count" INTEGER NOT NULL,
    "plan_count" INTEGER NOT NULL,
    "pull_request_count" INTEGER NOT NULL,
    "skipped_pull_request_count" INTEGER NOT NULL,
    "pipeline_run_count" INTEGER NOT NULL,
    "rekeyed_body_count" INTEGER NOT NULL,
    "reversal_removed_duplicate_pull_request_count" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "activity_ownership_transfers_pkey" PRIMARY KEY ("id"),
    -- `active_workspace_id` is the unique slot that allows one unreversed move
    -- per workspace: it names the moved workspace until the move is reversed.
    CONSTRAINT "activity_ownership_transfers_active_slot_check" CHECK (
        ("reversed_at" IS NULL AND "active_workspace_id" = "workspace_id")
        OR ("reversed_at" IS NOT NULL AND "active_workspace_id" IS NULL)
    ),
    CONSTRAINT "activity_ownership_transfers_counts_check" CHECK (
        "worktree_count" >= 0 AND "turn_count" >= 0 AND "plan_count" >= 0
        AND "pull_request_count" >= 0 AND "skipped_pull_request_count" >= 0
        AND "pipeline_run_count" >= 0 AND "rekeyed_body_count" >= 0
        AND COALESCE("reversal_removed_duplicate_pull_request_count", 0) >= 0
    )
);

-- CreateTable
CREATE TABLE "activity_ownership_transfer_rows" (
    "id" BIGSERIAL NOT NULL,
    "transfer_id" INTEGER NOT NULL,
    "kind" "ActivityOwnershipTransferRowKind" NOT NULL,
    "row_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "activity_ownership_transfer_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "activity_ownership_transfers_external_id_key" ON "activity_ownership_transfers"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "activity_ownership_transfers_active_workspace_id_key" ON "activity_ownership_transfers"("active_workspace_id");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_workspace_id_idx" ON "activity_ownership_transfers"("workspace_id");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_tracked_workspace_id_idx" ON "activity_ownership_transfers"("tracked_workspace_id");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_to_organization_id_moved_at_idx" ON "activity_ownership_transfers"("to_organization_id", "moved_at");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_from_user_id_idx" ON "activity_ownership_transfers"("from_user_id");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_actor_user_id_idx" ON "activity_ownership_transfers"("actor_user_id");

-- CreateIndex
CREATE INDEX "activity_ownership_transfers_reversed_by_user_id_idx" ON "activity_ownership_transfers"("reversed_by_user_id");

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_from_user_id_fkey" FOREIGN KEY ("from_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_to_organization_id_fkey" FOREIGN KEY ("to_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_ownership_transfers" ADD CONSTRAINT "activity_ownership_transfers_reversed_by_user_id_fkey" FOREIGN KEY ("reversed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateIndex
CREATE UNIQUE INDEX "activity_ownership_transfer_rows_transfer_id_kind_row_id_key" ON "activity_ownership_transfer_rows"("transfer_id", "kind", "row_id");

-- AddForeignKey
ALTER TABLE "activity_ownership_transfer_rows" ADD CONSTRAINT "activity_ownership_transfer_rows_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "activity_ownership_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
