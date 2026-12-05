-- CAN-9007: what only the Discord messaging channel needs beside the
-- channel-neutral tables. Additive only: new tables, no existing table or
-- column is renamed, altered or dropped.
-- CreateTable
CREATE TABLE "discord_guild_installs" (
    "id" SERIAL NOT NULL,
    "application_id" VARCHAR(32) NOT NULL,
    "guild_id" VARCHAR(32) NOT NULL,
    "guild_name" VARCHAR(100),
    "installed_at" TIMESTAMPTZ(3) NOT NULL,
    "removed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discord_guild_installs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discord_interactions" (
    "id" BIGSERIAL NOT NULL,
    "application_id" VARCHAR(32) NOT NULL,
    "interaction_id" VARCHAR(32) NOT NULL,
    "token_enc" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "filled_by" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discord_interactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discord_gateway_sessions" (
    "id" SERIAL NOT NULL,
    "application_id" VARCHAR(32) NOT NULL,
    "shard_id" INTEGER NOT NULL DEFAULT 0,
    "session_id" VARCHAR(128),
    "resume_gateway_url" VARCHAR(256),
    "sequence" INTEGER,
    "lease_holder" VARCHAR(64),
    "lease_expires_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discord_gateway_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "discord_guild_installs_application_id_guild_id_key" ON "discord_guild_installs"("application_id", "guild_id");

-- CreateIndex
CREATE INDEX "discord_interactions_expires_at_idx" ON "discord_interactions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "discord_interactions_application_id_interaction_id_key" ON "discord_interactions"("application_id", "interaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "discord_gateway_sessions_application_id_shard_id_key" ON "discord_gateway_sessions"("application_id", "shard_id");

