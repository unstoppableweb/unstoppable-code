-- ---------------------------------------------------------------------------
-- Gate org "Data sharing" enforcement per scope behind paid plans: grant the
-- four new enforce_sharing_* capabilities.
--
-- Product decision: Business gets a real ZDR-lite posture (transcripts, plans,
-- session summaries) while `enforce_sharing_metadata` — the prerequisite scope
-- whose prohibition darkens Feed, Statistics, profiles, leaderboards, push, and
-- Organization memory — is Enterprise-only. That makes data-sharing control
-- Enterprise's first functional entitlement over Business.
--
-- A trial grants the business plan (TRIAL_PLAN_KEY), so trialing orgs inherit
-- the Business subset through that grant. Free and Pro (individual) are
-- untouched: those are personal plans and orgs are never on them.
--
-- Delivered as a forward data migration (rewrite of the full capabilities
-- array) instead of editing the original seed or a prior migration: those are
-- already applied in deployed environments, so editing them would either not
-- touch existing rows or trip `prisma migrate deploy` drift detection.
--
-- Idempotent: sets the exact capability arrays by primary key `key`, safe to
-- re-run.
--
-- MUST stay in sync with BILLING_PLAN_SEED in src/lib/billing/catalog.ts (the
-- drift-guard test overlays these UPDATEs onto the seed and compares the
-- effective catalog to the mirror).
-- ---------------------------------------------------------------------------
UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control","enforce_sharing_transcripts","enforce_sharing_plans","enforce_sharing_summaries"]'::jsonb
WHERE "key" = 'business';

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control","enforce_sharing_transcripts","enforce_sharing_plans","enforce_sharing_summaries","enforce_sharing_metadata"]'::jsonb
WHERE "key" = 'enterprise';
