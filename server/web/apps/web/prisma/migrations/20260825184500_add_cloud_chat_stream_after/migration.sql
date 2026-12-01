-- Persist the Core event boundary returned when a turn is accepted so an
-- authenticated reload can resume that in-flight turn without replaying the
-- settled transcript from event zero.
ALTER TABLE "cloud_chats" ADD COLUMN "stream_after" TEXT;

-- Datastream: `cloud_chats` is absent from the `datastream_publication`
-- bootstrap and every additive publication migration, so this column needs no
-- manual publication migration or external Datastream column-list change.
