-- Operational private replay state; neither table belongs to Datastream.
CREATE TABLE "sealed_capability_bundles" (
  "id" SERIAL PRIMARY KEY,
  "digest" VARCHAR(64) NOT NULL,
  "owner_user_id" INTEGER NOT NULL,
  "chat_external_id" UUID NOT NULL,
  "storage_version" INTEGER NOT NULL DEFAULT 1,
  "payload_encrypted" TEXT NOT NULL,
  "key_version" VARCHAR(16) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "sealed_capability_bundles_digest_fkey" FOREIGN KEY ("digest") REFERENCES "capability_bundles"("digest") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "sealed_capability_bundles_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "sealed_capability_bundles_chat_external_id_fkey" FOREIGN KEY ("chat_external_id") REFERENCES "cloud_chats"("external_id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "sealed_capability_bundles_storage_version_check" CHECK ("storage_version" = 1)
);
CREATE UNIQUE INDEX "sealed_capability_bundles_identity_key"
  ON "sealed_capability_bundles"("digest", "owner_user_id", "chat_external_id");
CREATE INDEX "sealed_capability_bundles_chat_external_id_idx" ON "sealed_capability_bundles"("chat_external_id");
CREATE INDEX "sealed_capability_bundles_owner_user_id_idx" ON "sealed_capability_bundles"("owner_user_id");

-- Dormant memory attachment has no supported legacy writer. Never guess an
-- owner/chat for old plaintext. Quarantine and erase it without changing digest
-- references: all subsequent reads fail closed, requiring a clean successor.
UPDATE "capability_bundles"
SET "payload" = '{"storageFormat":"quarantined-memory-v1"}'::jsonb
WHERE "payload" ? 'memory'
   OR jsonb_path_exists("payload", '$.fileTrees[*] ? (@.root == ".canopy/memory")');

-- Old pods cannot publish plaintext memory during a rolling deployment.
ALTER TABLE "capability_bundles" ADD CONSTRAINT "capability_bundles_no_plaintext_memory"
  CHECK (NOT ("payload" ? 'memory') AND NOT jsonb_path_exists("payload", '$.fileTrees[*] ? (@.root == ".canopy/memory")'));

-- A bundle can combine user/project scopes; do not persist their membership or
-- decrypt all historical payloads during a purge. Invalidate all of this owner's
-- snapshots when any scope is deleted, including orphan-retention deletions.
-- The writer's scope SHARE locks serialize publication with this deletion.
CREATE FUNCTION purge_sealed_capability_bundles_for_memory_scope() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM sealed_capability_bundles WHERE owner_user_id = OLD.user_id;
  RETURN OLD;
END;
$$;
CREATE TRIGGER memory_scope_purge_sealed_capability_bundles
AFTER DELETE ON memory_sync_scopes
FOR EACH ROW EXECUTE FUNCTION purge_sealed_capability_bundles_for_memory_scope();
