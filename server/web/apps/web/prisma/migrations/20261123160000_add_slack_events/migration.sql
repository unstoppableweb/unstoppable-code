-- One row per Slack `app_mention` received by `POST /api/v1/slack/events`
-- (CAN-7605): the Slack team, app and event id (the dedupe key), the channel,
-- sender and message timestamps, the message text as an envelope-encrypted
-- secret, and the publish state the sweeper recovers from. Additive: one new
-- table; old code never reads it, so this is safe under a rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_events` holds envelope-encrypted message text and Slack user ids. It
-- is not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "slack_events" (
    "id" BIGSERIAL NOT NULL,
    "team_id" VARCHAR(32) NOT NULL,
    "app_id" VARCHAR(32) NOT NULL,
    "event_id" VARCHAR(32) NOT NULL,
    "event_type" VARCHAR(64) NOT NULL,
    "event_time" TIMESTAMP(3) NOT NULL,
    "channel_id" VARCHAR(32) NOT NULL,
    "sender_user_id" VARCHAR(32) NOT NULL,
    "message_ts" VARCHAR(32) NOT NULL,
    "thread_ts" VARCHAR(32) NOT NULL,
    "text_enc" TEXT,
    "key_version" VARCHAR(16),
    "published_at" TIMESTAMP(3),
    "publish_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_publish_attempt_at" TIMESTAMP(3),
    "abandoned_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "slack_events_team_id_app_id_event_id_key" ON "slack_events"("team_id", "app_id", "event_id");

-- CreateIndex
CREATE INDEX "slack_events_published_at_abandoned_at_created_at_idx" ON "slack_events"("published_at", "abandoned_at", "created_at");

-- CreateIndex
CREATE INDEX "slack_events_created_at_idx" ON "slack_events"("created_at");
