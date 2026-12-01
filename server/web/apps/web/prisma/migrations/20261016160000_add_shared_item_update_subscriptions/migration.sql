-- CreateEnum
CREATE TYPE "SharedItemKind" AS ENUM ('SKILL', 'PIPELINE', 'AUTOMATION', 'COLLECTION', 'AGENT', 'WORKSPACE_TEMPLATE');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "install_update_emails_enabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "shared_item_update_subscriptions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "item_kind" "SharedItemKind" NOT NULL,
    "skill_id" INTEGER,
    "pipeline_id" INTEGER,
    "automation_id" INTEGER,
    "collection_id" INTEGER,
    "agent_id" INTEGER,
    "workspace_template_share_id" INTEGER,
    "installed_content_hash" VARCHAR(256) NOT NULL,
    "last_notified_content_hash" VARCHAR(256),
    "muted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_item_update_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_item_installs" (
    "id" SERIAL NOT NULL,
    "subscription_id" INTEGER NOT NULL,
    "source_key" VARCHAR(128) NOT NULL,
    "remote_id" UUID,
    "cloud_workspace_id" INTEGER,
    "content_hash" VARCHAR(256),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_item_installs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_external_id_key" ON "shared_item_update_subscriptions"("external_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_skill_id_idx" ON "shared_item_update_subscriptions"("skill_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_pipeline_id_idx" ON "shared_item_update_subscriptions"("pipeline_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_automation_id_idx" ON "shared_item_update_subscriptions"("automation_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_collection_id_idx" ON "shared_item_update_subscriptions"("collection_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_agent_id_idx" ON "shared_item_update_subscriptions"("agent_id");

-- CreateIndex
CREATE INDEX "shared_item_update_subscriptions_workspace_template_share_i_idx" ON "shared_item_update_subscriptions"("workspace_template_share_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_skill_id_key" ON "shared_item_update_subscriptions"("user_id", "skill_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_pipeline_id_key" ON "shared_item_update_subscriptions"("user_id", "pipeline_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_automation_id_key" ON "shared_item_update_subscriptions"("user_id", "automation_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_collection_id_key" ON "shared_item_update_subscriptions"("user_id", "collection_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_agent_id_key" ON "shared_item_update_subscriptions"("user_id", "agent_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_update_subscriptions_user_id_workspace_template_key" ON "shared_item_update_subscriptions"("user_id", "workspace_template_share_id");

-- CreateIndex
CREATE INDEX "shared_item_installs_cloud_workspace_id_idx" ON "shared_item_installs"("cloud_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_item_installs_subscription_id_source_key_key" ON "shared_item_installs"("subscription_id", "source_key");

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "custom_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "skill_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "custom_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_workspace_template_share__fkey" FOREIGN KEY ("workspace_template_share_id") REFERENCES "workspace_template_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_installs" ADD CONSTRAINT "shared_item_installs_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "shared_item_update_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_item_installs" ADD CONSTRAINT "shared_item_installs_cloud_workspace_id_fkey" FOREIGN KEY ("cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Exactly one item FK is set, and it is the one named by item_kind.
-- Postgres unique constraints ignore NULLs and Prisma cannot express CHECK
-- constraints, so this is hand-added.
ALTER TABLE "shared_item_update_subscriptions" ADD CONSTRAINT "shared_item_update_subscriptions_one_item_check" CHECK (
    num_nonnulls("skill_id", "pipeline_id", "automation_id", "collection_id", "agent_id", "workspace_template_share_id") = 1
    AND CASE "item_kind"
        WHEN 'SKILL' THEN "skill_id" IS NOT NULL
        WHEN 'PIPELINE' THEN "pipeline_id" IS NOT NULL
        WHEN 'AUTOMATION' THEN "automation_id" IS NOT NULL
        WHEN 'COLLECTION' THEN "collection_id" IS NOT NULL
        WHEN 'AGENT' THEN "agent_id" IS NOT NULL
        WHEN 'WORKSPACE_TEMPLATE' THEN "workspace_template_share_id" IS NOT NULL
    END
);
