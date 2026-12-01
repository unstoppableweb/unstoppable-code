-- Cloud worktrees (REG-3022). Additive only: four new enums, the
-- cloud_worktrees and cloud_worktree_repositories tables, and two nullable
-- cloud_chats columns (cloud_worktree_id, bound_core_sandbox_id) with no
-- default, so no existing row is rewritten or rebound. Nothing is backfilled.
-- cloud_worktrees and cloud_worktree_repositories are operational
-- provisioning, lifecycle and Core-cleanup state with no credential column;
-- like the other cloud_* tables they intentionally remain outside
-- datastream_publication and the external Datastream configuration, so no
-- manual publication migration is required.
--
-- cloud_worktree_repositories.cloud_workspace_repository_id is the one
-- hand-authored constraint: ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
-- which Prisma cannot express (it ignores deferrability, so this is not schema
-- drift; same convention as the partial indexes noted in schema.prisma).
-- PostgreSQL runs an ON DELETE CASCADE as its own inner statement and checks
-- a non-deferred NO ACTION/RESTRICT key at the end of that statement, so the
-- cascade into cloud_workspace_repositories would trip on the worktree
-- repository rows before the cascade through cloud_worktrees removes them.
-- Deferred to commit, deleting a workspace (or its account or user) cascades
-- through both tables, while a direct delete of a workspace repository that a
-- worktree still uses is still refused.

-- CreateEnum
CREATE TYPE "CloudWorktreeState" AS ENUM ('CREATING', 'READY', 'FAILED', 'ARCHIVING', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "CloudWorktreeArchiveStep" AS ENUM ('FENCED', 'CHECKPOINTING', 'CHECKPOINT_BLOCKED', 'TEARDOWN', 'STOPPING');

-- CreateEnum
CREATE TYPE "CloudWorktreeCheckoutKind" AS ENUM ('NEW_BRANCH');

-- CreateEnum
CREATE TYPE "CloudWorktreeCheckoutState" AS ENUM ('PENDING', 'READY', 'FAILED', 'MISSING');

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "bound_core_sandbox_id" TEXT,
ADD COLUMN     "cloud_worktree_id" INTEGER;

-- CreateTable
CREATE TABLE "cloud_worktrees" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "cloud_workspace_id" INTEGER NOT NULL,
    "label" VARCHAR(256),
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "state" "CloudWorktreeState" NOT NULL DEFAULT 'CREATING',
    "state_error_code" VARCHAR(64),
    "state_error_message" TEXT,
    "create_request" JSONB NOT NULL,
    "create_request_hash" VARCHAR(64) NOT NULL,
    "root_chat_external_id" UUID NOT NULL,
    "provisioning_progress" JSONB,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "execution_claims" JSONB,
    "git_core_session_id" TEXT,
    "retired_core_session_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "provisioning_spec" JSONB NOT NULL,
    "provisioning_spec_hash" VARCHAR(64) NOT NULL,
    "provisioning_spec_version" INTEGER NOT NULL DEFAULT 1,
    "core_sandbox_template_id" UUID NOT NULL,
    "sandbox_template_revision" INTEGER NOT NULL,
    "core_sandbox_id" TEXT,
    "sandbox_revision" INTEGER NOT NULL DEFAULT 1,
    "retired_core_sandbox_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sandbox_minted_at" TIMESTAMP(3),
    "sandbox_mint_history" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "core_provisioning_claims" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "last_provider_session_id" TEXT,
    "sandbox_recovery_needed_at" TIMESTAMP(3),
    "sandbox_recovery_error_code" VARCHAR(64),
    "archive_attempt" INTEGER NOT NULL DEFAULT 0,
    "archive_step" "CloudWorktreeArchiveStep",
    "archive_progress" JSONB,
    "job_lease_token" UUID,
    "job_lease_expires_at" TIMESTAMP(3),
    "recovery_progress" JSONB,
    "lifecycle_revision" INTEGER NOT NULL DEFAULT 0,
    "archived_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "purged_at" TIMESTAMP(3),
    "core_purged_at" TIMESTAMP(3),
    "core_delete_requested_at" TIMESTAMP(3),
    "core_purge_next_attempt_at" TIMESTAMP(3),
    "core_purge_lease_expires_at" TIMESTAMP(3),
    "core_purge_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_activity_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_worktrees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_worktree_repositories" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "cloud_worktree_id" INTEGER NOT NULL,
    "cloud_workspace_repository_id" INTEGER NOT NULL,
    "core_mount_id" UUID NOT NULL,
    "core_repo_id" UUID,
    "checkout_kind" "CloudWorktreeCheckoutKind" NOT NULL,
    "branch_name" VARCHAR(255) NOT NULL,
    "base_branch" VARCHAR(255) NOT NULL,
    "base_sha" VARCHAR(64) NOT NULL,
    "head_sha" VARCHAR(64),
    "upstream_ref" VARCHAR(512),
    "branch_name_locked_reason" VARCHAR(32),
    "last_pull_request" JSONB,
    "checkout_state" "CloudWorktreeCheckoutState" NOT NULL DEFAULT 'PENDING',
    "checkout_error_code" VARCHAR(64),
    "checkout_error_message" TEXT,
    "last_checkpoint_receipt" JSONB,
    "last_archive_outcome" JSONB,
    "last_checkpoint_at" TIMESTAMP(3),
    "checkpoint_ref_cleanup" JSONB,
    "pending_branch_rename" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_worktree_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktrees_external_id_key" ON "cloud_worktrees"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktrees_root_chat_external_id_key" ON "cloud_worktrees"("root_chat_external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktrees_git_core_session_id_key" ON "cloud_worktrees"("git_core_session_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktrees_core_sandbox_id_key" ON "cloud_worktrees"("core_sandbox_id");

-- CreateIndex
CREATE INDEX "cloud_worktrees_cloud_workspace_id_created_at_idx" ON "cloud_worktrees"("cloud_workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "cloud_worktrees_trash_expiry_idx" ON "cloud_worktrees"("expires_at");

-- CreateIndex
CREATE INDEX "cloud_worktrees_core_purge_idx" ON "cloud_worktrees"("purged_at");

-- CreateIndex
CREATE INDEX "cloud_worktrees_core_purge_due_idx" ON "cloud_worktrees"("core_purge_next_attempt_at", "core_purge_lease_expires_at");

-- CreateIndex
CREATE INDEX "cloud_worktrees_archive_due_idx" ON "cloud_worktrees"("state", "job_lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktree_repositories_external_id_key" ON "cloud_worktree_repositories"("external_id");

-- CreateIndex
CREATE INDEX "cloud_worktree_repositories_cloud_workspace_repository_id_idx" ON "cloud_worktree_repositories"("cloud_workspace_repository_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktree_repositories_worktree_repository_key" ON "cloud_worktree_repositories"("cloud_worktree_id", "cloud_workspace_repository_id");

-- CreateIndex
CREATE INDEX "cloud_chats_cloud_worktree_id_idx" ON "cloud_chats"("cloud_worktree_id");

-- AddForeignKey
ALTER TABLE "cloud_worktrees" ADD CONSTRAINT "cloud_worktrees_cloud_workspace_id_fkey" FOREIGN KEY ("cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_repositories" ADD CONSTRAINT "cloud_worktree_repositories_cloud_worktree_id_fkey" FOREIGN KEY ("cloud_worktree_id") REFERENCES "cloud_worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_repositories" ADD CONSTRAINT "cloud_worktree_repositories_cloud_workspace_repository_id_fkey" FOREIGN KEY ("cloud_workspace_repository_id") REFERENCES "cloud_workspace_repositories"("id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "cloud_chats" ADD CONSTRAINT "cloud_chats_cloud_worktree_id_fkey" FOREIGN KEY ("cloud_worktree_id") REFERENCES "cloud_worktrees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
