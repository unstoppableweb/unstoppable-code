-- CAN-6236, CAN-6237: organization defaults for skills, plugins, agents and
-- pipelines, and each organization project's own additions and switch-offs.
-- Both are additive; a missing row or a null setup reads as no defaults and
-- no change, so no backfill is needed. Neither table is in a Datastream
-- publication.
CREATE TABLE "organization_capability_defaults" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER NOT NULL,
    "items" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "updated_by_user_id" INTEGER,

    CONSTRAINT "organization_capability_defaults_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "organization_capability_defaults_external_id_key" ON "organization_capability_defaults"("external_id");
CREATE UNIQUE INDEX "organization_capability_defaults_organization_id_key" ON "organization_capability_defaults"("organization_id");

ALTER TABLE "organization_capability_defaults" ADD CONSTRAINT "organization_capability_defaults_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tracked_workspaces" ADD COLUMN "capability_setup" JSONB;
ALTER TABLE "tracked_workspaces" ADD COLUMN "capability_setup_revision" INTEGER NOT NULL DEFAULT 0;
