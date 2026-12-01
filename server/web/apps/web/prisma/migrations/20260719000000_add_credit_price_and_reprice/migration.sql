-- ---------------------------------------------------------------------------
-- Add a per-tier credit SALE price and re-align the monthly credit allotments to
-- the new per-tier economics (CAN AI-credit conversion + per-tier pricing).
--
-- Product decision: split the single "1 credit = $1" constant into two distinct
-- conversions.
--   * BURN valuation (global, in-code): $0.15 of observed gateway cost = 1
--     credit — NOT a DB value; lives in AI_CREDIT_USD_PER_CREDIT.
--   * SALE price (per-tier, this column): the dollar price a credit is SOLD at
--     for allotments + top-ups, matching UD e-commerce:
--       - free / no plan → $0.60 / credit (list price)
--       - Pro (individual) → $0.40 / credit
--       - Business        → $0.30 / credit
--
-- The monthly allotments become a whole-dollar value of credits at the sale
-- price (so the included credits cover the subscription cost):
--   * free       → 0 credits  (unchanged)
--   * individual → 50 credits (= $20 of credits at $0.40, on a $19 plan)
--   * business   → 100 credits/seat (= $30 of credits at $0.30, on a $29 plan)
--
-- Delivered as a forward data migration (new column + UPDATEs) rather than
-- editing the applied seed / reprice migrations, so deployed databases correct
-- both the schema and the values without tripping `prisma migrate deploy` drift
-- detection. The ADD COLUMN default (0.60) is the free list price, so any row not
-- explicitly repriced below already lands on the correct free price.
--
-- Idempotent: an ADD COLUMN IF NOT EXISTS plus plain UPDATEs by primary key
-- `key`, safe to re-run. MUST stay in sync with BILLING_PLAN_SEED in
-- src/lib/billing/catalog.ts (the drift-guard test overlays these UPDATEs onto
-- the seed and compares the effective catalog to the mirror).
-- ---------------------------------------------------------------------------
ALTER TABLE "billing_plans"
  ADD COLUMN IF NOT EXISTS "credit_price_usd" DECIMAL(12,4) NOT NULL DEFAULT 0.60;

UPDATE "billing_plans"
SET "credit_price_usd" = 0.60, "credit_allotment_credits" = 0
WHERE "key" = 'free';

UPDATE "billing_plans"
SET "credit_price_usd" = 0.40, "credit_allotment_credits" = 50
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "credit_price_usd" = 0.30, "credit_allotment_credits" = 100
WHERE "key" = 'business';
