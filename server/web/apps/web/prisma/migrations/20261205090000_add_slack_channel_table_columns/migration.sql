-- CAN-9008: what Slack needs on the channel-neutral tables before it writes
-- them beside its own `slack_*` tables (dual-write, backfill, then a
-- flag-gated read switch). Additive only: new nullable or defaulted columns,
-- one new table and new indexes on the `channel_*` tables. Every existing
-- table, column, index and constraint keeps its name and definition, and no
-- `slack_*` table is touched.
--
-- - `channel_dispatches` gains Slack's work tracking columns (CAN-8985), and
--   `channel_dispatch_updates` holds each tracked update, as
--   `slack_dispatch_updates` does; `message_ref` is its posted message's id.
-- - `channel_link_attempts` gains the three columns Sign in with Slack pins
--   on its attempt (`brand`, `frontend_origin`, `redirect_uri`). Slack's
--   desktop connect intents become attempts with `flow` `connect_intent`.
-- - `channel_account_links_channel_user_idx` serves Slack's sender lookup,
--   which spans install workspaces.
--
-- Every column is nullable or defaulted and nothing is backfilled here, so
-- pods on the previous build keep working under a rolling deploy, and a
-- rollback leaves harmless columns, an unused table and unused indexes. The
-- indexes are built without CONCURRENTLY: the tables hold only the new
-- channels' rows so far (Slack's arrive with the backfill), so the write
-- lock is brief.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `channel_dispatches`, `channel_link_attempts` and `channel_account_links`
-- are not members of `datastream_publication`, and the new
-- `channel_dispatch_updates` holds chat and message ids and is not added to
-- it, so no manual-migrations or infrastructure Datastream change is
-- required.

-- AlterTable
ALTER TABLE "channel_dispatches" ADD COLUMN     "tracking_card_edited_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_checked_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_post_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tracking_started_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_state" VARCHAR(16),
ADD COLUMN     "tracking_wake_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "tracking_woken_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "channel_link_attempts" ADD COLUMN     "brand" VARCHAR(20),
ADD COLUMN     "frontend_origin" VARCHAR(2048),
ADD COLUMN     "redirect_uri" VARCHAR(2048);

-- CreateTable
CREATE TABLE "channel_dispatch_updates" (
    "id" BIGSERIAL NOT NULL,
    "channel_dispatch_id" BIGINT NOT NULL,
    "chat_id" VARCHAR(64) NOT NULL,
    "message_id" VARCHAR(64) NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" VARCHAR(16),
    "status_kind" VARCHAR(16),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "reserved_at" TIMESTAMPTZ(3),
    "posted_at" TIMESTAMPTZ(3),
    "message_ref" VARCHAR(128),
    "card_edited_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_dispatch_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_dispatch_updates_message_ref_idx" ON "channel_dispatch_updates"("message_ref");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatch_updates_chat_id_message_id_key" ON "channel_dispatch_updates"("chat_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatch_updates_channel_dispatch_id_seq_key" ON "channel_dispatch_updates"("channel_dispatch_id", "seq");

-- CreateIndex
CREATE INDEX "channel_account_links_channel_user_idx" ON "channel_account_links"("channel", "external_user_id");

-- CreateIndex
CREATE INDEX "channel_dispatches_tracking_state_tracking_checked_at_idx" ON "channel_dispatches"("tracking_state", "tracking_checked_at");

-- AddForeignKey
ALTER TABLE "channel_dispatch_updates" ADD CONSTRAINT "channel_dispatch_updates_channel_dispatch_id_fkey" FOREIGN KEY ("channel_dispatch_id") REFERENCES "channel_dispatches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
