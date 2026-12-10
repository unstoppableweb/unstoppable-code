-- CAN-9835: a Slack post's own sender writing again in its thread never
-- counts as someone answering it. Additive only.
--
-- - `channel_threads` gains `last_human_sender_id` and
--   `last_human_sender_message_id`, who sent which message (the sender of
--   `last_human_message_id` while the two ids match), and
--   `last_other_human_message_id`, the latest human message from anyone
--   else. Together they tell, for any sender, whether someone other than
--   them wrote after a message. Only Slack ids, no text. All three are null
--   on every existing row, and a writer from before this moves
--   `last_human_message_id` alone: either way the latest's sender reads as
--   someone else, as every message did before.

-- AlterTable
ALTER TABLE "channel_threads" ADD COLUMN     "last_human_sender_id" VARCHAR(128),
ADD COLUMN     "last_human_sender_message_id" VARCHAR(128),
ADD COLUMN     "last_other_human_message_id" VARCHAR(128);
