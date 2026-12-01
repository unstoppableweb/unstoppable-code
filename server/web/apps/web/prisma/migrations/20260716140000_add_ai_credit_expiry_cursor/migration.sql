-- Per-owner high-water cursor for the age-based 30-day purchased/auto-top-up
-- credit expiry sweep (CAN-1224). One row per user wallet OR org pool (exactly
-- one owner column set, service-enforced). `last_swept_origin_id` advances
-- UNCONDITIONALLY on every successful visit — including no-op owners that
-- produced no EXPIRATION row — so the daily paging loop converges instead of
-- re-selecting zero-surviving owners forever. `next_retry_at` is a per-owner
-- backoff lease for visits that threw. Operational cursor state, not accounting
-- data: no `external_id`, no modeled relation.

-- CreateTable
CREATE TABLE "ai_credit_expiry_cursor" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "last_swept_origin_id" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" TIMESTAMP(3),
    "failure_count" INTEGER NOT NULL DEFAULT 0,
    "last_swept_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_credit_expiry_cursor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_expiry_cursor_user_id_key" ON "ai_credit_expiry_cursor"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_expiry_cursor_organization_id_key" ON "ai_credit_expiry_cursor"("organization_id");

-- Hand-appended partial indexes for the age-based expiry candidate query
-- (Prisma `@@index` cannot express a WHERE clause). `ai_credit_ledger_entries`
-- has no `transaction_type` index today, so the sweep's
-- `transaction_type IN ('PURCHASE','AUTO_TOP_UP') AND created_at < cutoff
-- AND id > cursor` predicate would otherwise full-scan. Plain (NOT CONCURRENTLY)
-- so the whole change stays one ordinary transactional migration that
-- `prisma migrate deploy` applies cleanly in CI; the table is small at launch,
-- so the brief build lock is negligible.
CREATE INDEX "ai_credit_ledger_entries_user_purchased_id_idx"
    ON "ai_credit_ledger_entries" ("user_id", "id")
    WHERE "transaction_type" IN ('PURCHASE', 'AUTO_TOP_UP') AND "user_id" IS NOT NULL;

CREATE INDEX "ai_credit_ledger_entries_org_purchased_id_idx"
    ON "ai_credit_ledger_entries" ("organization_id", "id")
    WHERE "transaction_type" IN ('PURCHASE', 'AUTO_TOP_UP') AND "organization_id" IS NOT NULL;
