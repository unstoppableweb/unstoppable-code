-- ---------------------------------------------------------------------------
-- Grandfather recent daily-drip recipients into the opt-in.
--
-- Every user who received a DAILY_DRIP grant in the last 30 days is marked opted
-- in and decided, so they keep their drip and never see the opt-in card.
--
-- Kept separate from `20261006000000_add_daily_credit_drip_opt_in` so this
-- transaction holds only row locks on the matched "users" rows: the subquery
-- sequential-scans "ai_credit_ledger_entries" (no index leads with
-- `transaction_type` or `created_at`), and that scan must not run under the
-- ALTER's exclusive lock on "users".
--
-- Data-only change; no publication or Datastream impact.
-- ---------------------------------------------------------------------------
UPDATE "users"
SET "daily_credit_drip_enabled" = true,
    "daily_credit_drip_decided_at" = CURRENT_TIMESTAMP
WHERE "id" IN (
  SELECT DISTINCT "user_id"
  FROM "ai_credit_ledger_entries"
  WHERE "transaction_type" = 'DAILY_DRIP'
    AND "user_id" IS NOT NULL
    AND "created_at" >= CURRENT_TIMESTAMP - INTERVAL '30 days'
);
