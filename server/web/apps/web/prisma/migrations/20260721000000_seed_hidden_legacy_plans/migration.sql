-- Seed the hidden legacy billing tiers (G10, CAN-1544 / 2.1).
--
-- Migrated ECW subscribers keep their legacy economics via hidden legacy tiers.
-- Starter / Pro / Ultra must exist as real `billing_plans` rows so migrated
-- subscriptions have a plan to point at, but `visibility = HIDDEN` keeps them
-- off the public pricing page (which shows only native free / individual /
-- business). Economics are frozen by the 0.2 spec (CAN-1537).
--
-- This is INSERT-only against the keystone 20260709000000 schema, using the
-- 12-column shape that includes `credit_price_usd` (added by 20260719000000)
-- plus the internal `description` marking each row as a migrated-legacy tier
-- (frozen CAN-1537 / CAN-1544). `id` is SERIAL (omitted); `created_at` /
-- `updated_at` default. `ON CONFLICT ("key") DO NOTHING` keeps it idempotent.
INSERT INTO "billing_plans"
  ("key","display_name","description","billing_model","monthly_price_usd",
   "credit_allotment_credits","credit_price_usd","daily_drip_cap_credits",
   "capabilities","visibility","sort_order","active")
VALUES
  ('legacy-starter','Starter','Migrated ECW legacy Starter tier','FLAT',20, 40, 0.50, 5, '[]'::jsonb,'HIDDEN',100,true),
  ('legacy-pro',    'Pro',    'Migrated ECW legacy Pro tier',    'FLAT',50,125, 0.40, 5, '[]'::jsonb,'HIDDEN',101,true),
  ('legacy-ultra',  'Ultra',  'Migrated ECW legacy Ultra tier',  'FLAT',99,330, 0.30, 5, '[]'::jsonb,'HIDDEN',102,true)
ON CONFLICT ("key") DO NOTHING;
