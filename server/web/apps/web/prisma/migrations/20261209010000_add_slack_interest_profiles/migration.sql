-- CAN-9803: what an untagged Slack post on a topic relevant to a linked
-- person needs to reach that person's agent. Additive only.
--
-- - `channel_events` gains `owner_candidate_weights`: for a post on a topic
--   relevant to linked people, each candidate's match sum, beside
--   `owner_candidates`, which holds them ranked by it. Empty on every
--   existing row and on every other message. The constant default fills
--   existing rows without a rewrite.
-- - `channel_events` gains `owner_settled_at`: when the dispatch worker
--   settled a topic post's owner by the relevance competition, so a retry
--   keeps the winner without asking any computer again. Null on every
--   existing row and on every other message; adding a nullable column
--   without a default rewrites nothing.
-- - `channel_events_topic_triage_idx`, partial on topic posts, serves the
--   hourly topic triage bound. Hand-authored like
--   `channel_dispatches_ambient_reserved_idx`: Prisma's schema can't express
--   the predicate, so the schema declares it as a plain index. No existing
--   row is a topic post, so the index starts empty; it is built without
--   CONCURRENTLY, like every index-adding migration here, because
--   `prisma migrate deploy` runs each migration in a transaction.
-- - `channel_interest_profiles` holds one linked person's interest profile
--   per channel: derived terms only (project and repo names, open pull
--   request numbers and titles, assigned issue identifiers and titles, Bot
--   names and descriptions), envelope-encrypted, with an expiry. The Slack
--   event sweep deletes expired rows; deleting the account deletes its row.
--
-- Pods on the previous build never read or write any of it, so a rolling
-- deploy keeps working and a rollback leaves an unused column and an unused
-- table. The new table is empty, so its indexes are built without
-- CONCURRENTLY.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `channel_events` is not a member of `datastream_publication`, and the new
-- table holds only ciphertext, a count and timestamps and is not added to
-- it, so no manual-migrations or infrastructure Datastream change is
-- required.

-- AlterTable
ALTER TABLE "channel_events" ADD COLUMN     "owner_candidate_weights" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
ADD COLUMN     "owner_settled_at" TIMESTAMP(3);

-- CreateIndex (partial; see above)
CREATE INDEX "channel_events_topic_triage_idx" ON "channel_events"("channel", "realm", "created_at") WHERE "event_type" = 'topic';

-- CreateTable
CREATE TABLE "channel_interest_profiles" (
    "id" BIGSERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "user_id" INTEGER NOT NULL,
    "terms_enc" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL,
    "term_count" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_interest_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_interest_profiles_expires_at_idx" ON "channel_interest_profiles"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_interest_profiles_channel_user_id_key" ON "channel_interest_profiles"("channel", "user_id");

-- AddForeignKey
ALTER TABLE "channel_interest_profiles" ADD CONSTRAINT "channel_interest_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

