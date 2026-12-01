-- Backfill trial_ends_at for pre-existing users + orgs, and write the one-time
-- trial AI-credit GRANT into each eligible user wallet (CAN-1023 / T5).
-- Depends on 20260709000000_add_billing_schema (T4): the columns, the
-- ai_credit_ledger_entries table, and the seeded billing_plans catalog.
-- All statements are idempotent so a manual re-run is a no-op.
-- 30 days mirrors DEFAULT_TRIAL_DAYS in src/lib/billing/catalog.ts (raw SQL
-- cannot import the TS constant). Trial window is anchored on now() (== launch
-- deploy time).

-- 1. Trial-end backfill: every user/org that has no explicit trial date yet.
-- Intentionally NOT filtered by is_anonymous/status: a trial-end date on a
-- guest or INACTIVE account is inert, so the wider filter here is harmless.
-- The credit GRANT in step 2 DOES exclude those accounts (is_anonymous = false
-- AND status <> 'INACTIVE'); this asymmetry is deliberate, not an oversight.
UPDATE "users"
SET "trial_ends_at" = now() + interval '30 days'
WHERE "trial_ends_at" IS NULL;

UPDATE "organizations"
SET "trial_ends_at" = now() + interval '30 days'
WHERE "trial_ends_at" IS NULL;

-- 2. One-time trial credit GRANT into each eligible user wallet.
-- Eligible = real, non-deactivated accounts (is_anonymous = false AND
-- status <> 'INACTIVE'; ACTIVE + PENDING). Amount reads the seeded Individual
-- allotment (config-as-data, NOT hardcoded) and is NOT scaled by org
-- membership. Idempotent via NOT EXISTS on the per-user backfill GRANT marker.
INSERT INTO "ai_credit_ledger_entries"
  ("external_id", "user_id", "amount_credits", "balance_after_credits",
   "transaction_type", "reason", "metadata")
-- balance_after_credits == amount assumes a zero prior wallet balance. That
-- precondition holds because this migration runs immediately after the
-- schema-only T4 migration (the ledger is empty at launch) and the NOT EXISTS
-- guard below makes re-runs no-ops. If this backfill were ever reused in an
-- environment with pre-existing ledger activity, balance_after_credits would
-- need to be derived from the user's latest entry (prior_balance + amount).
SELECT
  gen_random_uuid(),
  u."id",
  p."credit_allotment_credits",
  p."credit_allotment_credits",
  'GRANT',
  'trial_grant_backfill',
  jsonb_build_object('source', 'can-1023-trial-backfill')
FROM "users" AS u
CROSS JOIN (
  SELECT "credit_allotment_credits"
  FROM "billing_plans"
  WHERE "key" = 'individual'
) AS p
WHERE u."is_anonymous" = false
  AND u."status" <> 'INACTIVE'
  AND NOT EXISTS (
    SELECT 1 FROM "ai_credit_ledger_entries" e
    WHERE e."user_id" = u."id"
      AND e."reason" = 'trial_grant_backfill'
  );
