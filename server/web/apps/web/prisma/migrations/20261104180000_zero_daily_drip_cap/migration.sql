-- ---------------------------------------------------------------------------
-- Set the daily AI-credit drip cap to 0 for every plan (CAN-4763).
--
-- Free AI credits are retired: after this migration no balance, summary,
-- cloud-chat or External Billing read mints a daily drip, for users, guests or
-- relayed reads alike. The grant mechanism is data-driven by
-- `daily_drip_cap_credits` and returns `not_eligible` at a zero cap.
--
-- It is data-only (no DDL), idempotent, and safe to re-run. It MUST stay in sync
-- with BILLING_PLAN_SEED and LEGACY_BILLING_PLAN_SEED in
-- packages/protocol/src/settings/billing-plan-catalog.ts.
--
-- The keyed UPDATEs are unconditional, so they overwrite any runtime admin
-- override of the cap. The final catch-all UPDATE zeroes any plan row created
-- outside the seed. The plan admin API already refuses a non-zero cap
-- (CAN-4762).
--
-- Existing DAILY_DRIP balances are untouched and stay spendable: the grant only
-- tops up to the cap, and nothing claws drip credits back.
--
-- public.billing_plans is published to Datastream as a whole table, without an
-- explicit column list. These value UPDATEs do not change publication membership
-- and therefore require no manual publication migration.
--
-- Rollback: Prisma has no down migrations. Restore the allowance with a new
-- forward migration that sets the seven seeded rows back to 10, and restore
-- DEFAULT_DAILY_DRIP_CAP_CREDITS = 10 in packages/protocol/src/billing/index.ts:
--
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'free';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'individual';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'business';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'enterprise';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'legacy-starter';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'legacy-pro';
-- UPDATE "billing_plans" SET "daily_drip_cap_credits" = 10 WHERE "key" = 'legacy-ultra';
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'free';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'business';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'enterprise';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'legacy-starter';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'legacy-pro';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "key" = 'legacy-ultra';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 0
WHERE "daily_drip_cap_credits" <> 0;
