-- REG-3058: storage for cloud agent actions, which let a cloud chat's agent
-- spawn and message other chats in its workspace and watch them finish.
--
-- `cloud_chats.spawned_by_chat_external_id` and `agent_spawn_depth` record
-- agent-spawn lineage so spawn chains stay bounded. Existing chats are
-- person-created: NULL parent and depth 0, which the defaults give them
-- without a rewrite.
--
-- `cloud_agent_action_reservations` counts admitted spawning/messaging actions
-- against the per-turn and per-user hourly limits. `cloud_agent_watchers` holds
-- chat-completion watchers that a leased poller claims through
-- (status, next_check_at) and delivers into the destination chat.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `cloud_chats` is in neither `init` nor any dated `_add_` publication
-- migration, and both new tables are operational limit and delivery state with
-- no analytics consumer. None is published, so this change needs no manual
-- publication migration and no external Datastream configuration change. The
-- User back-relations are Prisma-only.
--
-- Rollback: every object is new. Dropping the tables, the enum, and the two
-- columns removes agent-action state without touching existing chats.

-- CreateEnum
CREATE TYPE "CloudAgentWatcherStatus" AS ENUM ('ACTIVE', 'FIRING', 'DELIVERED', 'EXPIRED', 'DELIVERY_FAILED', 'DELETED');

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "agent_spawn_depth" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "spawned_by_chat_external_id" UUID;

-- CreateTable
CREATE TABLE "cloud_agent_action_reservations" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "parent_chat_external_id" UUID NOT NULL,
    "turn_key" VARCHAR(256) NOT NULL,
    "kind" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_agent_action_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_agent_watchers" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "destination_chat_external_id" UUID NOT NULL,
    "workspace_external_id" UUID NOT NULL,
    "trigger" VARCHAR(64) NOT NULL,
    "target_chat_external_id" UUID NOT NULL,
    "baseline_state_version" BIGINT,
    "baseline_turn_id" VARCHAR(256),
    "label" VARCHAR(256),
    "follow_up_instruction" TEXT,
    "status" "CloudAgentWatcherStatus" NOT NULL DEFAULT 'ACTIVE',
    "lease_owner" VARCHAR(128),
    "lease_expires_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_check_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "fired_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_agent_watchers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cloud_agent_action_reservations_user_id_created_at_idx" ON "cloud_agent_action_reservations"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "cloud_agent_action_reservations_parent_chat_external_id_tur_idx" ON "cloud_agent_action_reservations"("parent_chat_external_id", "turn_key");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_agent_watchers_external_id_key" ON "cloud_agent_watchers"("external_id");

-- CreateIndex
CREATE INDEX "cloud_agent_watchers_status_next_check_at_idx" ON "cloud_agent_watchers"("status", "next_check_at");

-- CreateIndex
CREATE INDEX "cloud_agent_watchers_destination_chat_external_id_idx" ON "cloud_agent_watchers"("destination_chat_external_id");

-- CreateIndex
CREATE INDEX "cloud_agent_watchers_owner_user_id_idx" ON "cloud_agent_watchers"("owner_user_id");

-- CreateIndex
CREATE INDEX "cloud_chats_spawned_by_chat_external_id_idx" ON "cloud_chats"("spawned_by_chat_external_id");

-- AddForeignKey
ALTER TABLE "cloud_agent_action_reservations" ADD CONSTRAINT "cloud_agent_action_reservations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_agent_watchers" ADD CONSTRAINT "cloud_agent_watchers_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
