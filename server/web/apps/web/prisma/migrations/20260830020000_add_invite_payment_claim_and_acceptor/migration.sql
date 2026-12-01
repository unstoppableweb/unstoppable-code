ALTER TABLE "user_invites"
  ADD COLUMN "seat_payment_claimed_at" TIMESTAMP(3),
  ADD COLUMN "accepted_by_user_id" INTEGER;

UPDATE "user_invites"
SET "accepted_by_user_id" = "redeemed_by_user_id"
WHERE "redeemed_by_user_id" IS NOT NULL;

CREATE INDEX "user_invites_accepted_by_user_id_idx"
  ON "user_invites"("accepted_by_user_id");

ALTER TABLE "user_invites"
  ADD CONSTRAINT "user_invites_accepted_by_user_id_fkey"
  FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
