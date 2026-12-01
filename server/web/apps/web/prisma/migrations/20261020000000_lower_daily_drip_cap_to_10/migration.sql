-- ---------------------------------------------------------------------------
-- Lower the daily AI-credit drip cap from 25 to 10 for every plan (CAN-4620).
--
-- The grant mechanism is data-driven by `daily_drip_cap_credits`; this migration
-- updates all four native and all three hidden legacy plan rows by unique key.
-- It is data-only (no DDL), idempotent, and safe to re-run. It MUST stay in sync
-- with BILLING_PLAN_SEED and LEGACY_BILLING_PLAN_SEED in
-- src/lib/billing/catalog.ts.
--
-- The UPDATEs are unconditional, so they overwrite any runtime admin override
-- of the cap made through the plan admin API.
--
-- Existing drip balances are untouched: the grant only tops up to the cap, so
-- users holding more than 10 drip credits keep them until they spend below 10.
--
-- public.billing_plans is published to Datastream as a whole table, without an
-- explicit column list. These value UPDATEs do not change publication membership
-- and therefore require no manual publication migration.
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'free';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'business';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'enterprise';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'legacy-starter';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'legacy-pro';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 10
WHERE "key" = 'legacy-ultra';
