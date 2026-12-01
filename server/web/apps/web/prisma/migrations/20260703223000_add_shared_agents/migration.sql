-- CreateEnum
CREATE TYPE "CustomAgentOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "CustomAgentRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- CreateTable
CREATE TABLE "custom_agents" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(200) NOT NULL,
    "model_id" VARCHAR(200) NOT NULL,
    "base_model" VARCHAR(200) NOT NULL,
    "raw_agent" JSONB NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "CustomAgentOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "custom_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_agent_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "CustomAgentRevisionAction" NOT NULL,
    "diff_patch" TEXT,
    "old_agent_hash" VARCHAR(64),
    "new_agent_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "agent_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "custom_agent_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_agents_external_id_key" ON "custom_agents"("external_id");
CREATE INDEX "custom_agents_created_by_user_id_updated_at_idx" ON "custom_agents"("created_by_user_id", "updated_at");
CREATE INDEX "custom_agents_owner_type_owner_user_id_updated_at_idx" ON "custom_agents"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "custom_agents_owner_type_owner_organization_team_id_updated_at_idx" ON "custom_agents"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "custom_agents_owner_type_owner_organization_id_updated_at_idx" ON "custom_agents"("owner_type", "owner_organization_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "custom_agent_revisions_external_id_key" ON "custom_agent_revisions"("external_id");
CREATE INDEX "custom_agent_revisions_agent_id_created_at_idx" ON "custom_agent_revisions"("agent_id", "created_at");
CREATE INDEX "custom_agent_revisions_saved_by_user_id_idx" ON "custom_agent_revisions"("saved_by_user_id");

-- AddForeignKey
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agent_revisions" ADD CONSTRAINT "custom_agent_revisions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "custom_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agent_revisions" ADD CONSTRAINT "custom_agent_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
