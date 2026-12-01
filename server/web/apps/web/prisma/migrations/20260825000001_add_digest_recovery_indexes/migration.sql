-- Minute-level digest recovery queries four independently bounded eligibility
-- arms. These indexes keep the CronJob off a full digests-table scan.
--
-- Datastream: indexes do not change table shape, publication membership, or
-- replicated columns, so no publication or infrastructure mutation is needed.
CREATE INDEX "digests_requeue_requested_at_idx"
  ON "digests"("requeue_requested_at");

CREATE INDEX "digests_status_generation_claimed_at_idx"
  ON "digests"("status", "generation_claimed_at");

CREATE INDEX "digests_status_email_claimed_at_idx"
  ON "digests"("status", "email_claimed_at");

CREATE INDEX "digests_status_updated_at_idx"
  ON "digests"("status", "updated_at");
