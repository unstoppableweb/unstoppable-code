-- Live share identity (CAN-10562). A grant is accepted when its person first
-- opens the share (core.liveShare.sharedWithMe.open; a relay token alone
-- never counts). Only an accepted grant's display name, avatar and
-- outside-organization flag reach the share's owner and its other viewers, so
-- adding an email never tells the owner the address has an account. Written
-- once, with a raw update that leaves updated_at alone. Other shared-container
-- grants never set it.
--
-- Authorization state: shared_container_grants stays outside
-- datastream_publication.
--
-- Rollback: a code revert leaves the column unused; drop it to remove it.

ALTER TABLE "shared_container_grants" ADD COLUMN "accepted_at" TIMESTAMP(3);
