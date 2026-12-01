-- CreateEnum
CREATE TYPE "ProfileArtifactKind" AS ENUM ('SKILL', 'RUN', 'PLAN', 'PIPELINE');

-- CreateTable
CREATE TABLE "profile_published_artifacts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" "ProfileArtifactKind" NOT NULL,
    "user_id" INTEGER NOT NULL,
    "custom_skill_public_share_id" INTEGER,
    "shared_run_id" INTEGER,
    "shared_plan_id" INTEGER,
    "pipeline_id" INTEGER,
    "pinned_title" VARCHAR(256) NOT NULL DEFAULT '',
    "pinned_summary" TEXT NOT NULL DEFAULT '',
    "pinned_content" TEXT NOT NULL DEFAULT '',
    "pinned_run_rollup" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "profile_published_artifacts_pkey" PRIMARY KEY ("id"),
    -- Exactly one source FK is set, matching the row's kind (Prisma cannot
    -- express this; the service also validates kind/FK).
    CONSTRAINT "profile_published_artifacts_kind_source_check" CHECK (
      ("kind" = 'SKILL'    AND "custom_skill_public_share_id" IS NOT NULL AND "shared_run_id" IS NULL AND "shared_plan_id" IS NULL AND "pipeline_id" IS NULL) OR
      ("kind" = 'RUN'      AND "shared_run_id" IS NOT NULL AND "custom_skill_public_share_id" IS NULL AND "shared_plan_id" IS NULL AND "pipeline_id" IS NULL) OR
      ("kind" = 'PLAN'     AND "shared_plan_id" IS NOT NULL AND "custom_skill_public_share_id" IS NULL AND "shared_run_id" IS NULL AND "pipeline_id" IS NULL) OR
      ("kind" = 'PIPELINE' AND "pipeline_id" IS NOT NULL AND "custom_skill_public_share_id" IS NULL AND "shared_run_id" IS NULL AND "shared_plan_id" IS NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "profile_published_artifacts_external_id_key" ON "profile_published_artifacts"("external_id");
CREATE UNIQUE INDEX "profile_published_artifacts_custom_skill_public_share_id_key" ON "profile_published_artifacts"("custom_skill_public_share_id");
CREATE UNIQUE INDEX "profile_published_artifacts_shared_run_id_key" ON "profile_published_artifacts"("shared_run_id");
CREATE UNIQUE INDEX "profile_published_artifacts_shared_plan_id_key" ON "profile_published_artifacts"("shared_plan_id");
CREATE UNIQUE INDEX "profile_published_artifacts_pipeline_id_key" ON "profile_published_artifacts"("pipeline_id");
CREATE INDEX "profile_published_artifacts_user_id_created_at_idx" ON "profile_published_artifacts"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "profile_published_artifacts" ADD CONSTRAINT "profile_published_artifacts_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_published_artifacts" ADD CONSTRAINT "profile_published_artifacts_custom_skill_public_share_id_fkey"
  FOREIGN KEY ("custom_skill_public_share_id") REFERENCES "custom_skill_public_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_published_artifacts" ADD CONSTRAINT "profile_published_artifacts_shared_run_id_fkey"
  FOREIGN KEY ("shared_run_id") REFERENCES "shared_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_published_artifacts" ADD CONSTRAINT "profile_published_artifacts_shared_plan_id_fkey"
  FOREIGN KEY ("shared_plan_id") REFERENCES "shared_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_published_artifacts" ADD CONSTRAINT "profile_published_artifacts_pipeline_id_fkey"
  FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
