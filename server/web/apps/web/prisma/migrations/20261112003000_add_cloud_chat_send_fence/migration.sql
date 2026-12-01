-- CAN-6332: the fence between a cloud chat's sends and an agent's archive
-- (`src/lib/cloud/cloud-chat-send-fence.ts`). A send records an admission,
-- with its own lease, while it dispatches to Core; an agent's archive claims
-- the chat only while no admission is live. Additive: existing rows have no
-- admission and no claim.
--
-- PUBLICATION REVIEW: `cloud_chats` is not a member of
-- `datastream_publication`, so no manual-migrations change is required.

ALTER TABLE "cloud_chats" ADD COLUMN "turn_send_admissions" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "cloud_chats" ADD COLUMN "archive_claim_until" TIMESTAMP(3);
