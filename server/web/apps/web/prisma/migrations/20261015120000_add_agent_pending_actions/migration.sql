-- Phase-08 confirmation storage. This operational table contains bounded action
-- arguments, outcomes and decision provenance; it is intentionally unpublished
-- to DataStream and requires no manual publication or external stream change.

-- CreateEnum
CREATE TYPE "AgentConfirmationClass" AS ENUM ('PROFILE', 'SETTINGS', 'MEMBERSHIP', 'SHARING', 'CONTENT', 'TASK', 'PIPELINE', 'DESTRUCTIVE');

-- CreateEnum
CREATE TYPE "AgentPendingActionStatus" AS ENUM ('PENDING', 'CONFIRMED', 'EXECUTED', 'FAILED', 'DECLINED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "AgentCoreErrorKind" AS ENUM ('INVALID_ARGUMENT', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'NOT_FOUND', 'ALREADY_EXISTS', 'CONFLICT', 'FAILED_PRECONDITION', 'CAPABILITY_UNAVAILABLE', 'CANCELLED', 'DEADLINE_EXCEEDED', 'UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'INTERNAL');

-- CreateEnum
CREATE TYPE "AgentRetryAdvice" AS ENUM ('NEVER', 'SAME_REQUEST', 'SAME_IDEMPOTENCY_KEY', 'AFTER_REFRESH');

-- CreateTable
CREATE TABLE "agent_pending_actions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "tool_name" VARCHAR(46) NOT NULL,
    "confirmation_class" "AgentConfirmationClass" NOT NULL,
    "status" "AgentPendingActionStatus" NOT NULL DEFAULT 'PENDING',
    "arguments" JSONB,
    "argument_hash" CHAR(64) NOT NULL,
    "idempotency_key_hash" CHAR(64),
    "connection_revision" INTEGER NOT NULL,
    "decision_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3),
    "terminal_at" TIMESTAMPTZ(3),
    "outcome_expires_at" TIMESTAMPTZ(3),
    "outcome_collected_at" TIMESTAMPTZ(3),
    "outcome" JSONB,
    "outcome_error_kind" "AgentCoreErrorKind",
    "retry_advice" "AgentRetryAdvice",
    "deciding_user_id" INTEGER,
    "deciding_session_id" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_pending_actions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_pending_actions_external_id_canonical_uuid_check" CHECK ("external_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    CONSTRAINT "agent_pending_actions_tool_name_check" CHECK ("tool_name" ~ '^[a-z][a-z0-9_]{0,45}$'),
    CONSTRAINT "agent_pending_actions_argument_hash_lower_hex64_check" CHECK ("argument_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_pending_actions_idempotency_key_hash_lower_hex64_check" CHECK ("idempotency_key_hash" IS NULL OR "idempotency_key_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_pending_actions_connection_revision_positive_check" CHECK ("connection_revision" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_pending_actions_external_id_key" ON "agent_pending_actions"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_pending_actions_idempotency_uq" ON "agent_pending_actions"("agent_connection_id", "tool_name", "idempotency_key_hash");

-- CreateIndex
CREATE INDEX "agent_pending_actions_open_hash_idx" ON "agent_pending_actions"("agent_connection_id", "tool_name", "argument_hash", "status");

-- CreateIndex
CREATE INDEX "agent_pending_actions_open_idx" ON "agent_pending_actions"("agent_connection_id", "status", "decision_expires_at");

-- CreateIndex
CREATE INDEX "agent_pending_actions_outcome_retention_idx" ON "agent_pending_actions"("status", "outcome_expires_at");

-- AddForeignKey
ALTER TABLE "agent_pending_actions" ADD CONSTRAINT "agent_pending_actions_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_pending_actions" ADD CONSTRAINT "agent_pending_actions_deciding_user_id_fkey" FOREIGN KEY ("deciding_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_pending_actions" ADD CONSTRAINT "agent_pending_actions_deciding_session_id_fkey" FOREIGN KEY ("deciding_session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
