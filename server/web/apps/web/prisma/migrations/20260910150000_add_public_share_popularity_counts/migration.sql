-- Add denormalized public-share counters and backfill them from share_events.
--
-- Datastream review, 2026-09-10: custom_skill_public_shares,
-- custom_agent_public_shares, and workspace_template_shares are whole-table
-- publications. pipeline_public_shares and shared_plugin_public_shares are
-- intentionally unpublished. No affected table uses an explicit publication
-- column list, so this additive change needs no manual publication migration.

ALTER TABLE "custom_skill_public_shares"
ADD COLUMN "view_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "install_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "pipeline_public_shares"
ADD COLUMN "view_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "install_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "shared_plugin_public_shares"
ADD COLUMN "view_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "install_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "custom_agent_public_shares"
ADD COLUMN "view_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "install_count" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "workspace_template_shares"
ADD COLUMN "view_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "install_count" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "custom_skill_public_shares_popularity_idx"
ON "custom_skill_public_shares"("view_count", "updated_at", "external_id");

CREATE INDEX "pipeline_public_shares_popularity_idx"
ON "pipeline_public_shares"("view_count", "updated_at", "external_id");

CREATE INDEX "shared_plugin_public_shares_popularity_idx"
ON "shared_plugin_public_shares"("view_count", "updated_at", "external_id");

CREATE INDEX "custom_agent_public_shares_popularity_idx"
ON "custom_agent_public_shares"("view_count", "updated_at", "external_id");

CREATE INDEX "workspace_template_shares_popularity_idx"
ON "workspace_template_shares"("view_count", "updated_at", "external_id");

UPDATE "custom_skill_public_shares" AS target
SET "view_count" = aggregate."views",
    "install_count" = aggregate."installs"
FROM "custom_skills" AS skill
JOIN (
  SELECT "entity_external_id",
         (count(*) FILTER (WHERE "event_type" = 'VIEWED'))::integer AS "views",
         (count(*) FILTER (WHERE "event_type" = 'INSTALLED'))::integer AS "installs"
  FROM "share_events"
  WHERE "entity_type" = 'SKILL' AND "audience" = 'PUBLIC'
  GROUP BY "entity_external_id"
) AS aggregate ON aggregate."entity_external_id" = skill."external_id"
WHERE target."skill_id" = skill."id";

UPDATE "pipeline_public_shares" AS target
SET "view_count" = aggregate."views",
    "install_count" = aggregate."installs"
FROM "pipelines" AS pipeline
JOIN (
  SELECT "entity_external_id",
         (count(*) FILTER (WHERE "event_type" = 'VIEWED'))::integer AS "views",
         (count(*) FILTER (WHERE "event_type" = 'INSTALLED'))::integer AS "installs"
  FROM "share_events"
  WHERE "entity_type" = 'PIPELINE' AND "audience" = 'PUBLIC'
  GROUP BY "entity_external_id"
) AS aggregate ON aggregate."entity_external_id" = pipeline."external_id"
WHERE target."pipeline_id" = pipeline."id";

UPDATE "shared_plugin_public_shares" AS target
SET "view_count" = aggregate."views",
    "install_count" = aggregate."installs"
FROM "shared_plugins" AS plugin
JOIN (
  SELECT "entity_external_id",
         (count(*) FILTER (WHERE "event_type" = 'VIEWED'))::integer AS "views",
         (count(*) FILTER (WHERE "event_type" = 'INSTALLED'))::integer AS "installs"
  FROM "share_events"
  WHERE "entity_type" = 'PLUGIN' AND "audience" = 'PUBLIC'
  GROUP BY "entity_external_id"
) AS aggregate ON aggregate."entity_external_id" = plugin."external_id"
WHERE target."shared_plugin_id" = plugin."id";

UPDATE "custom_agent_public_shares" AS target
SET "view_count" = aggregate."views",
    "install_count" = aggregate."installs"
FROM (
  SELECT "entity_external_id",
         (count(*) FILTER (WHERE "event_type" = 'VIEWED'))::integer AS "views",
         (count(*) FILTER (WHERE "event_type" = 'INSTALLED'))::integer AS "installs"
  FROM "share_events"
  WHERE "entity_type" = 'AGENT' AND "audience" = 'PUBLIC'
  GROUP BY "entity_external_id"
) AS aggregate
WHERE target."external_id" = aggregate."entity_external_id";

UPDATE "workspace_template_shares" AS target
SET "view_count" = aggregate."views",
    "install_count" = aggregate."installs"
FROM (
  SELECT "entity_external_id",
         (count(*) FILTER (WHERE "event_type" = 'VIEWED'))::integer AS "views",
         (count(*) FILTER (WHERE "event_type" = 'INSTALLED'))::integer AS "installs"
  FROM "share_events"
  WHERE "entity_type" = 'WORKSPACE_TEMPLATE' AND "audience" = 'PUBLIC'
  GROUP BY "entity_external_id"
) AS aggregate
WHERE target."external_id" = aggregate."entity_external_id";
