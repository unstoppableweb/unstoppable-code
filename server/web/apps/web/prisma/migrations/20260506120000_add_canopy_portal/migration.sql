-- CreateEnum
CREATE TYPE "PortalSessionStatus" AS ENUM ('PENDING_AUTH', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "PortalConnectionStatus" AS ENUM ('PENDING', 'ACTIVE', 'RECONNECTING', 'INACTIVE', 'ENDED');

-- CreateEnum
CREATE TYPE "PortalCommandStatus" AS ENUM ('QUEUED', 'DELIVERED', 'COMPLETED', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PortalAuthAttemptResult" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'RATE_LIMITED');

-- CreateEnum
CREATE TYPE "PortalChatScope" AS ENUM ('WORKTREE', 'STANDALONE');

-- CreateTable
CREATE TABLE "portal_sessions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "api_key_id" INTEGER,
    "status" "PortalSessionStatus" NOT NULL DEFAULT 'PENDING_AUTH',
    "client_device_id" TEXT NOT NULL,
    "client_name" TEXT NOT NULL,
    "client_version" TEXT,
    "client_hostname" TEXT,
    "capabilities" JSONB,
    "connection_status" "PortalConnectionStatus" NOT NULL DEFAULT 'PENDING',
    "pending_expires_at" TIMESTAMP(3) NOT NULL,
    "activated_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "ended_reason" TEXT,
    "last_seen_at" TIMESTAMP(3),
    "stale_inactive_at" TIMESTAMP(3),
    "next_command_seq" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "portal_auth_attempts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "session_id" INTEGER,
    "fanned_out_command_count" INTEGER NOT NULL DEFAULT 0,
    "resolved_command_count" INTEGER NOT NULL DEFAULT 0,
    "result" "PortalAuthAttemptResult" NOT NULL DEFAULT 'PENDING',
    "ip" TEXT,
    "user_agent" TEXT,
    "resolved_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_auth_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "portal_commands" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "session_id" INTEGER NOT NULL,
    "sequence_number" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "target" JSONB,
    "payload" JSONB NOT NULL,
    "status" "PortalCommandStatus" NOT NULL DEFAULT 'QUEUED',
    "error" TEXT,
    "error_message" TEXT,
    "response" JSONB,
    "result" JSONB,
    "expires_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_commands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "portal_events" (
    "id" SERIAL NOT NULL,
    "session_id" INTEGER NOT NULL,
    "client_event_id" TEXT NOT NULL,
    "command_id" UUID,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "portal_cached_entities" (
    "id" SERIAL NOT NULL,
    "session_id" INTEGER NOT NULL,
    "entity_type" TEXT NOT NULL,
    "local_id" TEXT NOT NULL,
    "parent_local_id" TEXT,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_cached_entities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "portal_chat_messages" (
    "id" SERIAL NOT NULL,
    "session_id" INTEGER NOT NULL,
    "scope" "PortalChatScope" NOT NULL,
    "local_chat_id" TEXT NOT NULL,
    "local_message_id" TEXT NOT NULL,
    "workspace_local_id" TEXT,
    "worktree_local_id" TEXT,
    "role" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "parts" JSONB,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "portal_sessions_external_id_key" ON "portal_sessions"("external_id");

-- CreateIndex
CREATE INDEX "portal_sessions_user_id_status_idx" ON "portal_sessions"("user_id", "status");

-- CreateIndex
CREATE INDEX "portal_sessions_user_id_connection_status_idx" ON "portal_sessions"("user_id", "connection_status");

-- CreateIndex
CREATE INDEX "portal_sessions_client_device_id_status_idx" ON "portal_sessions"("client_device_id", "status");

-- CreateIndex
CREATE INDEX "portal_sessions_pending_expires_at_idx" ON "portal_sessions"("pending_expires_at");

-- CreateIndex
CREATE INDEX "portal_sessions_last_seen_at_idx" ON "portal_sessions"("last_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "portal_auth_attempts_external_id_key" ON "portal_auth_attempts"("external_id");

-- CreateIndex
CREATE INDEX "portal_auth_attempts_user_id_result_created_at_idx" ON "portal_auth_attempts"("user_id", "result", "created_at");

-- CreateIndex
CREATE INDEX "portal_auth_attempts_user_id_created_at_idx" ON "portal_auth_attempts"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "portal_commands_external_id_key" ON "portal_commands"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "portal_commands_session_id_sequence_number_key" ON "portal_commands"("session_id", "sequence_number");

-- CreateIndex
CREATE INDEX "portal_commands_session_id_id_idx" ON "portal_commands"("session_id", "id");

-- CreateIndex
CREATE INDEX "portal_commands_session_id_sequence_number_idx" ON "portal_commands"("session_id", "sequence_number");

-- CreateIndex
CREATE INDEX "portal_commands_session_id_status_idx" ON "portal_commands"("session_id", "status");

-- CreateIndex
CREATE INDEX "portal_commands_expires_at_idx" ON "portal_commands"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "portal_events_session_id_client_event_id_key" ON "portal_events"("session_id", "client_event_id");

-- CreateIndex
CREATE INDEX "portal_events_session_id_id_idx" ON "portal_events"("session_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "portal_cached_entities_session_id_entity_type_local_id_key" ON "portal_cached_entities"("session_id", "entity_type", "local_id");

-- CreateIndex
CREATE INDEX "portal_cached_entities_session_id_entity_type_idx" ON "portal_cached_entities"("session_id", "entity_type");

-- CreateIndex
CREATE UNIQUE INDEX "portal_chat_messages_session_id_scope_local_chat_id_local_message_id_key" ON "portal_chat_messages"("session_id", "scope", "local_chat_id", "local_message_id");

-- CreateIndex
CREATE INDEX "portal_chat_messages_session_id_scope_local_chat_id_occurred_at_idx" ON "portal_chat_messages"("session_id", "scope", "local_chat_id", "occurred_at");

-- AddForeignKey
ALTER TABLE "portal_sessions" ADD CONSTRAINT "portal_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_sessions" ADD CONSTRAINT "portal_sessions_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "user_api_keys"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_auth_attempts" ADD CONSTRAINT "portal_auth_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_auth_attempts" ADD CONSTRAINT "portal_auth_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_commands" ADD CONSTRAINT "portal_commands_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_events" ADD CONSTRAINT "portal_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_cached_entities" ADD CONSTRAINT "portal_cached_entities_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "portal_chat_messages" ADD CONSTRAINT "portal_chat_messages_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
