-- CAN-2220: tombstone columns for organization deletion.
-- `organizations` is published to Datastream whole-table (no explicit column
-- list), so no publication migration is required for these columns.

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "deleted_at" TIMESTAMP(3),
ADD COLUMN     "deleted_by_user_id" INTEGER;

-- CreateIndex
CREATE INDEX "organizations_deleted_at_idx" ON "organizations"("deleted_at");
