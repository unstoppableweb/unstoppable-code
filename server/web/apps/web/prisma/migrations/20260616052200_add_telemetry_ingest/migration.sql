-- CreateEnum
CREATE TYPE "TelemetryOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "WorkspaceType" AS ENUM ('SINGLE_REPO', 'MULTI_REPO');

-- CreateEnum
CREATE TYPE "WorktreeStatus" AS ENUM ('ACTIVE', 'DONE');

-- CreateEnum
CREATE TYPE "TelemetryAgentProvider" AS ENUM ('CLAUDE', 'CODEX', 'OLLAMA');

-- CreateEnum
CREATE TYPE "TelemetryEventType" AS ENUM ('WORKTREE_CHAT', 'STANDALONE_CHAT', 'APP_ADVISOR', 'PIPELINE_AGENT_TURN', 'PIPELINE_ADVISOR', 'PR_GENERATION', 'COMMIT_MESSAGE_GENERATION', 'BRANCH_NAMING', 'CRON_GENERATION', 'WORKTREE_SUMMARY', 'CHAT_SUMMARY', 'ARCHIVE_SUMMARY', 'WORKTREE_PLAN_CHAT', 'WORKTREE_PLAN_DIAGRAM');

-- CreateEnum
CREATE TYPE "TelemetryTurnStatus" AS ENUM ('RUNNING', 'SUCCESS', 'FAILURE', 'CANCELLED', 'INTERRUPTED');

-- CreateEnum
CREATE TYPE "TelemetryChatMode" AS ENUM ('CANOPY', 'TERMINAL');

-- CreateEnum
CREATE TYPE "ToolCategory" AS ENUM ('THINKING', 'BASH', 'READ', 'READ_LINES', 'WRITE_EDIT', 'PLAN', 'FILE_EDIT', 'FILE_ADD', 'FILE_DELETE', 'SEARCH', 'GREP', 'WEB', 'AGENT', 'WORKFLOW', 'TASKS', 'TASK_STOP', 'SKILLS', 'MONITOR', 'CLAUDE', 'SCHEDULE_WAKEUP', 'ASK_USER', 'SCRIPT_OUTPUT', 'WATCHER', 'CANOPY', 'APP_ADVISOR', 'MCP', 'OTHER');

-- CreateEnum
CREATE TYPE "PullRequestState" AS ENUM ('OPEN', 'MERGED', 'CLOSED', 'DRAFT');

-- CreateEnum
CREATE TYPE "PullRequestCheckStatus" AS ENUM ('PASSING', 'FAILING', 'PENDING', 'NEUTRAL', 'NONE');

-- CreateEnum
CREATE TYPE "PullRequestReviewStatus" AS ENUM ('APPROVED', 'CHANGES_REQUESTED', 'PENDING', 'NONE');

-- CreateTable
CREATE TABLE "workspaces" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_local_id" VARCHAR(128) NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "workspace_type" "WorkspaceType" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "worktrees" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_local_id" VARCHAR(128) NOT NULL,
    "branch_name" VARCHAR(512) NOT NULL,
    "status" "WorktreeStatus",
    "summary" TEXT,
    "client_created_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workspace_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "worktrees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_turns" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_turn_id" VARCHAR(128) NOT NULL,
    "encrypted_body" TEXT,
    "key_version" VARCHAR(32),
    "summary" TEXT,
    "content_hash" VARCHAR(64),
    "event_type" "TelemetryEventType" NOT NULL,
    "status" "TelemetryTurnStatus" NOT NULL,
    "provider" "TelemetryAgentProvider" NOT NULL,
    "chat_mode" "TelemetryChatMode",
    "label" VARCHAR(512) NOT NULL,
    "model" VARCHAR(256),
    "started_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "cache_read_input_tokens" BIGINT NOT NULL DEFAULT 0,
    "cache_creation_input_tokens" BIGINT NOT NULL DEFAULT 0,
    "total_cost_usd" DECIMAL(12,6),
    "message_count" INTEGER NOT NULL DEFAULT 0,
    "assistant_message_count" INTEGER NOT NULL DEFAULT 0,
    "tool_use_count" INTEGER NOT NULL DEFAULT 0,
    "sub_agent_count" INTEGER NOT NULL DEFAULT 0,
    "client_chat_id" VARCHAR(128),
    "client_repo_id" VARCHAR(128),
    "client_pipeline_id" VARCHAR(128),
    "client_pipeline_execution_id" VARCHAR(128),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "transcript_turns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_turn_tool_counts" (
    "transcript_turn_id" INTEGER NOT NULL,
    "tool_category" "ToolCategory" NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "transcript_turn_tool_counts_pkey" PRIMARY KEY ("transcript_turn_id","tool_category")
);

-- CreateTable
CREATE TABLE "plans" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_plan_id" VARCHAR(128) NOT NULL,
    "encrypted_body" TEXT,
    "key_version" VARCHAR(32),
    "summary" TEXT,
    "content_hash" VARCHAR(64),
    "title" VARCHAR(256) NOT NULL,
    "review_status" VARCHAR(32) NOT NULL,
    "plan_version" INTEGER,
    "plan_text_bytes" INTEGER,
    "plan_line_count" INTEGER,
    "client_chat_id" VARCHAR(128),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "worktree_pull_requests" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "repo_id" VARCHAR(128) NOT NULL,
    "repo_name" VARCHAR(256) NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "pr_url" VARCHAR(1024) NOT NULL,
    "title" VARCHAR(512) NOT NULL,
    "state" "PullRequestState" NOT NULL,
    "check_status" "PullRequestCheckStatus" NOT NULL,
    "review_status" "PullRequestReviewStatus" NOT NULL,
    "has_conflicts" BOOLEAN NOT NULL DEFAULT false,
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "pr_updated_at" TIMESTAMP(3),
    "last_checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "worktree_pull_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_external_id_key" ON "workspaces"("external_id");

-- CreateIndex
CREATE INDEX "workspaces_owner_type_owner_user_id_updated_at_idx" ON "workspaces"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "workspaces_owner_type_owner_organization_team_id_updated_at_idx" ON "workspaces"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "workspaces_owner_type_owner_organization_id_updated_at_idx" ON "workspaces"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_created_by_user_id_client_local_id_key" ON "workspaces"("created_by_user_id", "client_local_id");

-- CreateIndex
CREATE UNIQUE INDEX "worktrees_external_id_key" ON "worktrees"("external_id");

-- CreateIndex
CREATE INDEX "worktrees_workspace_id_created_at_idx" ON "worktrees"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "worktrees_owner_type_owner_user_id_updated_at_idx" ON "worktrees"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "worktrees_owner_type_owner_organization_team_id_updated_at_idx" ON "worktrees"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "worktrees_owner_type_owner_organization_id_updated_at_idx" ON "worktrees"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "worktrees_created_by_user_id_client_local_id_key" ON "worktrees"("created_by_user_id", "client_local_id");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_turns_external_id_key" ON "transcript_turns"("external_id");

-- CreateIndex
CREATE INDEX "transcript_turns_worktree_id_started_at_idx" ON "transcript_turns"("worktree_id", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_user_id_provider_started__idx" ON "transcript_turns"("owner_type", "owner_user_id", "provider", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_organization_team_id_prov_idx" ON "transcript_turns"("owner_type", "owner_organization_team_id", "provider", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_organization_id_provider__idx" ON "transcript_turns"("owner_type", "owner_organization_id", "provider", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_user_id_event_type_starte_idx" ON "transcript_turns"("owner_type", "owner_user_id", "event_type", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_organization_team_id_even_idx" ON "transcript_turns"("owner_type", "owner_organization_team_id", "event_type", "started_at");

-- CreateIndex
CREATE INDEX "transcript_turns_owner_type_owner_organization_id_event_typ_idx" ON "transcript_turns"("owner_type", "owner_organization_id", "event_type", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_turns_worktree_id_client_turn_id_key" ON "transcript_turns"("worktree_id", "client_turn_id");

-- CreateIndex
CREATE INDEX "tt_owner_user_updated_idx" ON "transcript_turns"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "tt_owner_team_updated_idx" ON "transcript_turns"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "tt_owner_org_updated_idx" ON "transcript_turns"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE INDEX "transcript_turn_tool_counts_tool_category_idx" ON "transcript_turn_tool_counts"("tool_category");

-- CreateIndex
CREATE UNIQUE INDEX "plans_external_id_key" ON "plans"("external_id");

-- CreateIndex
CREATE INDEX "plans_worktree_id_created_at_idx" ON "plans"("worktree_id", "created_at");

-- CreateIndex
CREATE INDEX "plans_owner_type_owner_user_id_updated_at_idx" ON "plans"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "plans_owner_type_owner_organization_team_id_updated_at_idx" ON "plans"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "plans_owner_type_owner_organization_id_updated_at_idx" ON "plans"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "plans_worktree_id_client_plan_id_key" ON "plans"("worktree_id", "client_plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "worktree_pull_requests_external_id_key" ON "worktree_pull_requests"("external_id");

-- CreateIndex
CREATE INDEX "worktree_pull_requests_worktree_id_idx" ON "worktree_pull_requests"("worktree_id");

-- CreateIndex
CREATE INDEX "wt_pr_owner_user_state_idx" ON "worktree_pull_requests"("owner_type", "owner_user_id", "state");

-- CreateIndex
CREATE INDEX "wt_pr_owner_team_state_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_team_id", "state");

-- CreateIndex
CREATE INDEX "wt_pr_owner_org_state_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_id", "state");

-- CreateIndex
CREATE INDEX "wt_pr_owner_user_repo_idx" ON "worktree_pull_requests"("owner_type", "owner_user_id", "repo_id");

-- CreateIndex
CREATE INDEX "wt_pr_owner_team_repo_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_team_id", "repo_id");

-- CreateIndex
CREATE INDEX "wt_pr_owner_org_repo_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_id", "repo_id");

-- CreateIndex
CREATE INDEX "wt_pr_owner_user_updated_idx" ON "worktree_pull_requests"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "wt_pr_owner_team_updated_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "wt_pr_owner_org_updated_idx" ON "worktree_pull_requests"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "worktree_pull_requests_worktree_id_repo_id_pr_number_key" ON "worktree_pull_requests"("worktree_id", "repo_id", "pr_number");

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktrees" ADD CONSTRAINT "worktrees_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktrees" ADD CONSTRAINT "worktrees_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktrees" ADD CONSTRAINT "worktrees_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktrees" ADD CONSTRAINT "worktrees_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktrees" ADD CONSTRAINT "worktrees_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turns" ADD CONSTRAINT "transcript_turns_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turns" ADD CONSTRAINT "transcript_turns_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turns" ADD CONSTRAINT "transcript_turns_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turns" ADD CONSTRAINT "transcript_turns_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turns" ADD CONSTRAINT "transcript_turns_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_turn_tool_counts" ADD CONSTRAINT "transcript_turn_tool_counts_transcript_turn_id_fkey" FOREIGN KEY ("transcript_turn_id") REFERENCES "transcript_turns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_pull_requests" ADD CONSTRAINT "worktree_pull_requests_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_pull_requests" ADD CONSTRAINT "worktree_pull_requests_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_pull_requests" ADD CONSTRAINT "worktree_pull_requests_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_pull_requests" ADD CONSTRAINT "worktree_pull_requests_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "worktree_pull_requests" ADD CONSTRAINT "worktree_pull_requests_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "custom_skills_owner_type_owner_organization_team_id_updated_at_" RENAME TO "custom_skills_owner_type_owner_organization_team_id_updated_idx";

-- RenameIndex
ALTER INDEX "portal_chat_messages_session_id_scope_local_chat_id_local_messa" RENAME TO "portal_chat_messages_session_id_scope_local_chat_id_local_m_key";

-- RenameIndex
ALTER INDEX "portal_chat_messages_session_id_scope_local_chat_id_occurred_at" RENAME TO "portal_chat_messages_session_id_scope_local_chat_id_occurre_idx";

-- RenameIndex
ALTER INDEX "shared_plans_owner_type_owner_organization_team_id_updated_at_i" RENAME TO "shared_plans_owner_type_owner_organization_team_id_updated__idx";

-- RenameIndex
ALTER INDEX "skill_collections_owner_type_owner_organization_id_updated_at_i" RENAME TO "skill_collections_owner_type_owner_organization_id_updated__idx";

-- RenameIndex
ALTER INDEX "skill_collections_owner_type_owner_organization_team_id_updated" RENAME TO "skill_collections_owner_type_owner_organization_team_id_upd_idx";
