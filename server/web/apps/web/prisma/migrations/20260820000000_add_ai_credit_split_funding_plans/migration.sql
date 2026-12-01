-- ---------------------------------------------------------------------------
-- Durable funding plan for replayable split debits
-- (`src/lib/billing/debit-with-org-fallback.ts`).
--
-- A replayable usage can be settled by two workers concurrently (the
-- stream-triggered `syncChatUsage` overlapping the periodic sweep, or two
-- sandbox settlement passes). The personal/org split was previously re-derived
-- from the live wallet balance on each attempt, so if the balance moved in
-- between — an unrelated debit, an auto-top-up, a drip/allotment grant — the
-- attempts derived DIFFERENT splits. Because `ledger-service` idempotency
-- returns an existing row while ignoring the new amount, the halves then need
-- not sum to the total, and a 5-credit usage could settle for 7.
--
-- This table makes the decision durable: it is written once, before any money
-- moves, and every later attempt replays it verbatim. The `usage_request_id`
-- UNIQUE constraint IS the concurrency mechanism — whoever inserts first wins
-- and the loser reads the winner's row — so no lock is required.
--
-- Rows are immutable and must not be deleted while their usage could still be
-- replayed; losing one reopens the double-charge window.
--
-- CARDINALITY: despite the name, a row is written for EVERY replayable usage,
-- not only split ones — a personal-only usage records `org_credits = 0`, because
-- that row is what stops a concurrent attempt from splitting the same usage if a
-- pool becomes eligible mid-flight. Growth therefore tracks billable cloud-chat
-- and sandbox usage roughly 1:1, with no pruning path, and should be monitored
-- alongside the ledger.
--
-- BUILD COST: `CREATE TABLE` on a new, empty relation. It takes no lock on any
-- existing table, so unlike an index build on `ai_credit_ledger_entries` there
-- is no write-availability cost to schedule around.
--
-- PUBLICATION REVIEW (per CLAUDE.md): this adds a table but deliberately does
-- NOT add it to `datastream_publication`, so no `apps/web/manual-migrations/`
-- change accompanies it. The rationale: this is operational state — a
-- concurrency-control artifact — not accounting or analytical data.
-- The money itself is already published via `ai_credit_ledger_entries`, which
-- carries the authoritative amounts, owners, and `usage_request_id`s; a plan row
-- holds no value the ledger does not, and every plan row has corresponding
-- ledger rows. Publishing it would add replication churn on the billing write
-- path for a table no report would read. If a downstream consumer later needs
-- it, adding it is a forward-only dated `_add_` publication migration.
-- ---------------------------------------------------------------------------

-- CreateTable
CREATE TABLE "ai_credit_split_funding_plans" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "usage_request_id" VARCHAR(64) NOT NULL,
    "user_credits" DECIMAL(12,6) NOT NULL,
    "org_credits" DECIMAL(12,6) NOT NULL,
    "organization_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_credit_split_funding_plans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_split_funding_plans_external_id_key" ON "ai_credit_split_funding_plans"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_split_funding_plans_usage_request_id_key" ON "ai_credit_split_funding_plans"("usage_request_id");

-- AddForeignKey
ALTER TABLE "ai_credit_split_funding_plans" ADD CONSTRAINT "ai_credit_split_funding_plans_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
