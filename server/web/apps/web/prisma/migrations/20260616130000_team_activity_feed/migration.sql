-- CreateEnum
CREATE TYPE "PipelineRunStatus" AS ENUM ('RUNNING', 'SUCCESS', 'FAILURE', 'CANCELLED');

-- AlterTable
ALTER TABLE "worktrees" ADD COLUMN "summary_updated_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "plans" ADD COLUMN "implementation_started_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "worktree_pull_requests"
    ADD COLUMN "opened_at" TIMESTAMP(3),
    ADD COLUMN "merged_at" TIMESTAMP(3),
    ADD COLUMN "additions" INTEGER,
    ADD COLUMN "deletions" INTEGER,
    ADD COLUMN "changed_files" INTEGER;

-- CreateTable
CREATE TABLE "pipeline_runs" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_pipeline_run_id" VARCHAR(128) NOT NULL,
    "pipeline_id" VARCHAR(128) NOT NULL,
    "pipeline_name" VARCHAR(256) NOT NULL,
    "status" "PipelineRunStatus" NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "run_duration_ms" INTEGER,
    "job_count" INTEGER,
    "step_count" INTEGER,
    "agent_step_count" INTEGER,
    "retry_count" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "pipeline_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pipeline_runs_external_id_key" ON "pipeline_runs"("external_id");

-- CreateIndex
CREATE INDEX "pipeline_runs_worktree_id_idx" ON "pipeline_runs"("worktree_id");

-- CreateIndex
CREATE INDEX "pr_run_owner_user_completed_idx" ON "pipeline_runs"("owner_type", "owner_user_id", "completed_at");

-- CreateIndex
CREATE INDEX "pr_run_owner_team_completed_idx" ON "pipeline_runs"("owner_type", "owner_organization_team_id", "completed_at");

-- CreateIndex
CREATE INDEX "pr_run_owner_org_completed_idx" ON "pipeline_runs"("owner_type", "owner_organization_id", "completed_at");

-- CreateIndex
CREATE UNIQUE INDEX "pipeline_runs_worktree_id_client_pipeline_run_id_key" ON "pipeline_runs"("worktree_id", "client_pipeline_run_id");

-- AddForeignKey
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Feed-ordering indexes (CAN-373).
--
-- Prisma cannot express partial indexes, so the schema declares column-list
-- @@index(..., map: "<name>") placeholders and the partial WHERE clauses are
-- hand-written here. The CREATE INDEX names below intentionally match the
-- schema `map:` names so `prisma migrate diff` stays clean.
-- ---------------------------------------------------------------------------

-- pr_opened: ordered by opened_at per owner scope.
CREATE INDEX "wt_pr_owner_user_opened_idx" ON "worktree_pull_requests"("owner_type", "owner_user_id", "opened_at");
CREATE INDEX "wt_pr_owner_team_opened_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_team_id", "opened_at");
CREATE INDEX "wt_pr_owner_org_opened_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_id", "opened_at");

-- pr_merged: partial index over merged PRs only.
CREATE INDEX "wt_pr_owner_user_merged_idx" ON "worktree_pull_requests"("owner_type", "owner_user_id", "merged_at") WHERE "state" = 'MERGED';
CREATE INDEX "wt_pr_owner_team_merged_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_team_id", "merged_at") WHERE "state" = 'MERGED';
CREATE INDEX "wt_pr_owner_org_merged_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_id", "merged_at") WHERE "state" = 'MERGED';

-- worktree_started: ordered by client_created_at per owner scope.
CREATE INDEX "wt_owner_user_created_idx" ON "worktrees"("owner_type", "owner_user_id", "client_created_at");
CREATE INDEX "wt_owner_team_created_idx" ON "worktrees"("owner_type", "owner_organization_team_id", "client_created_at");
CREATE INDEX "wt_owner_org_created_idx" ON "worktrees"("owner_type", "owner_organization_id", "client_created_at");

-- worktree_updated: partial index over worktrees with a synced summary.
CREATE INDEX "wt_owner_user_summary_idx" ON "worktrees"("owner_type", "owner_user_id", "summary_updated_at") WHERE "summary_updated_at" IS NOT NULL AND "summary" IS NOT NULL;
CREATE INDEX "wt_owner_team_summary_idx" ON "worktrees"("owner_type", "owner_organization_team_id", "summary_updated_at") WHERE "summary_updated_at" IS NOT NULL AND "summary" IS NOT NULL;
CREATE INDEX "wt_owner_org_summary_idx" ON "worktrees"("owner_type", "owner_organization_id", "summary_updated_at") WHERE "summary_updated_at" IS NOT NULL AND "summary" IS NOT NULL;

-- plan_approved: partial index over plans where implementation has started.
CREATE INDEX "plan_owner_user_impl_idx" ON "plans"("owner_type", "owner_user_id", "implementation_started_at") WHERE "implementation_started_at" IS NOT NULL;
CREATE INDEX "plan_owner_team_impl_idx" ON "plans"("owner_type", "owner_organization_team_id", "implementation_started_at") WHERE "implementation_started_at" IS NOT NULL;
CREATE INDEX "plan_owner_org_impl_idx" ON "plans"("owner_type", "owner_organization_id", "implementation_started_at") WHERE "implementation_started_at" IS NOT NULL;

-- run_failed: partial index over terminal failure statuses.
CREATE INDEX "tt_owner_user_completed_idx" ON "transcript_turns"("owner_type", "owner_user_id", "completed_at") WHERE "status" IN ('FAILURE', 'CANCELLED', 'INTERRUPTED');
CREATE INDEX "tt_owner_team_completed_idx" ON "transcript_turns"("owner_type", "owner_organization_team_id", "completed_at") WHERE "status" IN ('FAILURE', 'CANCELLED', 'INTERRUPTED');
CREATE INDEX "tt_owner_org_completed_idx" ON "transcript_turns"("owner_type", "owner_organization_id", "completed_at") WHERE "status" IN ('FAILURE', 'CANCELLED', 'INTERRUPTED');

-- agent_session: partial index over turns that carry a client_chat_id.
CREATE INDEX "tt_owner_user_session_idx" ON "transcript_turns"("owner_type", "owner_user_id", "worktree_id", "client_chat_id", "completed_at") WHERE "client_chat_id" IS NOT NULL;
CREATE INDEX "tt_owner_team_session_idx" ON "transcript_turns"("owner_type", "owner_organization_team_id", "worktree_id", "client_chat_id", "completed_at") WHERE "client_chat_id" IS NOT NULL;
CREATE INDEX "tt_owner_org_session_idx" ON "transcript_turns"("owner_type", "owner_organization_id", "worktree_id", "client_chat_id", "completed_at") WHERE "client_chat_id" IS NOT NULL;

-- run_failed: covering index for the terminal-failure NOT EXISTS correlated
-- subquery, which matches a later turn by (worktree_id, client_chat_id,
-- completed_at) and is NOT owner-scoped, so the owner-prefixed session indexes
-- above do not serve it.
CREATE INDEX "tt_worktree_chat_completed_idx" ON "transcript_turns"("worktree_id", "client_chat_id", "completed_at");
