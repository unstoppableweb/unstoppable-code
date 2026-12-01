-- CreateEnum
CREATE TYPE "PipelineOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "PipelineRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- RenameTable
ALTER TABLE "api_keys" RENAME TO "user_api_keys";

-- RenameIndexes
ALTER INDEX "api_keys_external_id_key" RENAME TO "user_api_keys_external_id_key";
ALTER INDEX "api_keys_token_hash_key" RENAME TO "user_api_keys_token_hash_key";
ALTER INDEX "api_keys_user_id_idx" RENAME TO "user_api_keys_user_id_idx";

-- RenameConstraint
ALTER TABLE "user_api_keys" RENAME CONSTRAINT "api_keys_pkey" TO "user_api_keys_pkey";
ALTER TABLE "user_api_keys" RENAME CONSTRAINT "api_keys_user_id_fkey" TO "user_api_keys_user_id_fkey";

-- CreateTable
CREATE TABLE "organizations" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_teams" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER NOT NULL,

    CONSTRAINT "organization_teams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_users" (
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_users_pkey" PRIMARY KEY ("organization_id","user_id")
);

-- CreateTable
CREATE TABLE "organization_team_users" (
    "organization_team_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_team_users_pkey" PRIMARY KEY ("organization_team_id","user_id")
);

-- CreateTable
CREATE TABLE "pipeline_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "action" "PipelineRevisionAction" NOT NULL,
    "diff_patch" TEXT NOT NULL,
    "old_raw_pipeline_hash" VARCHAR(64) NOT NULL,
    "new_raw_pipeline_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pipeline_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "pipeline_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_external_id_key" ON "organizations"("external_id");

-- CreateIndex
CREATE INDEX "organizations_name_idx" ON "organizations"("name");

-- CreateIndex
CREATE UNIQUE INDEX "organization_teams_external_id_key" ON "organization_teams"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_teams_organization_id_name_key" ON "organization_teams"("organization_id", "name");

-- CreateIndex
CREATE INDEX "organization_teams_organization_id_idx" ON "organization_teams"("organization_id");

-- CreateIndex
CREATE INDEX "organization_teams_name_idx" ON "organization_teams"("name");

-- CreateIndex
CREATE INDEX "organization_users_user_id_idx" ON "organization_users"("user_id");

-- CreateIndex
CREATE INDEX "organization_team_users_user_id_idx" ON "organization_team_users"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "pipeline_revisions_external_id_key" ON "pipeline_revisions"("external_id");

-- CreateIndex
CREATE INDEX "pipeline_revisions_pipeline_id_created_at_idx" ON "pipeline_revisions"("pipeline_id", "created_at");

-- CreateIndex
CREATE INDEX "pipeline_revisions_saved_by_user_id_idx" ON "pipeline_revisions"("saved_by_user_id");

-- AddForeignKey
ALTER TABLE "organization_teams" ADD CONSTRAINT "organization_teams_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_users" ADD CONSTRAINT "organization_users_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_users" ADD CONSTRAINT "organization_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_team_users" ADD CONSTRAINT "organization_team_users_organization_team_id_fkey" FOREIGN KEY ("organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_team_users" ADD CONSTRAINT "organization_team_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_revisions" ADD CONSTRAINT "pipeline_revisions_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_revisions" ADD CONSTRAINT "pipeline_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "pipelines"
  ADD COLUMN "owner_type" "PipelineOwnerType" NOT NULL DEFAULT 'USER',
  ADD COLUMN "owner_user_id" INTEGER,
  ADD COLUMN "owner_organization_team_id" INTEGER,
  ADD COLUMN "owner_organization_id" INTEGER;

-- Backfill existing pipelines as private user-owned rows.
UPDATE "pipelines"
SET "owner_user_id" = "created_by_user_id"
WHERE "owner_type" = 'USER' AND "owner_user_id" IS NULL;

-- CreateIndex
CREATE INDEX "pipelines_owner_type_owner_user_id_idx" ON "pipelines"("owner_type", "owner_user_id");

-- CreateIndex
CREATE INDEX "pipelines_owner_type_owner_organization_team_id_idx" ON "pipelines"("owner_type", "owner_organization_team_id");

-- CreateIndex
CREATE INDEX "pipelines_owner_type_owner_organization_id_idx" ON "pipelines"("owner_type", "owner_organization_id");

-- AddForeignKey
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddConstraint
ALTER TABLE "pipelines"
ADD CONSTRAINT "pipelines_owner_exactly_one_check"
CHECK (
  ("owner_type" = 'USER' AND "owner_user_id" IS NOT NULL AND "owner_organization_team_id" IS NULL AND "owner_organization_id" IS NULL)
  OR
  ("owner_type" = 'TEAM' AND "owner_user_id" IS NULL AND "owner_organization_team_id" IS NOT NULL AND "owner_organization_id" IS NULL)
  OR
  ("owner_type" = 'ORGANIZATION' AND "owner_user_id" IS NULL AND "owner_organization_team_id" IS NULL AND "owner_organization_id" IS NOT NULL)
);
