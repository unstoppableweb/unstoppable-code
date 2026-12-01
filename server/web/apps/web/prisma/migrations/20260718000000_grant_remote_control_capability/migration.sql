-- ---------------------------------------------------------------------------
-- Gate "Remote Control" (Portal) behind paid plans: grant the new
-- remote_control capability to the Pro (individual) and Business plans.
--
-- Product decision: Remote Control (internally "Portal") becomes a paid perk —
-- only Pro and Business grant it; Free does not. A trial grants the business
-- plan (TRIAL_PLAN_KEY), so trialing users inherit it through that grant.
--
-- Delivered as a forward data migration (append to capabilities) instead of
-- editing the original seed or the reprice migration: those are already applied
-- in deployed environments, so editing them would either not touch existing
-- rows or trip `prisma migrate deploy` drift detection. An UPDATE here corrects
-- both fresh and existing databases without touching history.
--
-- Idempotent: sets the exact capability arrays by primary key `key`, safe to
-- re-run. Free is untouched.
--
-- MUST stay in sync with BILLING_PLAN_SEED in src/lib/billing/catalog.ts (the
-- drift-guard test overlays these UPDATEs onto the seed and compares the
-- effective catalog to the mirror).
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","priority_support","remote_control"]'::jsonb
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control"]'::jsonb
WHERE "key" = 'business';
