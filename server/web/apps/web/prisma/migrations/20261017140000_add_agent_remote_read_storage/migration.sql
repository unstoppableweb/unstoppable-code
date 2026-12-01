-- CreateEnum
CREATE TYPE "AgentRemoteEntityKind" AS ENUM ('PROJECT', 'TASK', 'TURN', 'MESSAGE', 'QUESTION', 'WORKTREE', 'FILE', 'PLAN', 'PIPELINE', 'PIPELINE_RUN', 'RECEIPT', 'PLUGIN', 'SKILL', 'COLLECTION', 'MCP_SERVER');

-- CreateTable
CREATE TABLE "agent_remote_identities" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "stable_device_identity" VARCHAR(128) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_remote_identities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_remote_identities_device_check" CHECK (length("stable_device_identity") > 0)
);

-- CreateTable
CREATE TABLE "agent_remote_entity_identities" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "entity_kind" "AgentRemoteEntityKind" NOT NULL,
    "parent_namespace" VARCHAR(2048) NOT NULL DEFAULT '',
    "local_id" VARCHAR(2048) NOT NULL,
    "qualified_local_id_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_remote_entity_identities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_remote_entity_identities_local_check" CHECK (length("local_id") > 0),
    CONSTRAINT "agent_remote_entity_identities_hash_hex_check" CHECK ("qualified_local_id_hash" ~ '^[0-9a-f]{64}$')
);

-- CreateTable
CREATE TABLE "agent_connection_live_read_windows" (
    "id" SERIAL NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "window_start" TIMESTAMPTZ(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_live_read_windows_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_connection_live_read_windows_count_check" CHECK ("count" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_identities_external_id_key" ON "agent_remote_identities"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_identities_user_device_uq" ON "agent_remote_identities"("user_id", "stable_device_identity");

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_entity_identities_external_id_key" ON "agent_remote_entity_identities"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_remote_entity_identities_remote_kind_hash_uq" ON "agent_remote_entity_identities"("agent_remote_identity_id", "entity_kind", "qualified_local_id_hash");

-- CreateIndex
CREATE UNIQUE INDEX "agent_connection_live_read_windows_agent_connection_id_wind_key" ON "agent_connection_live_read_windows"("agent_connection_id", "window_start");

-- AddForeignKey
ALTER TABLE "agent_remote_identities" ADD CONSTRAINT "agent_remote_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_remote_entity_identities" ADD CONSTRAINT "agent_remote_entity_identities_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_connection_live_read_windows" ADD CONSTRAINT "agent_connection_live_read_windows_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

