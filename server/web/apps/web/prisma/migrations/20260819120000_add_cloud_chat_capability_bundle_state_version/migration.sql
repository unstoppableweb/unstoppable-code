-- Capability-state version for cloud chats (REG-2782).
--
-- `capability_bundle_state_version` versions the pair of digest columns
-- (`active_capability_bundle_digest`, `pending_capability_bundle_digest`).
-- Every post-creation write to either column is a single guarded transition:
-- `UPDATE … WHERE capability_bundle_state_version = <version read>`, which
-- also increments the version. Concurrent stage / revert / promotion writers
-- therefore serialize on one monotonic counter — a lost race is a version
-- miss, answered by re-reading and re-deciding — instead of racing per-column
-- compare-and-sets whose guards had to anticipate each other's writes.
-- DEFAULT 0 backfills every existing row exactly: the column counts
-- transitions, and no existing row has had one.
--
-- Datastream: `cloud_chats` is not in `datastream_publication`, so no manual
-- publication migration is needed (same stance as the digest-column
-- migrations).

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN "capability_bundle_state_version" INTEGER NOT NULL DEFAULT 0;
