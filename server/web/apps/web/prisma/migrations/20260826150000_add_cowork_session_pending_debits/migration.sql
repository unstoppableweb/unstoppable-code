-- Durable retry queue for delivered cowork proxy turns whose ledger debit fails.
-- Operational billing state; intentionally excluded from datastream_publication.
CREATE TABLE "cowork_session_pending_debits" (
  "id" SERIAL NOT NULL,
  "usage_request_id" VARCHAR(64) NOT NULL,
  "user_id" INTEGER NOT NULL,
  "api_key_id" INTEGER NOT NULL,
  "core_session_id" VARCHAR(256),
  "amount_credits" DECIMAL(12,6) NOT NULL,
  "metadata" JSONB NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "cowork_session_pending_debits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cowork_session_pending_debits_usage_request_id_key"
  ON "cowork_session_pending_debits"("usage_request_id");

CREATE INDEX "cowork_session_pending_debits_user_id_idx"
  ON "cowork_session_pending_debits"("user_id");

CREATE INDEX "cowork_session_pending_debits_created_at_idx"
  ON "cowork_session_pending_debits"("created_at");

ALTER TABLE "cowork_session_pending_debits"
  ADD CONSTRAINT "cowork_session_pending_debits_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
