-- CAN-2356: track whether a terminated portal session's bulk rows
-- (portal_commands / portal_events / portal_cached_entities /
-- portal_chat_messages) have been drained. Purges now run as chunked,
-- best-effort deletes outside interactive transactions, so every termination
-- path needs a durable "rows still pending" marker the expiry sweep can use
-- as a backstop; NULL means the sweep still owes this session a drain.
ALTER TABLE "portal_sessions" ADD COLUMN "rows_purged_at" TIMESTAMP(3);

-- Sessions ended before this migration had their rows deleted synchronously
-- inside the (pre-CAN-2356) end/replace/sweep transactions, so mark them
-- purged to keep the sweep's candidate set bounded to genuinely pending work.
-- Two groups stay NULL, correctly: sessions the old code failed to purge
-- (the P2028 rollbacks this fixes) never reached connection_status = 'ENDED',
-- and expired-PENDING_AUTH sessions were flipped to ENDED by the old sweep
-- WITHOUT a row purge (it only purged INACTIVE-connection sessions), so the
-- new backstop still owes them a drain.
UPDATE "portal_sessions"
SET "rows_purged_at" = COALESCE("ended_at", CURRENT_TIMESTAMP)
WHERE "connection_status" = 'ENDED'
  AND "ended_reason" IS DISTINCT FROM 'expired';
