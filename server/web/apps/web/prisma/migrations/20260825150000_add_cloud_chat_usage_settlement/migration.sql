-- Terminal usage-settlement tombstone for archived cloud chats (REG-2807).
-- Existing rows intentionally receive no backfill: the usage sweep retires
-- archived chats lazily only after Core proves an immutable terminal tail.
--
-- Datastream publication decision: cloud_chats is intentionally not published
-- (see the schema-level cloud table decision and
-- docs/web-datastream-publication-changes.md), so this additive column needs no
-- manual publication migration or paired infrastructure change.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN "usage_settled_at" TIMESTAMP(3);

-- Replace the old drain-only index with the unsettled settlement/drain index.
DROP INDEX "cloud_chats_last_usage_swept_at_idx";

-- CreateIndex
CREATE INDEX "cloud_chats_usage_settled_at_last_usage_swept_at_idx"
ON "cloud_chats"("usage_settled_at", "last_usage_swept_at");
