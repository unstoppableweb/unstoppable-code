-- Additive operational metadata. memory_sync_scopes is not published to
-- datastream_publication; no publication or external Datastream change.
ALTER TABLE "memory_sync_scopes" ADD COLUMN "consolidation_state" JSONB;
