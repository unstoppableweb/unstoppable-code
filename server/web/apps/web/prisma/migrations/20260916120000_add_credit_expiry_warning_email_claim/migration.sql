-- Producer-side send-once claim for CAN-1742. The credit ledger is published
-- whole-table to Datastream, so this additive column is picked up automatically
-- and requires no manual publication migration.
ALTER TABLE "ai_credit_ledger_entries"
  ADD COLUMN "expiry_warning_email_queued_at" TIMESTAMP(3),
  ADD COLUMN "expiry_warning_email_retry_at" TIMESTAMP(3);
