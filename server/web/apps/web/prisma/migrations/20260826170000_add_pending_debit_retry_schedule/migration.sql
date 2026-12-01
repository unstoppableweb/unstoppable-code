-- Add retry scheduling and a terminal state to the cowork-session debit
-- outbox. The table is operational billing state and remains intentionally
-- excluded from datastream_publication.
ALTER TABLE "cowork_session_pending_debits"
  ADD COLUMN "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "dead_lettered_at" TIMESTAMP(3);

CREATE INDEX "cowork_session_pending_debits_dead_lettered_at_next_attempt_at_idx"
  ON "cowork_session_pending_debits"("dead_lettered_at", "next_attempt_at");
