-- CAN-1540: generic request-level idempotency key on the AI credit ledger.
-- Nullable-unique, mirroring the existing stripe_payment_intent_id / usage_request_id
-- columns so admin grant/adjust (and future M2M billing callers) can dedupe a
-- caller-supplied Idempotency-Key without overloading a semantic column.

-- AlterTable
ALTER TABLE "ai_credit_ledger_entries" ADD COLUMN "idempotency_key" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "ai_credit_ledger_entries_idempotency_key_key" ON "ai_credit_ledger_entries"("idempotency_key");
