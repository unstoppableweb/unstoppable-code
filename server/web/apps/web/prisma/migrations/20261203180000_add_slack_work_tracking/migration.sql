-- Slack work tracking: after an acknowledgment that handed work to a task and
-- armed a watcher, the reply worker follows the work until it ends (at most
-- 72 hours). The acknowledgment becomes a status card the worker edits in
-- place, and each watcher-started update turn is recorded once in
-- `slack_dispatch_updates`, claimed by its message ID (unique per tab, as
-- `result_message_id` is, so two rows never process one turn).
-- `tracking_state` marks a tracked row (`active`, `done`, `stopped`,
-- `expired`, `superseded`); the wake columns let the desktop's push and the
-- worker's backstop schedule the next run on the database clock. No row
-- stores Slack or transcript text.
-- Additive: every new column is nullable or defaulted, and no data is
-- backfilled, so pods on the old build keep working under a rolling deploy
-- (they finish a tracked row as `replied` after its acknowledgment, posting
-- nothing twice), and a rollback leaves harmless columns and an unused table.
-- The index on `slack_mention_dispatches` is built without CONCURRENTLY; the
-- table holds 7 days of rows, all with null tracking columns, so the write
-- lock is brief.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_mention_dispatches` and the new `slack_dispatch_updates` hold Slack
-- user, channel and message ids and are not members of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "slack_mention_dispatches" ADD COLUMN     "tracking_card_edited_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_checked_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_post_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tracking_started_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_state" VARCHAR(16),
ADD COLUMN     "tracking_wake_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_woken_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "slack_dispatch_updates" (
    "id" BIGSERIAL NOT NULL,
    "slack_mention_dispatch_id" BIGINT NOT NULL,
    "chat_id" VARCHAR(64) NOT NULL,
    "message_id" VARCHAR(64) NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" VARCHAR(16),
    "status_kind" VARCHAR(16),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "reserved_at" TIMESTAMPTZ(3),
    "posted_at" TIMESTAMPTZ(3),
    "message_ts" VARCHAR(32),
    "card_edited_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_dispatch_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "slack_dispatch_updates_message_ts_idx" ON "slack_dispatch_updates"("message_ts");

-- CreateIndex
CREATE UNIQUE INDEX "slack_dispatch_updates_chat_id_message_id_key" ON "slack_dispatch_updates"("chat_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "slack_dispatch_updates_slack_mention_dispatch_id_seq_key" ON "slack_dispatch_updates"("slack_mention_dispatch_id", "seq");

-- CreateIndex
CREATE INDEX "slack_mention_dispatches_tracking_state_tracking_checked_at_idx" ON "slack_mention_dispatches"("tracking_state", "tracking_checked_at");

-- AddForeignKey
ALTER TABLE "slack_dispatch_updates" ADD CONSTRAINT "slack_dispatch_updates_slack_mention_dispatch_id_fkey" FOREIGN KEY ("slack_mention_dispatch_id") REFERENCES "slack_mention_dispatches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

