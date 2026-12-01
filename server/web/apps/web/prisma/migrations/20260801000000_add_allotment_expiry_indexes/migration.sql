-- ---------------------------------------------------------------------------
-- Supporting indexes for the cancellation allotment-expiry sweep
-- (`src/lib/billing/allotment-expiry-service.ts`).
--
-- Plan-allotment AI credits must never outlive the plan that granted them. The
-- sweep has two hot predicates, neither of which Prisma's `@@index` can express
-- (both are partial, and one keys on a JSON path), so both are hand-authored
-- here. See the `///`-style comments on `BillingSubscription.metadata` and
-- `AiCreditLedgerEntry.expiresAt` in `schema.prisma` for the same convention.
--
--   1. `ai_credit_ledger_entries_membership_allotment_org_idx` backs the org
--      fan-out's keyset page: `SELECT DISTINCT user_id ... WHERE
--      transaction_type = 'GRANT' AND metadata->>'kind' = 'membership_allotment'
--      AND metadata->>'organizationId' = $1 AND user_id > $2`. Without it a
--      canceled org sequential-scans the whole ledger once per page.
--
--   2. `billing_subscriptions_allotment_expiry_pending_idx` backs the candidate
--      query: `WHERE status = 'CANCELED' AND
--      metadata->>'allotmentExpirySweptAt' IS NULL ORDER BY canceled_at`. The
--      predicate keeps the index to the (small, shrinking) unswept backlog
--      rather than every canceled subscription ever written.
--
-- Built with plain `CREATE INDEX` (NOT `CONCURRENTLY`), matching every other
-- index-adding migration in this repo: `prisma migrate deploy` wraps each
-- migration in a transaction and `CREATE INDEX CONCURRENTLY` cannot run inside
-- one. Both tables are young and small, so the brief build lock is negligible.
-- If they grow large enough for the lock to stall the ledger write path,
-- re-introduce these via a dedicated non-transactional `CONCURRENTLY` migration.
--
-- PUBLICATION REVIEW (per CLAUDE.md): index-only change. No table is added or
-- removed and no column list changes, so `datastream_publication` membership is
-- unaffected and no `apps/web/manual-migrations/` change is required.
-- ---------------------------------------------------------------------------

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_membership_allotment_org_idx"
  ON "ai_credit_ledger_entries" ((metadata->>'organizationId'), "user_id")
  WHERE "transaction_type" = 'GRANT' AND metadata->>'kind' = 'membership_allotment';

-- CreateIndex
CREATE INDEX IF NOT EXISTS "billing_subscriptions_allotment_expiry_pending_idx"
  ON "billing_subscriptions" ("canceled_at")
  WHERE "status" = 'CANCELED' AND metadata->>'allotmentExpirySweptAt' IS NULL;
