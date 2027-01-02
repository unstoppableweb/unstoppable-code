CREATE TYPE "ChannelAgentPostState" AS ENUM ('SENDING', 'UNKNOWN', 'POSTED', 'FAILED');

CREATE TABLE "channel_agent_posts" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "channel_account_link_id" INTEGER NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128),
    "message_id" VARCHAR(128),
    "bot_id" VARCHAR(64),
    "source_project_id" VARCHAR(256) NOT NULL,
    "source_worktree_id" VARCHAR(256) NOT NULL,
    "source_chat_id" VARCHAR(64) NOT NULL,
    "key_hash" VARCHAR(64) NOT NULL,
    "adopted_key_hash" VARCHAR(64),
    "request_digest" VARCHAR(64) NOT NULL,
    "state" "ChannelAgentPostState" NOT NULL DEFAULT 'SENDING',
    "send_started_at" TIMESTAMPTZ(3) NOT NULL,
    "posted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_agent_posts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "channel_agent_posts_external_id_key" ON "channel_agent_posts"("external_id");

CREATE INDEX "channel_agent_posts_user_id_adopted_key_hash_idx" ON "channel_agent_posts"("user_id", "adopted_key_hash");

CREATE INDEX "channel_agent_posts_user_id_created_at_idx" ON "channel_agent_posts"("user_id", "created_at");

CREATE INDEX "channel_agent_posts_channel_realm_conversation_id_thread_id_idx" ON "channel_agent_posts"("channel", "realm", "conversation_id", "thread_id");

CREATE INDEX "channel_agent_posts_created_at_idx" ON "channel_agent_posts"("created_at");

CREATE UNIQUE INDEX "channel_agent_posts_user_id_key_hash_key" ON "channel_agent_posts"("user_id", "key_hash");

ALTER TABLE "channel_agent_posts" ADD CONSTRAINT "channel_agent_posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

