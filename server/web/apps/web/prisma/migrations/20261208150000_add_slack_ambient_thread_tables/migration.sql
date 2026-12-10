-- CAN-9801: what the Slack ambient agent needs to follow a whole thread it
-- replied in. Additive only.
--
-- - `channel_events` and `channel_dispatches` gain `owner_id` (and the event
--   `owner_realm`): the person whose agent handles an ambient message, whose
--   conversation and tab it belongs to. Null on every existing row and on
--   every mention, follow-up and DM, where the sender is the owner.
-- - `channel_message_claims` holds each message's claim, one per channel,
--   realm, conversation and message id, so at most one agent handles it. It
--   cascades with the event that holds it.
-- - `channel_threads` holds, for a thread an agent is in, the latest human
--   message the ingress saw and the thread-wide stop on ambient replies. The
--   events sweeper prunes it with the events.
--
-- The new columns are nullable and nothing is backfilled, so pods on the
-- previous build keep working under a rolling deploy (they never write an
-- ambient row), and a rollback leaves harmless columns and unused tables.
-- The new tables are empty, so their indexes are built without
-- CONCURRENTLY. `channel_dispatches_ambient_reserved_idx` is a hand-authored
-- partial index (`WHERE source = 'ambient'`) for the ambient hourly limit
-- counts, which run under the per-channel reply lock. It indexes no existing
-- row, since none is ambient, and is built with plain `CREATE INDEX` like
-- every index-adding migration here (`prisma migrate deploy` runs each
-- migration in a transaction); `channel_dispatches` is pruned to its
-- retention window, so the brief build lock is small.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `channel_events` and `channel_dispatches` are not members of
-- `datastream_publication`, and the two new tables hold only Slack ids and
-- are not added to it, so no manual-migrations or infrastructure Datastream
-- change is required.
-- AlterTable
ALTER TABLE "channel_events" ADD COLUMN     "owner_id" VARCHAR(128),
ADD COLUMN     "owner_realm" VARCHAR(128);

-- AlterTable
ALTER TABLE "channel_dispatches" ADD COLUMN     "owner_id" VARCHAR(128);

-- CreateTable
CREATE TABLE "channel_message_claims" (
    "id" BIGSERIAL NOT NULL,
    "channel_event_id" BIGINT NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "message_id" VARCHAR(128) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "owner_id" VARCHAR(128) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_message_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_threads" (
    "id" BIGSERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128) NOT NULL,
    "last_human_message_id" VARCHAR(128),
    "ambient_stopped_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_threads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "channel_message_claims_channel_event_id_key" ON "channel_message_claims"("channel_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_message_claims_channel_realm_conversation_id_messag_key" ON "channel_message_claims"("channel", "realm", "conversation_id", "message_id");

-- CreateIndex
CREATE INDEX "channel_threads_updated_at_idx" ON "channel_threads"("updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_threads_channel_realm_conversation_id_thread_id_key" ON "channel_threads"("channel", "realm", "conversation_id", "thread_id");

-- AddForeignKey
ALTER TABLE "channel_message_claims" ADD CONSTRAINT "channel_message_claims_channel_event_id_fkey" FOREIGN KEY ("channel_event_id") REFERENCES "channel_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "channel_dispatches_ambient_reserved_idx" ON "channel_dispatches"("channel", "realm", "conversation_id", "final_reserved_at") WHERE "source" = 'ambient';
