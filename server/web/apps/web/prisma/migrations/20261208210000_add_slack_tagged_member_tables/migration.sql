-- CAN-9802: what a Slack post that tags a linked person needs to reach that
-- person's agent. Additive only.
--
-- - `channel_events` gains `owner_candidates`: for a message that tags
--   people, the tagged linked people in the order the message names them.
--   The dispatch worker gives the message to the first one who is a member
--   of the conversation. Empty on every existing row and on every other
--   message. The constant default fills existing rows without a rewrite.
-- - `channel_member_lists` holds, per channel, realm and conversation, when
--   the dispatch worker last fetched the member list whole, when a member
--   last left, when a fill last failed, the running fill's lease and when
--   someone it didn't know joined;
--   `channel_members` holds each person in a list, keyed on the list and the
--   person's id: whether they are a member, and the app's time of the latest
--   membership event applied to them. Only ids. They are pruned with the
--   events.
--
-- Pods on the previous build never read or write any of it, so a rolling
-- deploy keeps working and a rollback leaves an unused column and two empty
-- tables. The new tables are empty, so their indexes are built without
-- CONCURRENTLY.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `channel_events` is not a member of `datastream_publication`, and the two
-- new tables hold only Slack ids and are not added to it, so no
-- manual-migrations or infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "channel_events" ADD COLUMN     "owner_candidates" VARCHAR(128)[] DEFAULT ARRAY[]::VARCHAR(128)[];

-- CreateTable
CREATE TABLE "channel_member_lists" (
    "id" BIGSERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "fetched_at" TIMESTAMPTZ(3),
    "changed_at" TIMESTAMPTZ(3),
    "fill_failed_at" TIMESTAMPTZ(3),
    "fill_started_at" TIMESTAMPTZ(3),
    "invalidated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_member_lists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_members" (
    "id" BIGSERIAL NOT NULL,
    "list_id" BIGINT NOT NULL,
    "member_id" VARCHAR(128) NOT NULL,
    "is_member" BOOLEAN NOT NULL DEFAULT true,
    "event_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_member_lists_updated_at_idx" ON "channel_member_lists"("updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_member_lists_channel_realm_conversation_id_key" ON "channel_member_lists"("channel", "realm", "conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_members_list_id_member_id_key" ON "channel_members"("list_id", "member_id");

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "channel_member_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

