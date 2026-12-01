-- CAN-2964 curated Blueprint metadata and workspace seed settings.
-- Datastream review: workspace_template_shares is published whole-table, so
-- `curated` is included automatically. cloud_workspaces is deliberately not
-- part of datastream_publication on this branch, so its additive columns need
-- no publication migration. External Datastream configuration must still be
-- assessed before consumers rely on the new workspace fields.

ALTER TABLE "workspace_template_shares"
ADD COLUMN "curated" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "cloud_workspaces"
ADD COLUMN "seeded_from_blueprint_external_id" UUID,
ADD COLUMN "starter_prompts" JSONB;

CREATE INDEX "workspace_template_shares_curated_updated_at_external_id_idx"
ON "workspace_template_shares"("curated", "updated_at", "external_id");

CREATE INDEX "cloud_workspaces_blueprint_seed_idx"
ON "cloud_workspaces"("account_id", "seeded_from_blueprint_external_id");
