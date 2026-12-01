-- The Slack mention dispatch worker (CAN-7607): the sender's team and
-- Enterprise Grid id captured at ingress, the dispatch claim and outcome on
-- `slack_events`, the mapping from a dispatched event to the computer and tab
-- it went to (`slack_mention_dispatches`, read by the reply worker, CAN-7608),
-- and the once-per-day setup notice per Slack sender (`slack_setup_notices`).
-- Additive: nullable or defaulted columns and two new tables, so pods on the
-- old build keep working under a rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_events`, `slack_mention_dispatches` and `slack_setup_notices` hold
-- Slack user, channel and message ids. None is a member of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "slack_events" ADD COLUMN     "dispatch_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "dispatch_claim_token" UUID,
ADD COLUMN     "dispatch_claimed_at" TIMESTAMP(3),
ADD COLUMN     "dispatch_completed_at" TIMESTAMP(3),
ADD COLUMN     "dispatch_outcome" VARCHAR(48),
ADD COLUMN     "dispatch_send_started_at" TIMESTAMP(3),
ADD COLUMN     "enterprise_id" VARCHAR(32),
ADD COLUMN     "sender_team_id" VARCHAR(32),
ADD COLUMN     "status_posted_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "slack_mention_dispatches" (
    "id" BIGSERIAL NOT NULL,
    "slack_event_id" BIGINT NOT NULL,
    "team_id" VARCHAR(32) NOT NULL,
    "app_id" VARCHAR(32) NOT NULL,
    "event_id" VARCHAR(32) NOT NULL,
    "channel_id" VARCHAR(32) NOT NULL,
    "thread_ts" VARCHAR(32) NOT NULL,
    "message_ts" VARCHAR(32) NOT NULL,
    "sender_user_id" VARCHAR(32) NOT NULL,
    "user_id" INTEGER NOT NULL,
    "slack_account_link_id" INTEGER NOT NULL,
    "remote_id" UUID NOT NULL,
    "relay_device_id" VARCHAR(128) NOT NULL,
    "chat_id" VARCHAR(64) NOT NULL,
    "user_message_id" VARCHAR(64) NOT NULL,
    "worktree_id" VARCHAR(256),
    "delivery" VARCHAR(16),
    "sent_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_mention_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "slack_setup_notices" (
    "id" SERIAL NOT NULL,
    "team_id" VARCHAR(32) NOT NULL,
    "app_id" VARCHAR(32) NOT NULL,
    "slack_user_id" VARCHAR(32) NOT NULL,
    "last_sent_at" TIMESTAMPTZ(3) NOT NULL,
    "last_reason" VARCHAR(48) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_setup_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "slack_mention_dispatches_slack_event_id_key" ON "slack_mention_dispatches"("slack_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "slack_mention_dispatches_user_message_id_key" ON "slack_mention_dispatches"("user_message_id");

-- CreateIndex
CREATE INDEX "slack_mention_dispatches_team_id_channel_id_thread_ts_sende_idx" ON "slack_mention_dispatches"("team_id", "channel_id", "thread_ts", "sender_user_id");

-- CreateIndex
CREATE INDEX "slack_mention_dispatches_user_id_chat_id_sent_at_idx" ON "slack_mention_dispatches"("user_id", "chat_id", "sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "slack_mention_dispatches_team_id_app_id_event_id_key" ON "slack_mention_dispatches"("team_id", "app_id", "event_id");

-- CreateIndex
CREATE INDEX "slack_setup_notices_last_sent_at_idx" ON "slack_setup_notices"("last_sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "slack_setup_notices_team_id_app_id_slack_user_id_key" ON "slack_setup_notices"("team_id", "app_id", "slack_user_id");

-- AddForeignKey
ALTER TABLE "slack_mention_dispatches" ADD CONSTRAINT "slack_mention_dispatches_slack_event_id_fkey" FOREIGN KEY ("slack_event_id") REFERENCES "slack_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_mention_dispatches" ADD CONSTRAINT "slack_mention_dispatches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

