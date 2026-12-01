-- ---------------------------------------------------------------------------
-- Reprice the paid billing plans, rename the individual plan to "Pro", grant it
-- the priority_support capability, and align free AI-credit allotments 1-to-1
-- with price (CAN-1021 follow-up).
--
-- Product decision: each paid tier's included monthly AI-credit allotment must
-- match its dollar price exactly (1 credit = $1), the tier prices move up, the
-- individual plan's human display name changes from "Developer" to "Pro", and
-- Pro gains the priority_support perk (an elevated support tier above the free
-- tier's community support):
--   * Pro (individual): "Developer" -> "Pro", $10 -> $19, allotment 5 -> 19,
--     capabilities + priority_support
--   * Business:         $16 -> $29 per seat, allotment 8 -> 29
--   * Free is unchanged ($0 / 0).
--
-- Delivered as a forward data migration instead of editing the original seed in
-- 20260709000000_add_billing_schema: that migration is already applied in
-- deployed environments, so (a) its `INSERT ... ON CONFLICT DO NOTHING` would
-- not touch existing rows, and (b) editing an applied migration changes its
-- checksum and trips `prisma migrate deploy` drift detection. An UPDATE here
-- corrects both fresh and existing databases without touching history.
--
-- Idempotent: plain UPDATEs by primary key `key`, safe to re-run.
--
-- Keeps the 1-to-1 invariant; MUST stay in sync with BILLING_PLAN_SEED in
-- src/lib/billing/catalog.ts (the drift-guard test overlays these UPDATEs onto
-- the seed and compares the effective catalog to the mirror).
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "display_name" = 'Pro', "monthly_price_usd" = 19, "credit_allotment_credits" = 19,
    "capabilities" = '["data_sync_control","priority_support"]'::jsonb
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "monthly_price_usd" = 29, "credit_allotment_credits" = 29
WHERE "key" = 'business';
