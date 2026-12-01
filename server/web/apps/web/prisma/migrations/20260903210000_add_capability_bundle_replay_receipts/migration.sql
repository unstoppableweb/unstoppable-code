-- Retain the request-to-bundle association after an accepted capability
-- delivery lease is resolved so Core retries preserve the original fingerprint.
-- These operational tables are not part of datastream_publication, so no
-- publication or external Datastream configuration change is required.
ALTER TABLE "cloud_capability_bundle_delivery_leases"
ADD COLUMN "client_request_id" UUID;

CREATE TABLE "cloud_capability_bundle_replay_receipts" (
  "chat_external_id" UUID NOT NULL,
  "client_request_id" UUID NOT NULL,
  "delivered_digest" VARCHAR(64) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "cloud_capability_bundle_replay_receipts_pkey"
    PRIMARY KEY ("chat_external_id", "client_request_id"),
  CONSTRAINT "cloud_capability_bundle_replay_receipts_chat_external_id_fkey"
    FOREIGN KEY ("chat_external_id") REFERENCES "cloud_chats"("external_id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
