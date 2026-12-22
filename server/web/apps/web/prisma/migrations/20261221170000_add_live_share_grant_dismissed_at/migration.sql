-- Live share "Remove from sidebar" (CAN-10738). A viewer can take a share
-- out of their own "Shared with you" list (core.liveShare.sharedWithMe.dismiss)
-- without touching the owner's grant. core.liveShare.sharedWithMe.list leaves
-- a dismissed grant out; the owner adding the same person again clears it,
-- so the share comes back. Written with raw updates that leave updated_at
-- alone. Other shared-container grants never set it.
--
-- Authorization state: shared_container_grants stays outside
-- datastream_publication.
--
-- Rollback: a code revert leaves the column unused, and every dismissed share
-- is listed again; drop it to remove it.

ALTER TABLE "shared_container_grants" ADD COLUMN "dismissed_at" TIMESTAMP(3);
