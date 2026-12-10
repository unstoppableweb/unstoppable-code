-- CAN-9846: a Slack follow-up shows its pending mark only once its turn has
-- decided to reply. The reply worker adds the mark then, and records it here
-- first so a redelivery never adds it twice. Additive only: null on every
-- existing row, and a writer from before this never sets it.

-- AlterTable
ALTER TABLE "channel_dispatches" ADD COLUMN     "pending_marked_at" TIMESTAMPTZ(3);
