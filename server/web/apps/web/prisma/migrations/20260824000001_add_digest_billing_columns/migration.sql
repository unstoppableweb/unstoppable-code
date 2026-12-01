ALTER TABLE "digests"
  ADD COLUMN "requested_by_user_id" INTEGER,
  ADD COLUMN "billed_credits" DECIMAL(12, 6),
  ADD COLUMN "billed_at" TIMESTAMP(3),
  ADD COLUMN "billing_pending" JSONB;

ALTER TABLE "digests"
  ADD CONSTRAINT "digests_requested_by_user_id_fkey"
  FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
