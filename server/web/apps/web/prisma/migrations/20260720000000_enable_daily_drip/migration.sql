-- ---------------------------------------------------------------------------
-- Enable the 5 AI-credit daily drip for all signed-in users (CAN daily drip).
--
-- The daily-drip mechanism already exists (ensureDailyDripGrant in
-- src/lib/billing/on-demand-grants.ts) and is gated purely on the per-plan
-- `daily_drip_cap_credits` value, which shipped as 0 for every plan. This
-- migration turns the drip on by setting the cap to 5 on all three plans:
--   * free       → 5 (also the fallback cap for guests/no-live-subscription)
--   * individual → 5 (Pro; additive on top of the monthly allotment)
--   * business   → 5 (per-seat; additive on top of the monthly allotment)
--
-- Reset behavior is unchanged: each Pacific day the free bucket tops up to the
-- cap and unused credits roll but never exceed it (see ensureDailyDripGrant).
--
-- Delivered as a forward data migration (plain UPDATEs by primary key `key`)
-- rather than editing the applied seed / reprice migrations, so deployed
-- databases converge without tripping `prisma migrate deploy` drift detection.
-- Idempotent and safe to re-run. MUST stay in sync with BILLING_PLAN_SEED in
-- src/lib/billing/catalog.ts (the drift-guard test overlays this UPDATE onto the
-- seed and compares the effective catalog to the mirror).
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 5
WHERE "key" = 'free';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 5
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "daily_drip_cap_credits" = 5
WHERE "key" = 'business';
