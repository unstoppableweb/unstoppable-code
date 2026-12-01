-- CreateEnum
CREATE TYPE "SharedPlanOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "SharedPlanRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- CreateTable
CREATE TABLE "shared_plans" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_local_plan_id" VARCHAR(128) NOT NULL,
    "workspace_local_id" VARCHAR(128) NOT NULL,
    "worktree_local_id" VARCHAR(128) NOT NULL,
    "title" VARCHAR(256) NOT NULL,
    "content" TEXT NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "diagrams" JSONB,
    "diagrams_hash" VARCHAR(64) NOT NULL,
    "repositories_json" JSONB NOT NULL,
    "source" VARCHAR(64) NOT NULL,
    "review_status" VARCHAR(32) NOT NULL,
    "local_revision_number" INTEGER NOT NULL,
    "remote_revision_number" INTEGER NOT NULL DEFAULT 1,
    "snapshot_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "SharedPlanOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "shared_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_plan_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "SharedPlanRevisionAction" NOT NULL,
    "remote_revision_number" INTEGER NOT NULL,
    "local_revision_number" INTEGER NOT NULL,
    "title" VARCHAR(256) NOT NULL,
    "content" TEXT NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "diagrams" JSONB,
    "diagrams_hash" VARCHAR(64) NOT NULL,
    "snapshot_hash" VARCHAR(64) NOT NULL,
    "repositories_json" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "plan_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "shared_plan_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_plans_external_id_key" ON "shared_plans"("external_id");
CREATE UNIQUE INDEX "shared_plans_created_by_user_id_client_local_plan_id_key" ON "shared_plans"("created_by_user_id", "client_local_plan_id");
CREATE INDEX "shared_plans_created_by_user_id_updated_at_idx" ON "shared_plans"("created_by_user_id", "updated_at");
CREATE INDEX "shared_plans_owner_type_owner_user_id_updated_at_idx" ON "shared_plans"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "shared_plans_owner_type_owner_organization_team_id_updated_at_idx" ON "shared_plans"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "shared_plans_owner_type_owner_organization_id_updated_at_idx" ON "shared_plans"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_plan_revisions_external_id_key" ON "shared_plan_revisions"("external_id");
CREATE INDEX "shared_plan_revisions_plan_id_created_at_idx" ON "shared_plan_revisions"("plan_id", "created_at");
CREATE INDEX "shared_plan_revisions_saved_by_user_id_idx" ON "shared_plan_revisions"("saved_by_user_id");

-- AddForeignKey
ALTER TABLE "shared_plans" ADD CONSTRAINT "shared_plans_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plans" ADD CONSTRAINT "shared_plans_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plans" ADD CONSTRAINT "shared_plans_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plans" ADD CONSTRAINT "shared_plans_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_plan_revisions" ADD CONSTRAINT "shared_plan_revisions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "shared_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plan_revisions" ADD CONSTRAINT "shared_plan_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
