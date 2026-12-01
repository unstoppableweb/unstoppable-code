ALTER TABLE "user_invites"
  ADD COLUMN "seat_payment_key" VARCHAR(255);

CREATE INDEX "user_invites_seat_payment_key_idx"
  ON "user_invites"("seat_payment_key");
