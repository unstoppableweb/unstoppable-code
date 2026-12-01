-- The Slack reply worker (CAN-7608): its claim, its replay-safe final and
-- approval post slots, the stored `Retry-After` and its terminal outcome on
-- `slack_mention_dispatches`. Additive: every column is nullable or
-- defaulted, so pods on the old build keep working under a rolling deploy,
-- and a worker rollback leaves harmless columns. No reply text is stored.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_mention_dispatches` holds Slack user, channel and message ids and is
-- not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "slack_mention_dispatches" ADD COLUMN     "approval_posted_at" TIMESTAMPTZ(3),
ADD COLUMN     "approval_reserved_at" TIMESTAMPTZ(3),
ADD COLUMN     "final_kind" VARCHAR(24),
ADD COLUMN     "final_message_ts" VARCHAR(32),
ADD COLUMN     "final_posted_at" TIMESTAMPTZ(3),
ADD COLUMN     "final_reserved_at" TIMESTAMPTZ(3),
ADD COLUMN     "reply_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reply_claim_token" UUID,
ADD COLUMN     "reply_claimed_at" TIMESTAMPTZ(3),
ADD COLUMN     "reply_completed_at" TIMESTAMPTZ(3),
ADD COLUMN     "reply_outcome" VARCHAR(48),
ADD COLUMN     "slack_retry_at" TIMESTAMPTZ(3);
