-- CreateTable
CREATE TABLE "public_profiles" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "username" VARCHAR(40) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "bio" TEXT,
    "links" JSONB,
    "show_cost" BOOLEAN NOT NULL DEFAULT true,
    "show_heatmap" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" INTEGER NOT NULL,
    CONSTRAINT "public_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "public_profiles_external_id_key" ON "public_profiles"("external_id");
CREATE UNIQUE INDEX "public_profiles_username_key" ON "public_profiles"("username");
CREATE UNIQUE INDEX "public_profiles_user_id_key" ON "public_profiles"("user_id");

-- Belt-and-suspenders case-insensitive uniqueness. App code always writes the
-- canonical lowercase form (validatePublicUsername); this functional index makes
-- a bypassed normalization a constraint violation instead of a duplicate handle.
-- Not representable in schema.prisma (functional index) - SQL only, like the
-- repo's partial "WHERE in migration.sql" indexes.
CREATE UNIQUE INDEX "public_profiles_username_lower_key" ON "public_profiles"(lower("username"));

-- AddForeignKey
ALTER TABLE "public_profiles" ADD CONSTRAINT "public_profiles_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cross-org (created_by_user_id-keyed) rollup indexes for the public profile.
-- Composites supersede the bare hasIngestActivity probes on transcript_turns /
-- plans / pipeline_runs, so the bare indexes are dropped in the same transaction
-- (no unindexed window; prisma migrate deploy wraps each migration).
DROP INDEX "transcript_turns_created_by_user_id_idx";
CREATE INDEX "transcript_turns_created_by_user_id_started_at_idx" ON "transcript_turns"("created_by_user_id", "started_at");
DROP INDEX "plans_created_by_user_id_idx";
CREATE INDEX "plans_created_by_user_id_created_at_idx" ON "plans"("created_by_user_id", "created_at");
DROP INDEX "pipeline_runs_created_by_user_id_idx";
CREATE INDEX "pipeline_runs_created_by_user_id_completed_at_idx" ON "pipeline_runs"("created_by_user_id", "completed_at");
CREATE INDEX "wt_pr_created_by_opened_idx" ON "worktree_pull_requests"("created_by_user_id", "opened_at");
CREATE INDEX "wt_pr_created_by_merged_idx" ON "worktree_pull_requests"("created_by_user_id", "merged_at");
CREATE INDEX "wt_created_by_created_idx" ON "worktrees"("created_by_user_id", "created_at");
