-- Active capability bundle handoff for cloud chats (REG-2782).
--
-- `active_capability_bundle_digest` records which immutable `capability_bundles`
-- row was handed to agentic-core when the chat's session was started. Null =
-- the chat was created without capability selections (the pre-existing default
-- for every current row, hence nullable with no backfill). Stored as the digest
-- string, not an FK, so chat writes never join or lock the append-only bundle
-- table; bundles are content-addressed and immutable, so the digest alone is a
-- stable reference.
--
-- Datastream: `cloud_chats` is not in `datastream_publication`, so no manual
-- publication migration is needed (same stance as the capability_bundles
-- migration: runtime execution inputs, not analytics data).

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN "active_capability_bundle_digest" VARCHAR(64);
