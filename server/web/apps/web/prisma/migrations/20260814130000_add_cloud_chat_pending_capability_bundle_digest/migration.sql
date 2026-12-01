-- Pending capability bundle for cloud chat hot swap (REG-2782).
--
-- `pending_capability_bundle_digest` stages a hot-swapped `capability_bundles`
-- row for the chat's NEXT turn: the capabilities endpoint writes it, the
-- message-send path hands the referenced bundle to agentic-core with the next
-- user message and then promotes it (pending -> active, pending cleared).
-- Null = nothing staged (the default for every current row, hence nullable
-- with no backfill). Digest string, not an FK, for the same reason as
-- `active_capability_bundle_digest`.
--
-- Datastream: `cloud_chats` is not in `datastream_publication`, so no manual
-- publication migration is needed.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN "pending_capability_bundle_digest" VARCHAR(64);
