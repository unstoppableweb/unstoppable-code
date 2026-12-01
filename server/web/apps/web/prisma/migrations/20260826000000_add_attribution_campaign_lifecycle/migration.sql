-- Datastream: attribution_campaign_codes remains unpublished. Publishing the
-- catalog and page-visit FK columns requires separate publication and
-- infrastructure changes.

ALTER TABLE "attribution_campaign_codes"
ADD COLUMN "starts_at" TIMESTAMP(3),
ADD COLUMN "ends_at" TIMESTAMP(3),
ADD CONSTRAINT "attribution_campaign_codes_window_check"
CHECK ("starts_at" IS NULL OR "ends_at" IS NULL OR "starts_at" < "ends_at");
