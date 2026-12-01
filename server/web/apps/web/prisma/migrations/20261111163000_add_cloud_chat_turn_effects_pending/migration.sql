-- CAN-6105: a cloud chat's pending turn-end effects, claimed by a server sweep.
-- Additive: a nullable marker and a defaulted bitmask of the effects already
-- settled for it (no table rewrite); existing rows have nothing pending.
-- PUBLICATION REVIEW: `cloud_chats` is absent from `datastream_publication`, so
-- these operational columns need no manual publication migration and no
-- external Datastream configuration change.
ALTER TABLE "cloud_chats"
  ADD COLUMN "turn_effects_pending_at" TIMESTAMP(3),
  ADD COLUMN "turn_effects_settled" SMALLINT NOT NULL DEFAULT 0;
-- Partial: only chats with a turn pending are indexed, a vanishing fraction.
CREATE INDEX "cloud_chats_turn_effects_pending_idx" ON "cloud_chats"("turn_effects_pending_at") WHERE "turn_effects_pending_at" IS NOT NULL;
