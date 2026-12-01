-- A single-seat PaymentIntent and its durable reservation must each have one
-- unambiguous invitation owner. PostgreSQL unique indexes still allow multiple
-- NULL rows, so plain/unbilled invitations are unaffected.
DROP INDEX IF EXISTS "user_invites_seat_payment_intent_id_idx";
DROP INDEX IF EXISTS "user_invites_seat_payment_key_idx";

CREATE UNIQUE INDEX "user_invites_seat_payment_intent_id_key"
  ON "user_invites"("seat_payment_intent_id");

CREATE UNIQUE INDEX "user_invites_seat_payment_key_key"
  ON "user_invites"("seat_payment_key");
