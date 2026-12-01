-- Per-user curated plugin install events (API-2153 follow-up).
--
-- Answers "how many unique users installed plugin X":
--   SELECT curated_plugin_key, COUNT(DISTINCT actor_user_id)
--   FROM curated_plugin_events WHERE event_type = 'INSTALLED'
--   GROUP BY curated_plugin_key;
--
-- Desktop sync materializes every curated plugin on every client, so a content
-- fetch says nothing about intent. Only an explicit user install does, and that
-- is what this table records.
--
-- Datastream: new table, added to `datastream_publication` in whole-table mode
-- by the paired manual migration
-- `20260813_add_curated_plugin_events_to_datastream_publication`.
--
-- `profile_role`, `recommendation_scope`, and `was_recommended` are attribution
-- snapshots resolved server-side at write time, not by later join. The inputs
-- are mutable (a user changes role; an admin retargets a plugin), so a join
-- would silently rewrite history. Snapshotting also keeps this table
-- self-sufficient downstream, so `user_onboarding_profiles` stays unpublished
-- exactly as `20260810120000_add_role_based_plugin_recommendations` intended.

-- CreateEnum
CREATE TYPE "CuratedPluginEventType" AS ENUM ('INSTALLED', 'UNINSTALLED');

-- CreateTable
CREATE TABLE "curated_plugin_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_event_id" UUID NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "event_type" "CuratedPluginEventType" NOT NULL,
    "curated_plugin_key" VARCHAR(64) NOT NULL,
    "curated_plugin_id" INTEGER,
    "actor_user_id" INTEGER,
    "brand_id" INTEGER,
    "profile_role" "ProfileRole",
    "recommendation_scope" "RecommendationScope",
    "was_recommended" BOOLEAN NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_plugin_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "curated_plugin_events_external_id_key" ON "curated_plugin_events"("external_id");

-- CreateIndex
-- Idempotency: desktop retries collapse onto one row instead of inflating the
-- unique-user counts this table exists to produce.
CREATE UNIQUE INDEX "curated_plugin_events_client_event_id_key" ON "curated_plugin_events"("client_event_id");

-- CreateIndex
-- Index names are truncated to Postgres's 63-char identifier limit, matching
-- the names Prisma generates. Do not "correct" the spelling of `occurre_idx`.
CREATE INDEX "curated_plugin_events_curated_plugin_key_event_type_occurre_idx" ON "curated_plugin_events"("curated_plugin_key", "event_type", "occurred_at");

-- CreateIndex
CREATE INDEX "curated_plugin_events_recommendation_scope_occurred_at_idx" ON "curated_plugin_events"("recommendation_scope", "occurred_at");

-- CreateIndex
CREATE INDEX "curated_plugin_events_profile_role_occurred_at_idx" ON "curated_plugin_events"("profile_role", "occurred_at");

-- CreateIndex
CREATE INDEX "curated_plugin_events_actor_user_id_idx" ON "curated_plugin_events"("actor_user_id");

-- CreateIndex
CREATE INDEX "curated_plugin_events_curated_plugin_id_idx" ON "curated_plugin_events"("curated_plugin_id");

-- CreateIndex
CREATE INDEX "curated_plugin_events_brand_id_idx" ON "curated_plugin_events"("brand_id");

-- AddForeignKey
-- SetNull, not Cascade: the event outlives the catalog row it references, and
-- `curated_plugin_key` remains as the durable identifier.
ALTER TABLE "curated_plugin_events" ADD CONSTRAINT "curated_plugin_events_curated_plugin_id_fkey" FOREIGN KEY ("curated_plugin_id") REFERENCES "curated_plugins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
-- SetNull so deleting a user anonymizes their events rather than destroying the
-- rows, matching `share_events`.
ALTER TABLE "curated_plugin_events" ADD CONSTRAINT "curated_plugin_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "curated_plugin_events" ADD CONSTRAINT "curated_plugin_events_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;
