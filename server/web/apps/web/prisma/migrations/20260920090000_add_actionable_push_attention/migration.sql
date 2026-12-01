-- CreateEnum
CREATE TYPE "ChatAttentionStateValue" AS ENUM ('NEEDS_INPUT', 'BLOCKED', 'CLEAR');

-- CreateEnum
CREATE TYPE "ChatAttentionReason" AS ENUM ('TOOL_APPROVAL', 'ASK_USER', 'PLAN_REVIEW', 'PIPELINE_INPUT', 'USAGE_LIMIT', 'AUTH_REQUIRED', 'ERROR');

-- AlterTable
ALTER TABLE "push_notification_logs"
ADD COLUMN "category" VARCHAR(32),
ADD COLUMN "client_worktree_id" VARCHAR(128),
ADD COLUMN "client_chat_id" VARCHAR(128);

-- AlterTable. Private USER rows have an unscoped client id that is safe to
-- backfill. Existing TEAM/ORGANIZATION client ids are already target-scoped,
-- so they remain ineligible until a current client supplies the producer id.
ALTER TABLE "worktrees"
ADD COLUMN "user_active_at" TIMESTAMP(3),
ADD COLUMN "source_client_local_id" VARCHAR(128);
UPDATE "worktrees"
SET "source_client_local_id" = "client_local_id"
WHERE "owner_type" = 'USER';

-- CreateTable
CREATE TABLE "chat_attention_states" (
    "id" SERIAL NOT NULL,
    "client_chat_id" VARCHAR(128) NOT NULL,
    "state" "ChatAttentionStateValue" NOT NULL,
    "reason" "ChatAttentionReason" NOT NULL,
    "since" TIMESTAMP(3) NOT NULL,
    "notified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "chat_attention_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
DROP INDEX "push_notification_logs_user_id_idx";
CREATE INDEX "push_log_chat_category_created_idx" ON "push_notification_logs"("user_id", "client_worktree_id", "client_chat_id", "category", "created_at");
CREATE INDEX "push_log_user_created_idx" ON "push_notification_logs"("user_id", "created_at");
CREATE INDEX "push_log_retention_idx" ON "push_notification_logs"("created_at", "id");
CREATE UNIQUE INDEX "chat_attention_states_worktree_id_client_chat_id_key" ON "chat_attention_states"("worktree_id", "client_chat_id");
CREATE INDEX "attention_owner_user_updated_idx" ON "chat_attention_states"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "attention_owner_team_updated_idx" ON "chat_attention_states"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "attention_owner_org_updated_idx" ON "chat_attention_states"("owner_type", "owner_organization_id", "updated_at");

-- The global sweep uses only successful terminal chat turns with no pipeline
-- attribution. Keeping the predicate in SQL avoids bloating this index with
-- unrelated telemetry while Prisma retains the named index in its schema.
CREATE INDEX "tt_completed_push_sweep_idx" ON "transcript_turns"("completed_at", "id")
WHERE "status" = 'SUCCESS'
  AND "client_chat_id" IS NOT NULL
  AND "client_pipeline_execution_id" IS NULL
  AND "event_type" IN ('WORKTREE_CHAT', 'STANDALONE_CHAT');

-- AddForeignKey
ALTER TABLE "chat_attention_states" ADD CONSTRAINT "chat_attention_states_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_attention_states" ADD CONSTRAINT "chat_attention_states_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_attention_states" ADD CONSTRAINT "chat_attention_states_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_attention_states" ADD CONSTRAINT "chat_attention_states_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_attention_states" ADD CONSTRAINT "chat_attention_states_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
