-- Team-shared automations (CAN-1581): the shared snapshot table, its revision
-- history, and the share-event ledger extensions.
--
-- Datastream: `automations` and `automation_revisions` are added to
-- `datastream_publication` by the paired manual migration
-- `20260818_add_automations_to_datastream_publication`. `share_events` is
-- intentionally absent from the publication, so its additive column and enum
-- values require no manual publication or external Datastream change.

-- CreateEnum
CREATE TYPE "AutomationOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "AutomationRevisionAction" AS ENUM ('CREATE', 'UPDATE');

-- CreateTable
CREATE TABLE "automations" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(200) NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "raw_automation" JSONB NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "trigger_kind" VARCHAR(20) NOT NULL,
    "action_type" VARCHAR(40) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER NOT NULL,
    "owner_type" "AutomationOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "referenced_pipeline_id" INTEGER,
    "saved_from_automation_id" INTEGER,
    "saved_from_content_hash" VARCHAR(64),

    CONSTRAINT "automations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "action" "AutomationRevisionAction" NOT NULL,
    "diff_patch" TEXT,
    "old_automation_hash" VARCHAR(64),
    "new_automation_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "automation_id" INTEGER NOT NULL,
    "saved_by_user_id" INTEGER,

    CONSTRAINT "automation_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "automations_external_id_key" ON "automations"("external_id");
CREATE INDEX "automations_created_by_user_id_updated_at_idx" ON "automations"("created_by_user_id", "updated_at");
CREATE INDEX "automations_owner_type_owner_user_id_updated_at_idx" ON "automations"("owner_type", "owner_user_id", "updated_at");
CREATE INDEX "automations_owner_type_owner_organization_team_id_updated_a_idx" ON "automations"("owner_type", "owner_organization_team_id", "updated_at");
CREATE INDEX "automations_owner_type_owner_organization_id_updated_at_idx" ON "automations"("owner_type", "owner_organization_id", "updated_at");
CREATE INDEX "automations_referenced_pipeline_id_idx" ON "automations"("referenced_pipeline_id");
CREATE INDEX "automations_saved_from_automation_id_idx" ON "automations"("saved_from_automation_id");
CREATE UNIQUE INDEX "automations_saved_copy_identity_key" ON "automations"("owner_user_id", "saved_from_automation_id", "saved_from_content_hash");

-- CreateIndex
CREATE UNIQUE INDEX "automation_revisions_external_id_key" ON "automation_revisions"("external_id");
CREATE INDEX "automation_revisions_automation_id_created_at_idx" ON "automation_revisions"("automation_id", "created_at");
CREATE INDEX "automation_revisions_saved_by_user_id_idx" ON "automation_revisions"("saved_by_user_id");

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automations" ADD CONSTRAINT "automations_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automations" ADD CONSTRAINT "automations_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automations" ADD CONSTRAINT "automations_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automations" ADD CONSTRAINT "automations_referenced_pipeline_id_fkey" FOREIGN KEY ("referenced_pipeline_id") REFERENCES "pipelines"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "automations" ADD CONSTRAINT "automations_saved_from_automation_id_fkey" FOREIGN KEY ("saved_from_automation_id") REFERENCES "automations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "automation_revisions" ADD CONSTRAINT "automation_revisions_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automation_revisions" ADD CONSTRAINT "automation_revisions_saved_by_user_id_fkey" FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Share-event ledger extensions: the AUTOMATION entity, the desktop-reported
-- funnel stages, and the scoped-share audiences (nothing recorded team-scope
-- events before CAN-1581).
ALTER TYPE "ShareEventEntityType" ADD VALUE 'AUTOMATION';
ALTER TYPE "ShareEventType" ADD VALUE 'INSTALLED';
ALTER TYPE "ShareEventType" ADD VALUE 'ENABLED';
ALTER TYPE "ShareEventType" ADD VALUE 'SUCCEEDED';
ALTER TYPE "ShareEventAudience" ADD VALUE 'TEAM';
ALTER TYPE "ShareEventAudience" ADD VALUE 'ORGANIZATION';

ALTER TABLE "share_events"
ADD COLUMN "automation_id" INTEGER;

CREATE INDEX "share_events_automation_id_idx"
ON "share_events"("automation_id");

ALTER TABLE "share_events"
ADD CONSTRAINT "share_events_automation_id_fkey"
FOREIGN KEY ("automation_id") REFERENCES "automations"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
