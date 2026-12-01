-- ---------------------------------------------------------------------------
-- Billing MVP schema (CAN-1018 / CAN-1021 T4).
--
-- Keystone migration for Stripe payment collection, tiers, trials, and prepaid
-- AI credits. Config-as-data: the plan catalog lives in the seeded
-- `billing_plans` table (INSERT at the bottom), so changing a price or adding a
-- tier is a data change (SQL / admin API), not a deploy.
--
-- Several invariants cannot be expressed in Prisma schema language and are
-- hand-written below:
--   * one LIVE subscription per (account, product_key) — partial unique index
--   * exactly-one owner (user XOR org) on billing_accounts + ai_credit_ledger
--     entries — CHECK constraints
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "BillingPlanModel" AS ENUM ('FLAT', 'PER_SEAT');

-- CreateEnum
CREATE TYPE "BillingPlanVisibility" AS ENUM ('PUBLIC', 'HIDDEN');

-- CreateEnum
CREATE TYPE "BillingSubscriptionStatus" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED');

-- CreateEnum
CREATE TYPE "BillingChargeStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "BillingInterval" AS ENUM ('MONTH', 'YEAR');

-- CreateEnum
CREATE TYPE "BillingChargeKind" AS ENUM ('SUBSCRIPTION_RENEWAL', 'CREDIT_TOP_UP', 'ONE_TIME');

-- CreateEnum
CREATE TYPE "AiCreditTransactionType" AS ENUM ('GRANT', 'DAILY_DRIP', 'PURCHASE', 'AUTO_TOP_UP', 'USAGE', 'REFUND', 'EXPIRATION', 'GRANT_EXPIRATION');

-- AlterTable
ALTER TABLE "users" ADD COLUMN "trial_ends_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN "trial_ends_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "billing_plans" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "display_name" VARCHAR(96) NOT NULL,
    "description" TEXT,
    "billing_model" "BillingPlanModel" NOT NULL,
    "monthly_price_usd" DECIMAL(12,2) NOT NULL,
    "credit_allotment_credits" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "daily_drip_cap_credits" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "capabilities" JSONB NOT NULL,
    "visibility" "BillingPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_accounts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "stripe_customer_id" VARCHAR(64),
    "default_payment_method_id" VARCHAR(64),
    "card_brand" VARCHAR(32),
    "card_last4" VARCHAR(4),
    "card_exp_month" INTEGER,
    "card_exp_year" INTEGER,
    "unit_price_override_usd" DECIMAL(12,2),
    "credit_allotment_override_credits" DECIMAL(12,2),
    "auto_top_up_enabled" BOOLEAN NOT NULL DEFAULT false,
    "auto_top_up_amount_usd" DECIMAL(12,2),
    "auto_top_up_threshold_credits" DECIMAL(12,2),
    "auto_top_up_max_monthly_usd" DECIMAL(12,2),
    "auto_top_up_disabled_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_subscriptions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "billing_account_id" INTEGER NOT NULL,
    "product_key" VARCHAR(96) NOT NULL,
    "status" "BillingSubscriptionStatus" NOT NULL,
    "interval" "BillingInterval" NOT NULL DEFAULT 'MONTH',
    "quantity" INTEGER,
    "unit_price_usd" DECIMAL(12,2),
    "current_period_start" TIMESTAMP(3),
    "current_period_end" TIMESTAMP(3),
    "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
    "canceled_at" TIMESTAMP(3),
    "renewal_attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_renewal_retry_at" TIMESTAMP(3),
    "last_charge_error" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
-- Append-only charge ledger: intentionally NO updated_at column (deliberate
-- exception to the every-table-has-updated_at convention — charge rows are
-- immutable).
CREATE TABLE "billing_charges" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "billing_account_id" INTEGER NOT NULL,
    "billing_subscription_id" INTEGER,
    "kind" "BillingChargeKind" NOT NULL,
    "product_key" VARCHAR(96),
    "stripe_payment_intent_id" VARCHAR(64) NOT NULL,
    "amount_usd" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'usd',
    "status" "BillingChargeStatus" NOT NULL,
    "description" TEXT,
    "seat_count" INTEGER,
    "period_start" TIMESTAMP(3),
    "period_end" TIMESTAMP(3),
    "card_brand" VARCHAR(32),
    "card_last4" VARCHAR(4),
    "failure_message" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
-- Append-only AI credit ledger: intentionally NO updated_at column (deliberate
-- exception — ledger entries are immutable).
CREATE TABLE "ai_credit_ledger_entries" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "amount_credits" DECIMAL(12,6) NOT NULL,
    "balance_after_credits" DECIMAL(12,6) NOT NULL,
    "transaction_type" "AiCreditTransactionType" NOT NULL,
    "reason" TEXT NOT NULL,
    "stripe_payment_intent_id" VARCHAR(64),
    "usage_request_id" VARCHAR(64),
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_credit_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_plans_key_key" ON "billing_plans"("key");

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_external_id_key" ON "billing_accounts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_user_id_key" ON "billing_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_organization_id_key" ON "billing_accounts"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_stripe_customer_id_key" ON "billing_accounts"("stripe_customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_subscriptions_external_id_key" ON "billing_subscriptions"("external_id");

-- CreateIndex
CREATE INDEX "billing_subscriptions_billing_account_id_product_key_idx" ON "billing_subscriptions"("billing_account_id", "product_key");

-- CreateIndex
CREATE UNIQUE INDEX "billing_charges_external_id_key" ON "billing_charges"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_charges_stripe_payment_intent_id_key" ON "billing_charges"("stripe_payment_intent_id");

-- CreateIndex
CREATE INDEX "billing_charges_billing_account_id_created_at_idx" ON "billing_charges"("billing_account_id", "created_at");

-- CreateIndex
-- Supports subscription-scoped charge lookups and the ON DELETE SET NULL
-- back-fill below, so neither sequential-scans this append-only table.
CREATE INDEX "billing_charges_billing_subscription_id_idx" ON "billing_charges"("billing_subscription_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_ledger_entries_external_id_key" ON "ai_credit_ledger_entries"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_ledger_entries_stripe_payment_intent_id_key" ON "ai_credit_ledger_entries"("stripe_payment_intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_ledger_entries_usage_request_id_key" ON "ai_credit_ledger_entries"("usage_request_id");

-- CreateIndex
CREATE INDEX "ai_credit_ledger_entries_user_id_created_at_idx" ON "ai_credit_ledger_entries"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_credit_ledger_entries_organization_id_created_at_idx" ON "ai_credit_ledger_entries"("organization_id", "created_at");

-- ---------------------------------------------------------------------------
-- Owner FKs: ON DELETE RESTRICT (NOT CASCADE).
--
-- Financial + audit records (billing_accounts -> billing_subscriptions /
-- billing_charges, and ai_credit_ledger_entries) must survive user/org
-- deletion for accounting, tax, and dispute purposes. Cascading here would let
-- an org OWNER permanently destroy the entire payment/charge/credit audit trail
-- by deleting their org (reachable today via DELETE /api/account/organizations/
-- [orgId] -> deleteOrganization()). RESTRICT instead blocks the delete until the
-- billing account / ledger is explicitly torn down or anonymized.
--
-- Inert today (no billing rows exist yet — this is the schema-only keystone
-- migration); downstream billing-teardown work (T7+) must clear these rows
-- before account deletion. The account -> subscriptions/charges FKs below stay
-- CASCADE so an intentional billing-account teardown still cleans up its own
-- children.
-- ---------------------------------------------------------------------------

-- AddForeignKey
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscriptions_billing_account_id_fkey" FOREIGN KEY ("billing_account_id") REFERENCES "billing_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_billing_account_id_fkey" FOREIGN KEY ("billing_account_id") REFERENCES "billing_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_billing_subscription_id_fkey" FOREIGN KEY ("billing_subscription_id") REFERENCES "billing_subscriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey (RESTRICT — preserve the credit audit trail; see note above)
ALTER TABLE "ai_credit_ledger_entries" ADD CONSTRAINT "ai_credit_ledger_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (RESTRICT — preserve the credit audit trail; see note above)
ALTER TABLE "ai_credit_ledger_entries" ADD CONSTRAINT "ai_credit_ledger_entries_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Partial unique index: at most one LIVE subscription per (account, product).
--
-- Prisma cannot express a partial (WHERE) index, so the schema declares a plain
-- @@unique([billingAccountId, productKey], map:
-- "billing_subscriptions_active_product_key_key") and the WHERE clause is
-- hand-written here under the SAME name. `prisma migrate diff` ignores the WHERE
-- predicate and matches on name + columns + uniqueness, so this stays clean.
--
-- Do NOT weaken the schema declaration to a non-unique @@index — that would
-- drift. The separate non-unique billing_subscriptions_..._product_key_idx
-- above serves history scans across CANCELED rows, which this partial index does
-- not cover.
--
-- NOTE: `prisma db push` (portal E2E path) materializes the schema @@unique as a
-- FULL unique index (no WHERE), stricter than prod's partial index here. Inert
-- today (no billing E2E), but a future E2E creating CANCELED + ACTIVE on the
-- same (account, product_key) would false-reject under db-push while prod allows
-- it.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "billing_subscriptions_active_product_key_key"
    ON "billing_subscriptions"("billing_account_id", "product_key")
    WHERE "status" IN ('TRIALING', 'ACTIVE', 'PAST_DUE');

-- ---------------------------------------------------------------------------
-- Owner XOR CHECK constraints: ownership is exactly one of user / org.
-- num_nonnulls(...) = 1 rejects both-set and both-null. Prisma schema language
-- cannot express CHECK constraints, so these are hand-written.
-- ---------------------------------------------------------------------------
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_owner_exactly_one_check"
    CHECK (num_nonnulls("user_id", "organization_id") = 1);

ALTER TABLE "ai_credit_ledger_entries" ADD CONSTRAINT "ai_credit_ledger_entries_owner_exactly_one_check"
    CHECK (num_nonnulls("user_id", "organization_id") = 1);

-- ---------------------------------------------------------------------------
-- Seed the plan catalog (config-as-data). Idempotent via ON CONFLICT so re-runs
-- are no-ops. Economics are editable later via SQL / admin API without a deploy.
--
-- creditAllotmentCredits = 1/2 x monthlyPriceUsd (1 credit = $1) -> 0 / 5 / 8.
-- dailyDripCapCredits = 0 for all plans. Business is per-seat at $16/seat (so
-- 1/2 price lands on a round 8). This seed MUST stay in sync with
-- BILLING_PLAN_SEED in src/lib/billing/catalog.ts.
-- ---------------------------------------------------------------------------
INSERT INTO "billing_plans"
  ("key","display_name","billing_model","monthly_price_usd",
   "credit_allotment_credits","daily_drip_cap_credits","capabilities",
   "visibility","sort_order","active")
VALUES
  ('free',       'Free',      'FLAT',      0, 0, 0, '[]'::jsonb,                                              'PUBLIC', 0, true),
  ('individual', 'Developer', 'FLAT',     10, 5, 0, '["data_sync_control"]'::jsonb,                          'PUBLIC', 1, true),
  ('business',   'Business',  'PER_SEAT', 16, 8, 0, '["data_sync_control","teams","org_credit_pool"]'::jsonb, 'PUBLIC', 2, true)
ON CONFLICT ("key") DO NOTHING;
