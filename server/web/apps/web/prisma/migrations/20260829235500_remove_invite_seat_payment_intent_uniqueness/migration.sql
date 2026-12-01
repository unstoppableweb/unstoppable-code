-- Existing deployments may have applied the original unique index. A seat
-- ordinal is intentionally shared by racing additions, so one PaymentIntent
-- must be able to settle every invitation that participated in that race.
DROP INDEX IF EXISTS "user_invites_seat_payment_intent_id_key";

CREATE INDEX IF NOT EXISTS "user_invites_seat_payment_intent_id_idx"
  ON "user_invites"("seat_payment_intent_id");
