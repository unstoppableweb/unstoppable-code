-- Personal workflow webhooks: bindings (the hosted routing projection), the
-- durable request queue and the lifecycle event outbox, plus a token purpose
-- and binding on the personal webhook's tokens. Additive only: new tables,
-- and two new columns on "channel_webhook_tokens" (a defaulted NOT NULL
-- purpose that backfills every existing token to 'message', and a nullable
-- binding reference). No existing column is renamed, altered or dropped.

-- AlterTable
ALTER TABLE "channel_webhook_tokens" ADD COLUMN "purpose" VARCHAR(16) NOT NULL DEFAULT 'message',
ADD COLUMN "workflow_binding_id" INTEGER;

-- CreateTable
CREATE TABLE "workflow_webhook_bindings" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "creation_key" UUID NOT NULL,
    "pending_publication_key" UUID,
    "name" VARCHAR(64) NOT NULL,
    "state" VARCHAR(16) NOT NULL,
    "workflow_key" VARCHAR(1024) NOT NULL,
    "workflow_ref" JSONB NOT NULL,
    "workflow_name" VARCHAR(256) NOT NULL DEFAULT '',
    "destination" JSONB NOT NULL,
    "destination_label" VARCHAR(512) NOT NULL DEFAULT '',
    "revision" VARCHAR(64),
    "definition_revision" VARCHAR(64),
    "current_definition_revision" VARCHAR(64),
    "manifest" JSONB,
    "outputs" JSONB NOT NULL,
    "queue_busy" VARCHAR(16) NOT NULL,
    "queue_offline" VARCHAR(16) NOT NULL,
    "queue_deadline_ms" INTEGER NOT NULL,
    "pending_config_enc" TEXT,
    "pending_config_key_version" VARCHAR(16),
    "publication_error" VARCHAR(500),
    "active_request_id" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_webhook_bindings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_webhook_requests" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "binding_id" INTEGER NOT NULL,
    "token_id" INTEGER NOT NULL,
    "key_hash" VARCHAR(64) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "binding_revision" VARCHAR(64) NOT NULL,
    "state" VARCHAR(24) NOT NULL,
    "queue_reason" VARCHAR(16),
    "pause_reasons" JSONB NOT NULL DEFAULT '[]',
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "inputs_enc" TEXT,
    "inputs_key_version" VARCHAR(16),
    "callback_url_enc" TEXT,
    "callback_url_key_version" VARCHAR(16),
    "deadline_at" TIMESTAMPTZ(3) NOT NULL,
    "execution_id" VARCHAR(128),
    "execution_status" VARCHAR(16),
    "execution_revision" BIGINT,
    "project_id" VARCHAR(256),
    "worktree_id" VARCHAR(256),
    "outputs_state" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "outputs_enc" TEXT,
    "outputs_key_version" VARCHAR(16),
    "results_expired_at" TIMESTAMPTZ(3),
    "error_code" VARCHAR(48),
    "error_message" VARCHAR(500),
    "start_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_poll_at" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_webhook_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_webhook_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "request_id" BIGINT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "type" VARCHAR(32) NOT NULL,
    "body_enc" TEXT,
    "key_version" VARCHAR(16),
    "callback_status" VARCHAR(16) NOT NULL DEFAULT 'none',
    "callback_attempts" INTEGER NOT NULL DEFAULT 0,
    "callback_next_at" TIMESTAMPTZ(3),
    "callback_claimed_till" TIMESTAMPTZ(3),
    "callback_last_error" VARCHAR(48),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_webhook_tokens_binding_active_idx" ON "channel_webhook_tokens"("workflow_binding_id", "revoked_at");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_bindings_external_id_key" ON "workflow_webhook_bindings"("external_id");

-- CreateIndex
CREATE INDEX "workflow_webhook_bindings_user_workflow_idx" ON "workflow_webhook_bindings"("user_id", "workflow_key");

-- CreateIndex
CREATE INDEX "workflow_webhook_bindings_identity_idx" ON "workflow_webhook_bindings"("agent_remote_identity_id");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_bindings_user_creation_uq" ON "workflow_webhook_bindings"("user_id", "creation_key");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_requests_external_id_key" ON "workflow_webhook_requests"("external_id");

-- CreateIndex
CREATE INDEX "workflow_webhook_requests_binding_state_idx" ON "workflow_webhook_requests"("binding_id", "state", "id");

-- CreateIndex
CREATE INDEX "workflow_webhook_requests_state_poll_idx" ON "workflow_webhook_requests"("state", "next_poll_at");

-- CreateIndex
CREATE INDEX "workflow_webhook_requests_token_created_idx" ON "workflow_webhook_requests"("token_id", "created_at");

-- CreateIndex
CREATE INDEX "workflow_webhook_requests_finished_idx" ON "workflow_webhook_requests"("finished_at");

-- CreateIndex
CREATE INDEX "workflow_webhook_requests_created_idx" ON "workflow_webhook_requests"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_requests_idempotency_uq" ON "workflow_webhook_requests"("token_id", "binding_id", "key_hash");

-- Backstop for the binding slot, which the workers set under the binding's
-- advisory lock: at most one request per binding in a slot-holding state.
-- Prisma has no partial unique index, so it lives only here.
CREATE UNIQUE INDEX "workflow_webhook_requests_one_active_uq" ON "workflow_webhook_requests"("binding_id")
    WHERE "state" IN ('starting', 'running', 'needs_approval', 'waiting_for_input', 'reconciling');

-- CreateIndex
CREATE INDEX "workflow_webhook_events_callback_due_idx" ON "workflow_webhook_events"("callback_status", "callback_next_at");

-- CreateIndex
CREATE INDEX "workflow_webhook_events_created_idx" ON "workflow_webhook_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_events_external_id_key" ON "workflow_webhook_events"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_webhook_events_request_sequence_uq" ON "workflow_webhook_events"("request_id", "sequence");

-- AddForeignKey
ALTER TABLE "channel_webhook_tokens" ADD CONSTRAINT "channel_webhook_tokens_workflow_binding_id_fkey" FOREIGN KEY ("workflow_binding_id") REFERENCES "workflow_webhook_bindings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_webhook_bindings" ADD CONSTRAINT "workflow_webhook_bindings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_webhook_bindings" ADD CONSTRAINT "workflow_webhook_bindings_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_webhook_requests" ADD CONSTRAINT "workflow_webhook_requests_binding_id_fkey" FOREIGN KEY ("binding_id") REFERENCES "workflow_webhook_bindings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_webhook_requests" ADD CONSTRAINT "workflow_webhook_requests_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "channel_webhook_tokens"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_webhook_events" ADD CONSTRAINT "workflow_webhook_events_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "workflow_webhook_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
