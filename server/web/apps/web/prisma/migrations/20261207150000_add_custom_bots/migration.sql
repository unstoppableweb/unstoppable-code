-- CreateEnum
CREATE TYPE "CustomBotOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- AlterEnum
ALTER TYPE "ShareEventEntityType" ADD VALUE 'BOT';

-- CreateTable
CREATE TABLE "custom_bots" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(200),
    "raw_bot" JSONB NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "CustomBotOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "shared_by_user_id" INTEGER,

    CONSTRAINT "custom_bots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_bot_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "pinned_bot" JSONB NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(200) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "install_count" INTEGER NOT NULL DEFAULT 0,
    "bot_id" INTEGER NOT NULL,
    "published_by_user_id" INTEGER,

    CONSTRAINT "custom_bot_public_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_bots_external_id_key" ON "custom_bots"("external_id");

-- CreateIndex
CREATE INDEX "custom_bots_created_by_user_id_updated_at_idx" ON "custom_bots"("created_by_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "custom_bots_shared_by_user_id_idx" ON "custom_bots"("shared_by_user_id");

-- CreateIndex
CREATE INDEX "custom_bots_owner_type_owner_user_id_updated_at_idx" ON "custom_bots"("owner_type", "owner_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "custom_bots_owner_type_owner_organization_team_id_updated_a_idx" ON "custom_bots"("owner_type", "owner_organization_team_id", "updated_at");

-- CreateIndex
CREATE INDEX "custom_bots_owner_type_owner_organization_id_updated_at_idx" ON "custom_bots"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "custom_bot_public_shares_external_id_key" ON "custom_bot_public_shares"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "custom_bot_public_shares_bot_id_key" ON "custom_bot_public_shares"("bot_id");

-- CreateIndex
CREATE INDEX "custom_bot_public_shares_published_by_user_id_idx" ON "custom_bot_public_shares"("published_by_user_id");

-- CreateIndex
CREATE INDEX "custom_bot_public_shares_pinned_name_idx" ON "custom_bot_public_shares"("pinned_name");

-- CreateIndex
CREATE INDEX "custom_bot_public_shares_popularity_idx" ON "custom_bot_public_shares"("view_count", "updated_at", "external_id");

-- AddForeignKey
ALTER TABLE "custom_bots" ADD CONSTRAINT "custom_bots_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bots" ADD CONSTRAINT "custom_bots_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bots" ADD CONSTRAINT "custom_bots_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bots" ADD CONSTRAINT "custom_bots_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bots" ADD CONSTRAINT "custom_bots_shared_by_user_id_fkey" FOREIGN KEY ("shared_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bot_public_shares" ADD CONSTRAINT "custom_bot_public_shares_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "custom_bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_bot_public_shares" ADD CONSTRAINT "custom_bot_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
