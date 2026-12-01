-- CAN-6492: a user's Stop all delegates on a cloud chat fences the chat's new
-- delegates while it runs (`src/lib/cloud/cloud-managed-delegation.ts`). The
-- pass holds a short lease on the parent chat row and clears it when done;
-- a delegate's claim refuses while the lease is live. Additive: existing rows
-- have no fence.
--
-- PUBLICATION REVIEW: `cloud_chats` is not a member of
-- `datastream_publication`, so no manual-migrations change is required.

ALTER TABLE "cloud_chats" ADD COLUMN "delegation_stop_all_until" TIMESTAMP(3);
