CREATE TYPE "UserInviteSeatPaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

ALTER TABLE "user_invites"
  ADD COLUMN "seat_payment_intent_id" VARCHAR(255),
  ADD COLUMN "seat_payment_status" "UserInviteSeatPaymentStatus";

CREATE INDEX "user_invites_seat_payment_intent_id_idx"
  ON "user_invites"("seat_payment_intent_id");
