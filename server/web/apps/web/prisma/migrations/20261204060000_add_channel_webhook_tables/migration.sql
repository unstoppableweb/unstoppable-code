-- CAN-9006: the personal webhook channel's tables (tokens, the messages each
-- token sent, and what the channel core posted for them). Additive only: new
-- tables, no existing table or column is renamed, altered or dropped.

-- CreateTable
CREATE TABLE "channel_webhook_tokens" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "callback_key_enc" TEXT NOT NULL,
    "callback_key_version" VARCHAR(16) NOT NULL,
    "last_used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_webhook_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_webhook_messages" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "token_id" INTEGER NOT NULL,
    "event_key" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "callback_url_enc" TEXT,
    "callback_url_key_version" VARCHAR(16),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_webhook_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_webhook_posts" (
    "id" BIGSERIAL NOT NULL,
    "message_id" BIGINT NOT NULL,
    "post_key" VARCHAR(64) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "text_enc" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL,
    "callback_status" VARCHAR(16) NOT NULL DEFAULT 'none',
    "callback_attempts" INTEGER NOT NULL DEFAULT 0,
    "callback_next_at" TIMESTAMPTZ(3),
    "callback_claimed_till" TIMESTAMPTZ(3),
    "callback_last_error" VARCHAR(48),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_webhook_posts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "channel_webhook_tokens_external_id_key" ON "channel_webhook_tokens"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_webhook_tokens_token_hash_key" ON "channel_webhook_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "channel_webhook_tokens_user_active_idx" ON "channel_webhook_tokens"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "channel_webhook_tokens_identity_idx" ON "channel_webhook_tokens"("agent_remote_identity_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_webhook_messages_external_id_key" ON "channel_webhook_messages"("external_id");

-- CreateIndex
CREATE INDEX "channel_webhook_messages_token_created_idx" ON "channel_webhook_messages"("token_id", "created_at");

-- CreateIndex
CREATE INDEX "channel_webhook_messages_created_idx" ON "channel_webhook_messages"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_webhook_messages_token_event_uq" ON "channel_webhook_messages"("token_id", "event_key");

-- CreateIndex
CREATE INDEX "channel_webhook_posts_callback_due_idx" ON "channel_webhook_posts"("callback_status", "callback_next_at");

-- CreateIndex
CREATE INDEX "channel_webhook_posts_created_idx" ON "channel_webhook_posts"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_webhook_posts_message_key_uq" ON "channel_webhook_posts"("message_id", "post_key");

-- AddForeignKey
ALTER TABLE "channel_webhook_tokens" ADD CONSTRAINT "channel_webhook_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_webhook_tokens" ADD CONSTRAINT "channel_webhook_tokens_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_webhook_messages" ADD CONSTRAINT "channel_webhook_messages_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "channel_webhook_tokens"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_webhook_posts" ADD CONSTRAINT "channel_webhook_posts_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "channel_webhook_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

