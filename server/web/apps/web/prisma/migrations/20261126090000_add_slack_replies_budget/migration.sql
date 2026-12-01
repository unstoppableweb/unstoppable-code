-- Slack thread context (CAN-7749): the workspace's shared
-- `conversations.replies` budget. A thread read claims it for 60 seconds in
-- one statement; the reply read-back and the greeting dedupe push it later
-- after their own calls. Additive and nullable with no backfill, so pods on
-- the old build keep working under a rolling deploy, and a rollback leaves a
-- harmless column.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_bot_installs` holds encrypted bot tokens and is not a member of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "slack_bot_installs" ADD COLUMN     "replies_available_at" TIMESTAMPTZ(3);
