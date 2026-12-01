-- Agent Ledger mirror (phase 12). Desktops push each Ledger scope's outbox
-- into these tables, and the Feed searches them.
--
-- Additive only: seven enums and seven tables, with no change to an existing
-- table. Nothing writes to them until the desktop producer ships.
--
-- These tables are intentionally excluded from `datastream_publication`. They
-- hold entry text and live authorization state (which organization can read a
-- scope right now), and analytics must not keep a copy after access ends. No
-- manual publication migration or Datastream configuration change is needed.

-- CreateEnum
CREATE TYPE "LedgerScopeKind" AS ENUM ('CODE_WORKTREE', 'COWORK_ENTRY', 'ADVISOR_ENTRY');

-- CreateEnum
CREATE TYPE "LedgerScopeState" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "LedgerActorKind" AS ENUM ('USER', 'CHAT', 'PIPELINE_AGENT', 'MANAGED_DELEGATION', 'BACKGROUND', 'LEDGER_SIDECAR');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('TASK', 'ACTION', 'DECISION', 'OBSERVATION', 'SUMMARY');

-- CreateEnum
CREATE TYPE "LedgerEntryStatus" AS ENUM ('TODO', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'BLOCKED', 'NEEDS_REVIEW', 'INFO');

-- CreateEnum
CREATE TYPE "LedgerAttributionKind" AS ENUM ('SELF_REPORTED', 'USER', 'SYSTEM', 'SIDECAR');

-- CreateEnum
CREATE TYPE "LedgerReplicationEventKind" AS ENUM ('SCOPE_REGISTERED', 'ACTOR_REGISTERED', 'ENTRY_REVISION', 'SCOPE_ARCHIVED', 'SCOPE_RESTORED');

-- CreateTable
CREATE TABLE "ledger_scopes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "kind" "LedgerScopeKind" NOT NULL,
    "state" "LedgerScopeState" NOT NULL DEFAULT 'ACTIVE',
    "authority_id" VARCHAR(512),
    "writer_device_id" VARCHAR(128) NOT NULL,
    "writer_installation_generation" INTEGER NOT NULL,
    "writer_nonce" UUID NOT NULL,
    "writer_epoch" INTEGER NOT NULL DEFAULT 1,
    "device_label" VARCHAR(256) NOT NULL,
    "superseded_writer_sessions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "acknowledged_sequence" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_scope_audiences" (
    "id" SERIAL NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_scope_audiences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_merged_accounts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_merged_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_actors" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "kind" "LedgerActorKind" NOT NULL,
    "display_name" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_actors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "author_actor_id" INTEGER NOT NULL,
    "owner_actor_id" INTEGER NOT NULL,
    "type" "LedgerEntryType" NOT NULL,
    "status" "LedgerEntryStatus" NOT NULL,
    "attribution_kind" "LedgerAttributionKind" NOT NULL,
    "revision" INTEGER NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "content" VARCHAR(1000) NOT NULL,
    "highlights_text" VARCHAR(512) NOT NULL,
    -- Not a plain column as Prisma would emit it: kept current by PostgreSQL.
    -- The 'simple' configuration folds case and keeps diacritics, without
    -- stemming, matching the desktop's literal search.
    "search_vector" tsvector GENERATED ALWAYS AS (
        to_tsvector(
            'simple',
            "title" || ' ' || "content" || ' ' || "highlights_text"
        )
    ) STORED,
    "supersedes_entry_external_id" UUID,
    "entry_created_at" TIMESTAMP(3) NOT NULL,
    "entry_updated_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entry_versions" (
    "id" BIGSERIAL NOT NULL,
    "entry_id" INTEGER NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "scope_sequence" BIGINT NOT NULL,
    "status" "LedgerEntryStatus" NOT NULL,
    "owner_actor_id" INTEGER NOT NULL,
    "entry_updated_at" TIMESTAMP(3) NOT NULL,
    "entry_json" JSONB NOT NULL,
    "mutation_json" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entry_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_replication_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "scope_sequence" BIGINT NOT NULL,
    "kind" "LedgerReplicationEventKind" NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "writer_epoch" INTEGER NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_replication_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_scopes_external_id_key" ON "ledger_scopes"("external_id");

-- CreateIndex
CREATE INDEX "ledger_scopes_user_id_state_idx" ON "ledger_scopes"("user_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_scope_audiences_scope_id_key" ON "ledger_scope_audiences"("scope_id");

-- CreateIndex
CREATE INDEX "ledger_scope_audiences_organization_id_expires_at_idx" ON "ledger_scope_audiences"("organization_id", "expires_at");

-- CreateIndex
CREATE INDEX "ledger_scope_audiences_tracked_workspace_org_idx" ON "ledger_scope_audiences"("tracked_workspace_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_merged_accounts_external_id_key" ON "ledger_merged_accounts"("external_id");

-- CreateIndex
CREATE INDEX "ledger_merged_accounts_user_id_idx" ON "ledger_merged_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_actors_scope_id_external_id_key" ON "ledger_actors"("scope_id", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_actors_scope_id_id_key" ON "ledger_actors"("scope_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_external_id_key" ON "ledger_entries"("external_id");

-- CreateIndex
CREATE INDEX "ledger_entries_scope_id_entry_created_at_external_id_idx" ON "ledger_entries"("scope_id", "entry_created_at", "external_id");

-- CreateIndex
CREATE INDEX "ledger_entries_scope_id_owner_actor_id_status_idx" ON "ledger_entries"("scope_id", "owner_actor_id", "status");

-- CreateIndex
CREATE INDEX "ledger_entries_scope_id_author_actor_id_idx" ON "ledger_entries"("scope_id", "author_actor_id");

-- CreateIndex
CREATE INDEX "ledger_entry_versions_scope_id_id_idx" ON "ledger_entry_versions"("scope_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entry_versions_entry_id_revision_key" ON "ledger_entry_versions"("entry_id", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_replication_events_external_id_key" ON "ledger_replication_events"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_replication_events_scope_id_scope_sequence_key" ON "ledger_replication_events"("scope_id", "scope_sequence");

-- AddForeignKey
ALTER TABLE "ledger_scopes" ADD CONSTRAINT "ledger_scopes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_scope_audiences" ADD CONSTRAINT "ledger_scope_audiences_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_scope_audiences" ADD CONSTRAINT "ledger_scope_audiences_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_scope_audiences" ADD CONSTRAINT "ledger_scope_audiences_tracked_workspace_org_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ledger_merged_accounts" ADD CONSTRAINT "ledger_merged_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_actors" ADD CONSTRAINT "ledger_actors_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_author_fkey" FOREIGN KEY ("scope_id", "author_actor_id") REFERENCES "ledger_actors"("scope_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_owner_fkey" FOREIGN KEY ("scope_id", "owner_actor_id") REFERENCES "ledger_actors"("scope_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry_versions" ADD CONSTRAINT "ledger_entry_versions_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "ledger_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry_versions" ADD CONSTRAINT "ledger_entry_versions_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry_versions" ADD CONSTRAINT "ledger_entry_versions_owner_fkey" FOREIGN KEY ("scope_id", "owner_actor_id") REFERENCES "ledger_actors"("scope_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_replication_events" ADD CONSTRAINT "ledger_replication_events_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Text search over title, content and highlights. Prisma cannot declare an
-- index on the generated tsvector column, so it is created here.
CREATE INDEX "ledger_entries_search_vector_idx" ON "ledger_entries" USING GIN ("search_vector");
