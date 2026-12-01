-- CAN-1545: ECW → Canopy reconciling AI-credit importer support columns (G15 / G13).
--
-- Adds:
--   * ai_credit_ledger_entries.expires_at — the explicit credit-expiry timestamp
--     that replaces the previous `created_at + 30d` age math. The importer stamps
--     it on the GRANT rows it seeds, and the age-based sweep now selects on it.
--   * billing_accounts.ecw_migrated_at — "seeded from ECW" marker consulted by the
--     per-request billing-source resolver (pins seeded-pre-cutover linked accounts
--     to ECW until the global cutover flag flips).
--
-- All statements are idempotent so a manual re-run is a no-op. 30 days mirrors
-- AI_CREDIT_VALIDITY_DAYS in src/lib/billing/catalog.ts (raw SQL cannot import the
-- TS constant).

-- AlterTable
ALTER TABLE "ai_credit_ledger_entries" ADD COLUMN IF NOT EXISTS "expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "billing_accounts" ADD COLUMN IF NOT EXISTS "ecw_migrated_at" TIMESTAMP(3);

-- Backfill: preserve today's age-based semantics for existing native purchased
-- credits. Only PURCHASE / AUTO_TOP_UP rows age-expired before this column; the
-- `expires_at IS NULL` guard makes this idempotent on a re-run and leaves any row
-- an explicit importer already stamped untouched.
UPDATE "ai_credit_ledger_entries"
SET "expires_at" = "created_at" + interval '30 days'
WHERE "transaction_type" IN ('PURCHASE', 'AUTO_TOP_UP')
  AND "expires_at" IS NULL;

-- Partial index for the expiry sweep's `expires_at <= now` scan. Prisma's
-- `@@index` cannot express the `WHERE expires_at IS NOT NULL` predicate, so it is
-- hand-authored here; it keeps the index small (only rows that can ever expire).
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_expires_at_idx"
  ON "ai_credit_ledger_entries" ("expires_at")
  WHERE "expires_at" IS NOT NULL;
