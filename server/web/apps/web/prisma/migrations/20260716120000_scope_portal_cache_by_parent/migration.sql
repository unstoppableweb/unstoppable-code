DELETE FROM "portal_cached_entities";

ALTER TABLE "portal_cached_entities"
ALTER COLUMN "parent_local_id" SET DEFAULT '',
ALTER COLUMN "parent_local_id" SET NOT NULL;

DROP INDEX "portal_cached_entities_session_id_entity_type_local_id_key";

CREATE UNIQUE INDEX "portal_cached_entities_session_type_parent_local_id_key"
ON "portal_cached_entities"("session_id", "entity_type", "parent_local_id", "local_id");
