-- Stripe refund / dispute reconciliation (CAN-1033 refund follow-up).
--
-- `billing_refunds` records one row per Stripe reversal — a refund (`re_...`) or
-- a chargeback (the dispute id, `dp_...`) — against one `billing_charges` row.
-- Both flavours share the `stripe_refund_id` unique index so they occupy one
-- idempotency space and one convergent aggregate.
--
-- `billing_charges.amount_refunded_usd` is always RECOMPUTED as the SUM of that
-- charge's SUCCEEDED reversal rows, never incremented, so redelivered and
-- out-of-order Stripe events converge. `status` flips to REFUNDED only when the
-- sum covers `amount_usd`; a partial refund keeps SUCCEEDED with a non-zero
-- `amount_refunded_usd`.
--
-- Datastream: `billing_charges` is published with an EXPLICIT column list, so the
-- two new columns are added forward-only by the paired manual migration
-- `manual-migrations/20260801_add_billing_refunds_to_datastream_publication`,
-- which also adds the new `billing_refunds` table to the publication.

-- CreateEnum
CREATE TYPE "BillingRefundKind" AS ENUM ('REFUND', 'DISPUTE');

-- CreateEnum
CREATE TYPE "BillingRefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELED');

-- AlterTable
ALTER TABLE "billing_charges"
  ADD COLUMN "amount_refunded_usd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "refunded_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "billing_refunds" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "billing_charge_id" INTEGER NOT NULL,
    "stripe_refund_id" VARCHAR(64) NOT NULL,
    "kind" "BillingRefundKind" NOT NULL,
    "status" "BillingRefundStatus" NOT NULL,
    "amount_usd" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'usd',
    "reason" TEXT,
    "credits_clawed_back_credits" DECIMAL(12,6),
    "reconciled_at" TIMESTAMP(3),
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_refunds_external_id_key"
  ON "billing_refunds"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_refunds_stripe_refund_id_key"
  ON "billing_refunds"("stripe_refund_id");

-- CreateIndex
CREATE INDEX "billing_refunds_billing_charge_id_idx"
  ON "billing_refunds"("billing_charge_id");

-- AddForeignKey
ALTER TABLE "billing_refunds"
  ADD CONSTRAINT "billing_refunds_billing_charge_id_fkey"
  FOREIGN KEY ("billing_charge_id") REFERENCES "billing_charges"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
