-- CAN-6298 (cloud delegation contract section 6): a Canopy chat row for each
-- delegated child. The row is claimed PENDING before Core creates the child,
-- records Core's ids as they return, and is activated, adopted or archived by
-- the saga and its sweep. All columns are nullable with no default, so the
-- migration is purely additive: every existing row is an ordinary chat.
--
-- PUBLICATION REVIEW: `cloud_chats` is not a member of
-- `datastream_publication`, so no manual-migrations change is required.

ALTER TABLE "cloud_chats" ADD COLUMN "delegation_claimed_at" TIMESTAMP(3);
ALTER TABLE "cloud_chats" ADD COLUMN "delegation_call_key" VARCHAR(512);
ALTER TABLE "cloud_chats" ADD COLUMN "delegation_request_fingerprint" VARCHAR(64);
ALTER TABLE "cloud_chats" ADD COLUMN "delegation_parent_core_session_id" TEXT;
ALTER TABLE "cloud_chats" ADD COLUMN "delegation_id" UUID;
ALTER TABLE "cloud_chats" ADD COLUMN "delegation_activated_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "cloud_chats_delegation_call_key_key" ON "cloud_chats"("delegation_call_key");

CREATE UNIQUE INDEX "cloud_chats_delegation_id_key" ON "cloud_chats"("delegation_id");

-- Partial on purpose: the delegation child sweep
-- (`sweepDelegatedChildRows` in `src/lib/cloud/cloud-delegated-children.ts`)
-- reads only claimed rows that are not activated and not archived, which live
-- minutes. Prisma's `@@index` cannot express the predicate; the schema
-- declaration carries the same name and column.
CREATE INDEX "cloud_chats_delegation_unactivated_idx" ON "cloud_chats"("delegation_claimed_at")
    WHERE "delegation_activated_at" IS NULL AND "archived_at" IS NULL;
