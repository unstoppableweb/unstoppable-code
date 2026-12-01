-- Record non-billable reconciliation dispositions durably when an in-request
-- finalization fails. This operational table remains intentionally excluded
-- from datastream_publication, so no manual publication migration is needed.
ALTER TABLE "cowork_session_pending_debits"
  ADD COLUMN "disposition" VARCHAR(32),
  ADD COLUMN "session_spend_adjustment_credits" DECIMAL(12, 6);
