-- Slack results after an acknowledgment: when the Orchestrator acknowledges
-- long work in the thread and arms a completion watcher, the reply worker
-- keeps the row open and posts the answer of the turn that watcher starts.
-- `result_expected_at` marks such a row, `result_message_id` names the
-- watcher-fired message it claimed (unique per tab, so two rows never post
-- the same result) and the kind/reserved/posted columns are its one
-- replay-safe post, whose first reserved kind sticks as the final slot's does.
-- `result_message_ts` is the posted result's Slack ts, so a ✋ on the result
-- stops follow-ups as a ✋ on the reply does, through its own index.
-- Additive: every column is nullable, so pods on the old build keep working
-- under a rolling deploy (they finish the row after the acknowledgment,
-- posting no result), and a rollback leaves harmless columns. The indexes
-- are built without CONCURRENTLY; the table holds 7 days of rows, and every
-- existing row has null result columns, so the write lock is brief.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_mention_dispatches` holds Slack user, channel and message ids and is
-- not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "slack_mention_dispatches" ADD COLUMN     "result_expected_at" TIMESTAMPTZ(3),
ADD COLUMN     "result_kind" VARCHAR(24),
ADD COLUMN     "result_message_id" VARCHAR(64),
ADD COLUMN     "result_message_ts" VARCHAR(32),
ADD COLUMN     "result_posted_at" TIMESTAMPTZ(3),
ADD COLUMN     "result_reserved_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "slack_mention_dispatches_team_id_channel_id_result_message__idx" ON "slack_mention_dispatches"("team_id", "channel_id", "result_message_ts");

-- CreateIndex
CREATE UNIQUE INDEX "slack_mention_dispatches_chat_id_result_message_id_key" ON "slack_mention_dispatches"("chat_id", "result_message_id");
