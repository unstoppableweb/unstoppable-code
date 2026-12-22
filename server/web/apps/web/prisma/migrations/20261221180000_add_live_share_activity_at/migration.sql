-- Live share activity (CAN-10740). The owner's computer reports activity in a
-- shared entry (core.liveShare.share.touch): a chat turn, a message or a new
-- chat. The web records its own time, at most once every 10 seconds per share,
-- with a raw update that leaves updated_at alone. Viewers read it in
-- "Shared with you" to mark the entry unread. Other shared containers never
-- set it.
--
-- shared_containers remains intentionally excluded from datastream_publication.
--
-- Rollback: a code revert leaves the column unused; drop it to remove it.

ALTER TABLE "shared_containers" ADD COLUMN "activity_at" TIMESTAMP(3);
