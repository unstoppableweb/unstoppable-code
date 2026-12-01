-- Drain cursor for the cloud-usage sweep. Stamped on every sweep pass (billed or
-- not) so the sweep can order by it ascending, nulls first, and round-robin over
-- live chats instead of re-picking the ones it just touched.
--
-- The paired index serves that scan order. It is deliberately NOT keyed on
-- `archived_at`: the sweep selects archived chats too, because archival revokes
-- access without settling the spend their retained core session still owes.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "last_usage_swept_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "cloud_chats_last_usage_swept_at_idx" ON "cloud_chats"("last_usage_swept_at");
