-- ---------------------------------------------------------------------------
-- Add the Enterprise tier + move every paid tier to a uniform $0.20/credit sale
-- price, and round the included allotments up to the new price point (CAN
-- pricing update).
--
-- Product decision (4 public tiers, uniform per-credit price):
--   * Enterprise — new PUBLIC PER_SEAT tier at $49/user/month that mirrors the
--     Business capabilities. The display-only "$100,000 annual commitment" copy
--     lives on the pricing page; nothing is enforced here.
--   * Uniform SALE price — every paid tier now sells additional credits at
--     $0.20/credit (Pro $0.40→$0.20, Business $0.30→$0.20, Enterprise $0.20). The
--     per-tier `credit_price_usd` column is kept so tiers can diverge later; we
--     just set the same value on all of them for now.
--   * Round-up allotments so the included credits still cover the subscription
--     cost at the new $0.20 price:
--       - individual (Pro) → 100 credits (= $20 at $0.20, on the $19 plan)
--       - business         → 150 credits/seat (= $30 at $0.20, on the $29 plan)
--       - enterprise       → 250 credits/seat (= $50 at $0.20, on the $49 plan)
--
-- Data-only (INSERT/UPDATE, no DDL) so no datastream-publication review is
-- triggered. The Enterprise INSERT uses the same 12-column shape as
-- 20260721000000_seed_hidden_legacy_plans; `ON CONFLICT ("key") DO NOTHING`
-- keeps it idempotent, and the UPDATEs key by primary-key `key`, safe to re-run.
-- MUST stay in sync with BILLING_PLAN_SEED in src/lib/billing/catalog.ts (the
-- drift-guard test overlays these onto the seed and compares the effective
-- catalog to the mirror).
-- ---------------------------------------------------------------------------
INSERT INTO "billing_plans"
  ("key","display_name","description","billing_model","monthly_price_usd",
   "credit_allotment_credits","credit_price_usd","daily_drip_cap_credits",
   "capabilities","visibility","sort_order","active")
VALUES
  ('enterprise','Enterprise','Enterprise tier mirrors Business capabilities','PER_SEAT',49, 250, 0.20, 5, '["data_sync_control","teams","org_credit_pool","remote_control"]'::jsonb,'PUBLIC',3,true)
ON CONFLICT ("key") DO NOTHING;

UPDATE "billing_plans"
SET "credit_price_usd" = 0.20, "credit_allotment_credits" = 100
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "credit_price_usd" = 0.20, "credit_allotment_credits" = 150
WHERE "key" = 'business';
