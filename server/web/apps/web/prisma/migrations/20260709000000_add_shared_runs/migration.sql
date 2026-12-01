-- CreateEnum
CREATE TYPE "SharedRunOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateTable
CREATE TABLE "shared_runs" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_local_run_id" VARCHAR(128) NOT NULL,
    "workspace_local_id" VARCHAR(128) NOT NULL,
    "worktree_local_id" VARCHAR(128) NOT NULL,
    "client_chat_id" VARCHAR(128) NOT NULL,
    "title" VARCHAR(256) NOT NULL,
    "summary" TEXT,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "cache_read_input_tokens" BIGINT NOT NULL DEFAULT 0,
    "cache_creation_input_tokens" BIGINT NOT NULL DEFAULT 0,
    "total_cost_usd" DECIMAL(12,6),
    "tool_use_count" INTEGER NOT NULL DEFAULT 0,
    "turn_count" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER,
    "provider" VARCHAR(64) NOT NULL,
    "model" VARCHAR(256),
    "status" VARCHAR(32) NOT NULL,
    "encrypted_diff" TEXT,
    "key_version" VARCHAR(32),
    "content_hash" VARCHAR(64),
    "turn_range_start_client_turn_id" VARCHAR(128),
    "turn_range_end_client_turn_id" VARCHAR(128),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worktree_id" INTEGER NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "SharedRunOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "shared_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_runs_external_id_key" ON "shared_runs"("external_id");
CREATE INDEX "shared_runs_created_by_user_id_updated_at_idx" ON "shared_runs"("created_by_user_id", "updated_at");
CREATE INDEX "shared_runs_owner_type_owner_user_id_updated_at_idx" ON "shared_runs"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "shared_runs_owner_type_owner_organization_team_id_updated_at_idx" ON "shared_runs"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "shared_runs_owner_type_owner_organization_id_updated_at_idx" ON "shared_runs"("owner_type", "owner_organization_id", "updated_at");
CREATE UNIQUE INDEX "shared_runs_created_by_user_id_client_local_run_id_key" ON "shared_runs"("created_by_user_id", "client_local_run_id");

-- AddForeignKey
ALTER TABLE "shared_runs" ADD CONSTRAINT "shared_runs_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_runs" ADD CONSTRAINT "shared_runs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_runs" ADD CONSTRAINT "shared_runs_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_runs" ADD CONSTRAINT "shared_runs_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_runs" ADD CONSTRAINT "shared_runs_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
