-- Cloud chats and model_routing_decisions are deliberately excluded from
-- datastream_publication. Only bounded, text-free turn attribution is added to
-- the existing explicit transcript_turns publication by the paired manual
-- migration.

CREATE TYPE "ChatModelSelectionMode" AS ENUM ('MANUAL', 'AUTO');
CREATE TYPE "ModelRoutingDecisionStatus" AS ENUM ('IN_FLIGHT', 'SELECTED', 'FALLBACK');

ALTER TABLE "cloud_chats"
  ADD COLUMN "model_selection_mode" "ChatModelSelectionMode" NOT NULL DEFAULT 'MANUAL';

ALTER TABLE "transcript_turns"
  ADD COLUMN "model_routing_json" JSONB;

CREATE TABLE "model_routing_decisions" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL,
  "request_id" VARCHAR(128) NOT NULL,
  "input_digest" VARCHAR(64) NOT NULL,
  "surface" VARCHAR(16) NOT NULL,
  "captured_harness" VARCHAR(16),
  "execution_lane" VARCHAR(32) NOT NULL,
  "fallback_model_id" VARCHAR(128) NOT NULL,
  "selected_model_id" VARCHAR(128),
  "benchmark_model_id" VARCHAR(128),
  "status" "ModelRoutingDecisionStatus" NOT NULL,
  "failure_code" VARCHAR(64),
  "policy_revision" VARCHAR(64) NOT NULL,
  "gateway_generation_id" VARCHAR(256),
  "selected_probability" DECIMAL(10,9),
  "typesafe_confidence" DECIMAL(10,9),
  "input_tokens" BIGINT,
  "cost_usd" DECIMAL(18,12),
  "billed_credits" DECIMAL(18,6),
  "lease_expires_at" TIMESTAMP(3) NOT NULL,
  "completed_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "model_routing_decisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "model_routing_decisions_external_id_key"
  ON "model_routing_decisions"("external_id");
CREATE UNIQUE INDEX "model_routing_decisions_user_id_request_id_key"
  ON "model_routing_decisions"("user_id", "request_id");
CREATE INDEX "model_routing_decisions_status_lease_expires_at_idx"
  ON "model_routing_decisions"("status", "lease_expires_at");
CREATE INDEX "model_routing_decisions_expires_at_idx"
  ON "model_routing_decisions"("expires_at");

ALTER TABLE "model_routing_decisions"
  ADD CONSTRAINT "model_routing_decisions_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
