-- Slack thread follow-ups (CAN-7832): which kind of message each
-- `slack_mention_dispatches` row sent (`mention` or `follow_up`), the stop
-- that closes a conversation's follow-up window, and an index for the ✋ stop
-- lookup by the reply it reacted to. Additive: the new columns are nullable
-- or defaulted, so pods on the old build keep working under a rolling deploy
-- (their raw INSERT doesn't name `source`, and they only write mentions), and
-- a rollback leaves harmless columns. The index is built without
-- CONCURRENTLY; the table holds 7 days of rows, so the write lock is brief.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_mention_dispatches` holds Slack user, channel and message ids and is
-- not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "slack_mention_dispatches" ADD COLUMN     "follow_ups_stopped_at" TIMESTAMPTZ(3),
ADD COLUMN     "source" VARCHAR(16) NOT NULL DEFAULT 'mention';

-- CreateIndex
CREATE INDEX "slack_mention_dispatches_team_id_channel_id_final_message_t_idx" ON "slack_mention_dispatches"("team_id", "channel_id", "final_message_ts");
