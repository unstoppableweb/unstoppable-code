-- Cloud memory sync API (CAN-5184), per
-- docs/planning/2026-10-27-cloud-memory-sync/README.md sections 6.4, 10.4,
-- 14.4 and 19.
--
-- Additive only:
-- - `organization_configs.personal_memory_origin_sync` (D17): whether
--   members' personal memory notes saved in the organization's projects may
--   sync. `organization_configs` is published whole-table, so the column
--   replicates without a manual publication migration; it is non-secret
--   policy metadata.
-- - `memory_sync_scope_tombstones`: deleted scope IDs, so a device still
--   syncing one is told it was deleted (410 memory_scope_deleted).
-- - `memory_sync_rate_windows`: fixed-window write and note-op counters.
--
-- Both new tables are intentionally excluded from `datastream_publication`:
-- they are operational coordination and throttle state with no analytics
-- consumer. No manual publication migration is needed.

-- CreateEnum
CREATE TYPE "OrganizationPersonalMemorySync" AS ENUM ('ALLOWED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "MemorySyncRateBucket" AS ENUM ('DEVICE_WRITES', 'SCOPE_NOTE_OPS');

-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "personal_memory_origin_sync" "OrganizationPersonalMemorySync" NOT NULL DEFAULT 'ALLOWED';

-- CreateTable
CREATE TABLE "memory_sync_scope_tombstones" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "scope_external_id" UUID NOT NULL,
    "deleted_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_scope_tombstones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_rate_windows" (
    "id" BIGSERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "bucket" "MemorySyncRateBucket" NOT NULL,
    "subject_id" UUID NOT NULL,
    "window_started_at" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_rate_windows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_scope_tombstones_scope_external_id_key" ON "memory_sync_scope_tombstones"("scope_external_id");

-- CreateIndex
CREATE INDEX "memory_sync_scope_tombstones_user_id_idx" ON "memory_sync_scope_tombstones"("user_id");

-- CreateIndex
CREATE INDEX "memory_sync_scope_tombstones_deleted_at_idx" ON "memory_sync_scope_tombstones"("deleted_at");

-- CreateIndex
CREATE INDEX "memory_sync_rate_windows_window_started_at_idx" ON "memory_sync_rate_windows"("window_started_at");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_rate_windows_user_id_bucket_subject_id_key" ON "memory_sync_rate_windows"("user_id", "bucket", "subject_id");

-- AddForeignKey
ALTER TABLE "memory_sync_scope_tombstones" ADD CONSTRAINT "memory_sync_scope_tombstones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_rate_windows" ADD CONSTRAINT "memory_sync_rate_windows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
