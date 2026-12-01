-- CreateEnum
CREATE TYPE "CustomSkillOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "CustomSkillRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- CreateEnum
CREATE TYPE "SkillCollectionOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "SkillCollectionRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- CreateTable
CREATE TABLE "custom_skills" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(128) NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "raw_skill" TEXT NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "CustomSkillOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "custom_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_skill_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "CustomSkillRevisionAction" NOT NULL,
    "diff_patch" TEXT,
    "old_raw_skill_hash" VARCHAR(64),
    "new_raw_skill_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "skill_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "custom_skill_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_collections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(256) NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "raw_collection" TEXT NOT NULL,
    "skill_count" INTEGER NOT NULL DEFAULT 0,
    "plugin_count" INTEGER NOT NULL DEFAULT 0,
    "custom_skill_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "SkillCollectionOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "skill_collections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_collection_custom_skills" (
    "collection_id" INTEGER NOT NULL,
    "custom_skill_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_collection_custom_skills_pkey" PRIMARY KEY ("collection_id","custom_skill_id")
);

-- CreateTable
CREATE TABLE "skill_collection_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "SkillCollectionRevisionAction" NOT NULL,
    "diff_patch" TEXT,
    "old_raw_collection_hash" VARCHAR(64),
    "new_raw_collection_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "collection_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "skill_collection_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_skills_external_id_key" ON "custom_skills"("external_id");
CREATE INDEX "custom_skills_created_by_user_id_updated_at_idx" ON "custom_skills"("created_by_user_id", "updated_at");
CREATE INDEX "custom_skills_owner_type_owner_user_id_updated_at_idx" ON "custom_skills"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "custom_skills_owner_type_owner_organization_team_id_updated_at_idx" ON "custom_skills"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "custom_skills_owner_type_owner_organization_id_updated_at_idx" ON "custom_skills"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "custom_skill_revisions_external_id_key" ON "custom_skill_revisions"("external_id");
CREATE INDEX "custom_skill_revisions_skill_id_created_at_idx" ON "custom_skill_revisions"("skill_id", "created_at");
CREATE INDEX "custom_skill_revisions_saved_by_user_id_idx" ON "custom_skill_revisions"("saved_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "skill_collections_external_id_key" ON "skill_collections"("external_id");
CREATE INDEX "skill_collections_created_by_user_id_updated_at_idx" ON "skill_collections"("created_by_user_id", "updated_at");
CREATE INDEX "skill_collections_owner_type_owner_user_id_updated_at_idx" ON "skill_collections"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "skill_collections_owner_type_owner_organization_team_id_updated_at_idx" ON "skill_collections"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "skill_collections_owner_type_owner_organization_id_updated_at_idx" ON "skill_collections"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE INDEX "skill_collection_custom_skills_custom_skill_id_idx" ON "skill_collection_custom_skills"("custom_skill_id");

-- CreateIndex
CREATE UNIQUE INDEX "skill_collection_revisions_external_id_key" ON "skill_collection_revisions"("external_id");
CREATE INDEX "skill_collection_revisions_collection_id_created_at_idx" ON "skill_collection_revisions"("collection_id", "created_at");
CREATE INDEX "skill_collection_revisions_saved_by_user_id_idx" ON "skill_collection_revisions"("saved_by_user_id");

-- AddForeignKey
ALTER TABLE "custom_skills" ADD CONSTRAINT "custom_skills_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skills" ADD CONSTRAINT "custom_skills_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skills" ADD CONSTRAINT "custom_skills_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skills" ADD CONSTRAINT "custom_skills_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_skill_revisions" ADD CONSTRAINT "custom_skill_revisions_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "custom_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skill_revisions" ADD CONSTRAINT "custom_skill_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_collections" ADD CONSTRAINT "skill_collections_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collections" ADD CONSTRAINT "skill_collections_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collections" ADD CONSTRAINT "skill_collections_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collections" ADD CONSTRAINT "skill_collections_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_collection_custom_skills" ADD CONSTRAINT "skill_collection_custom_skills_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "skill_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collection_custom_skills" ADD CONSTRAINT "skill_collection_custom_skills_custom_skill_id_fkey" FOREIGN KEY ("custom_skill_id") REFERENCES "custom_skills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_collection_revisions" ADD CONSTRAINT "skill_collection_revisions_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "skill_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collection_revisions" ADD CONSTRAINT "skill_collection_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
