-- CAN-9003: the channel-neutral tables the shared messaging channel core
-- reads and writes through its store ports. Additive only: new tables, no
-- existing table or column is renamed, altered or dropped.

-- CreateTable
CREATE TABLE "channel_account_links" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "external_user_id" VARCHAR(128) NOT NULL,
    "enterprise_id" VARCHAR(128),
    "realm_name" VARCHAR(120),
    "agent_remote_identity_id" INTEGER NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "linked_at" TIMESTAMPTZ(3) NOT NULL,
    "unlinked_at" TIMESTAMPTZ(3),
    "unlink_reason" VARCHAR(32),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_account_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_link_attempts" (
    "id" SERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "flow" VARCHAR(16) NOT NULL,
    "state_hash" VARCHAR(64) NOT NULL,
    "nonce_hash" VARCHAR(64),
    "user_id" INTEGER NOT NULL,
    "session_id" VARCHAR(128),
    "realm" VARCHAR(128),
    "agent_remote_identity_id" INTEGER,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_link_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_events" (
    "id" BIGSERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "event_key" VARCHAR(128) NOT NULL,
    "event_type" VARCHAR(32) NOT NULL,
    "event_time" TIMESTAMP(3) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128) NOT NULL,
    "message_id" VARCHAR(128) NOT NULL,
    "sender_id" VARCHAR(128) NOT NULL,
    "sender_realm" VARCHAR(128),
    "enterprise_id" VARCHAR(128),
    "text_enc" TEXT,
    "key_version" VARCHAR(16),
    "file_count" INTEGER NOT NULL DEFAULT 0,
    "published_at" TIMESTAMP(3),
    "publish_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_publish_attempt_at" TIMESTAMP(3),
    "abandoned_at" TIMESTAMP(3),
    "dispatch_claimed_at" TIMESTAMP(3),
    "dispatch_claim_token" UUID,
    "dispatch_attempts" INTEGER NOT NULL DEFAULT 0,
    "dispatch_send_started_at" TIMESTAMP(3),
    "dispatch_outcome" VARCHAR(48),
    "status_posted_at" TIMESTAMP(3),
    "dispatch_completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_dispatches" (
    "id" BIGSERIAL NOT NULL,
    "channel_event_id" BIGINT NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "event_key" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128) NOT NULL,
    "message_id" VARCHAR(128) NOT NULL,
    "sender_id" VARCHAR(128) NOT NULL,
    "user_id" INTEGER NOT NULL,
    "channel_account_link_id" INTEGER NOT NULL,
    "remote_id" UUID NOT NULL,
    "relay_device_id" VARCHAR(128) NOT NULL,
    "chat_id" VARCHAR(64) NOT NULL,
    "user_message_id" VARCHAR(64) NOT NULL,
    "worktree_id" VARCHAR(256),
    "delivery" VARCHAR(16),
    "sent_at" TIMESTAMPTZ(3) NOT NULL,
    "source" VARCHAR(16) NOT NULL DEFAULT 'mention',
    "reply_claim_token" UUID,
    "reply_claimed_at" TIMESTAMPTZ(3),
    "reply_attempts" INTEGER NOT NULL DEFAULT 0,
    "final_kind" VARCHAR(24),
    "final_reserved_at" TIMESTAMPTZ(3),
    "final_posted_at" TIMESTAMPTZ(3),
    "final_message_ref" VARCHAR(128),
    "approval_reserved_at" TIMESTAMPTZ(3),
    "approval_posted_at" TIMESTAMPTZ(3),
    "platform_retry_at" TIMESTAMPTZ(3),
    "reply_outcome" VARCHAR(48),
    "reply_completed_at" TIMESTAMPTZ(3),
    "follow_ups_stopped_at" TIMESTAMPTZ(3),
    "result_expected_at" TIMESTAMPTZ(3),
    "result_message_id" VARCHAR(64),
    "result_kind" VARCHAR(24),
    "result_reserved_at" TIMESTAMPTZ(3),
    "result_posted_at" TIMESTAMPTZ(3),
    "result_message_ref" VARCHAR(128),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_setup_notices" (
    "id" SERIAL NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "external_user_id" VARCHAR(128) NOT NULL,
    "last_sent_at" TIMESTAMPTZ(3) NOT NULL,
    "last_reason" VARCHAR(48) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_setup_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "channel_account_links_external_id_key" ON "channel_account_links"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_account_links_agent_connection_id_key" ON "channel_account_links"("agent_connection_id");

-- CreateIndex
CREATE INDEX "channel_account_links_user_active_idx" ON "channel_account_links"("user_id", "unlinked_at");

-- CreateIndex
CREATE INDEX "channel_account_links_identity_idx" ON "channel_account_links"("channel", "realm", "external_user_id");

-- CreateIndex
CREATE INDEX "channel_account_links_remote_identity_idx" ON "channel_account_links"("agent_remote_identity_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_link_attempts_state_hash_key" ON "channel_link_attempts"("state_hash");

-- CreateIndex
CREATE INDEX "channel_link_attempts_user_channel_idx" ON "channel_link_attempts"("user_id", "channel");

-- CreateIndex
CREATE INDEX "channel_link_attempts_identity_idx" ON "channel_link_attempts"("agent_remote_identity_id");

-- CreateIndex
CREATE INDEX "channel_link_attempts_expires_idx" ON "channel_link_attempts"("expires_at");

-- CreateIndex
CREATE INDEX "channel_events_published_at_abandoned_at_created_at_idx" ON "channel_events"("published_at", "abandoned_at", "created_at");

-- CreateIndex
CREATE INDEX "channel_events_created_at_idx" ON "channel_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_events_channel_realm_event_key_key" ON "channel_events"("channel", "realm", "event_key");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatches_channel_event_id_key" ON "channel_dispatches"("channel_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatches_user_message_id_key" ON "channel_dispatches"("user_message_id");

-- CreateIndex
CREATE INDEX "channel_dispatches_channel_realm_conversation_id_thread_id__idx" ON "channel_dispatches"("channel", "realm", "conversation_id", "thread_id", "sender_id");

-- CreateIndex
CREATE INDEX "channel_dispatches_user_id_chat_id_sent_at_idx" ON "channel_dispatches"("user_id", "chat_id", "sent_at");

-- CreateIndex
CREATE INDEX "channel_dispatches_channel_realm_conversation_id_final_mess_idx" ON "channel_dispatches"("channel", "realm", "conversation_id", "final_message_ref");

-- CreateIndex
CREATE INDEX "channel_dispatches_channel_realm_conversation_id_result_mes_idx" ON "channel_dispatches"("channel", "realm", "conversation_id", "result_message_ref");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatches_channel_realm_event_key_key" ON "channel_dispatches"("channel", "realm", "event_key");

-- CreateIndex
CREATE UNIQUE INDEX "channel_dispatches_chat_id_result_message_id_key" ON "channel_dispatches"("chat_id", "result_message_id");

-- CreateIndex
CREATE INDEX "channel_setup_notices_last_sent_at_idx" ON "channel_setup_notices"("last_sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_setup_notices_channel_realm_external_user_id_key" ON "channel_setup_notices"("channel", "realm", "external_user_id");

-- AddForeignKey
ALTER TABLE "channel_account_links" ADD CONSTRAINT "channel_account_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_account_links" ADD CONSTRAINT "channel_account_links_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_account_links" ADD CONSTRAINT "channel_account_links_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_link_attempts" ADD CONSTRAINT "channel_link_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_link_attempts" ADD CONSTRAINT "channel_link_attempts_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_dispatches" ADD CONSTRAINT "channel_dispatches_channel_event_id_fkey" FOREIGN KEY ("channel_event_id") REFERENCES "channel_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_dispatches" ADD CONSTRAINT "channel_dispatches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One active link per channel identity, and one per account and realm.
CREATE UNIQUE INDEX "channel_account_links_active_identity_uq"
  ON "channel_account_links" ("channel", "realm", "external_user_id")
  WHERE "unlinked_at" IS NULL;

CREATE UNIQUE INDEX "channel_account_links_active_user_realm_uq"
  ON "channel_account_links" ("user_id", "channel", "realm")
  WHERE "unlinked_at" IS NULL;
