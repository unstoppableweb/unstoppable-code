-- Persist the conversation protocol selected before a cloud chat first reaches
-- Core. DEFAULT 1 preserves every existing row as a legacy v1 chat and makes
-- retries reuse the first attempt's request under the same idempotency key.
--
-- PUBLICATION REVIEW: `cloud_chats` is absent from `datastream_publication`, so
-- this additive operational column needs no manual publication migration.
ALTER TABLE "cloud_chats"
ADD COLUMN "protocol_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "cloud_chats"
ADD CONSTRAINT "cloud_chats_protocol_version_supported"
CHECK ("protocol_version" IN (1, 2));
