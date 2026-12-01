-- Additive operational state; deliberately excluded from datastream_publication.
ALTER TABLE "portal_sessions" ADD COLUMN "relay_device_id" VARCHAR(22);
