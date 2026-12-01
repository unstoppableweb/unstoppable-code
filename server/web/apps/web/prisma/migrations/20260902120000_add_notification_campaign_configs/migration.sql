-- 20260902120000_add_notification_campaign_configs
-- Hub-authored activation notification campaign config, one published document
-- per brand (CAN-2765). Replaces the desktop engine's compiled campaign table
-- at runtime so timing and copy change without a desktop release.
--
-- The document is stored whole in a JSONB column rather than decomposed into
-- campaign/variant tables. It is read, validated, and applied as a unit by
-- `parseServedCampaignConfig`; a half-applied config would schedule OS
-- notifications from a state no author reviewed. Its shape is owned by
-- `@canopy/protocol/notification-campaigns`, so evolving the contract does not
-- require a migration here.
--
-- `brand_id` is UNIQUE rather than indexed-only: a brand has at most one
-- config document, and enforcing that in the database makes publish an atomic
-- upsert instead of a read-modify-write two writers could race.
--
-- NOT added to `datastream_publication`. This is low-volume authoring config,
-- and campaign outcomes are desktop telemetry that never reaches Postgres, so
-- replicating it joins to nothing. Publishing it later remains forward-only:
-- a dated `_add_` manual migration plus the paired infrastructure change.
CREATE TABLE "notification_campaign_configs" (
    "id" SERIAL NOT NULL,
    "brand_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "revision" VARCHAR(128) NOT NULL,
    "config" JSONB NOT NULL,
    "published_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_campaign_configs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "notification_campaign_configs_brand_id_key"
  ON "notification_campaign_configs"("brand_id");

ALTER TABLE "notification_campaign_configs"
  ADD CONSTRAINT "notification_campaign_configs_brand_id_fkey"
  FOREIGN KEY ("brand_id") REFERENCES "brands"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
