-- CAN-2252 memory delivery attribution:
--   * memory_search_logs.delivery_outcome — 'delivered' | 'dropped' from the
--     client delivery ack. Null means never acked (legacy acks keep setting
--     delivered_at only through the app's treat-as-delivered path).
--   * memory_search_logs.delivery_reason — drop cause
--     ('race_timeout' | 'turn_aborted' | 'send_failed'); cleared when a later
--     delivered ack supersedes a drop.
--   * memory_search_logs.delivery_client_elapsed_ms — client-measured
--     dispatch-start → ack-decision elapsed ms, clamped 0..60000 app-side.
--   * memory_search_logs.delivered_chat_id — client chat id from the ack,
--     clamped to the 128-char telemetry id discipline.
--   * memory_search_logs.holdout — injection holdout marker for the CAN-2253
--     usefulness-measurement follow-up, shipped here so the two specs share
--     one migration and the funnel query can exclude holdout rows.
-- Datastream note: no memory table is in datastream_publication (verified
-- against apps/web/manual-migrations/ per
-- docs/web-datastream-publication-changes.md), so these columns need no
-- publication migration; they intentionally stay unreplicated like the rest
-- of the memory schema.

-- AlterTable
ALTER TABLE "memory_search_logs" ADD COLUMN     "delivery_outcome" TEXT,
ADD COLUMN     "delivery_reason" TEXT,
ADD COLUMN     "delivery_client_elapsed_ms" INTEGER,
ADD COLUMN     "delivered_chat_id" VARCHAR(128),
ADD COLUMN     "holdout" BOOLEAN NOT NULL DEFAULT false;
