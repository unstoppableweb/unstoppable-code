-- Cloud memory sync (CAN-5183): account settings, per-project choices,
-- devices, scopes, notes, document versions, revisions, leases, the change
-- feed and usage counters, per
-- docs/planning/2026-10-27-cloud-memory-sync/README.md section 6.
--
-- Additive only: fifteen enums and ten tables, with no change to an
-- existing table. Nothing writes to them until the memory sync routes ship
-- behind `canopy-memory-sync-enabled`, which is off by default.
--
-- These tables are intentionally excluded from `datastream_publication`. They
-- hold personal memory content (envelope-encrypted, beside keyed digests) and
-- live coordination state (leases, device sessions, feed positions), and
-- analytics must not keep a copy after a purge. No manual publication
-- migration or Datastream configuration change is needed.

-- CreateEnum
CREATE TYPE "MemorySyncMode" AS ENUM ('SYNC', 'DEVICE_ONLY');

-- CreateEnum
CREATE TYPE "MemoryServerConsolidationConsent" AS ENUM ('ALLOWED', 'DISALLOWED');

-- CreateEnum
CREATE TYPE "MemoryScopeServerConsolidation" AS ENUM ('INHERIT', 'ALLOWED', 'DISALLOWED');

-- CreateEnum
CREATE TYPE "MemoryScopeKind" AS ENUM ('USER', 'PROJECT');

-- CreateEnum
CREATE TYPE "MemoryScopeSyncState" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "MemoryNoteKind" AS ENUM ('INBOX', 'IMPORT');

-- CreateEnum
CREATE TYPE "MemoryNoteState" AS ENUM ('PENDING', 'CONSOLIDATED', 'WITHHELD', 'TOMBSTONED');

-- CreateEnum
CREATE TYPE "MemoryNoteClosedReason" AS ENUM ('CONSOLIDATED', 'TOMBSTONED', 'SUPERSEDED', 'WITHHELD');

-- CreateEnum
CREATE TYPE "MemoryNoteRemovalReason" AS ENUM ('TOMBSTONED', 'SUPERSEDED', 'WITHHELD');

-- CreateEnum
CREATE TYPE "MemoryRevisionKind" AS ENUM ('CONSOLIDATION', 'MANUAL_EDIT', 'RESTORE', 'IMPORT', 'MERGE', 'MIGRATION');

-- CreateEnum
CREATE TYPE "MemoryHolderKind" AS ENUM ('DESKTOP', 'CLOUD', 'WEB');

-- CreateEnum
CREATE TYPE "MemoryLeaseState" AS ENUM ('ACTIVE', 'RELEASED');

-- CreateEnum
CREATE TYPE "MemoryLeaseReason" AS ENUM ('SCHEDULED', 'MANUAL', 'REBUILD', 'FIRST_ENABLE');

-- CreateEnum
CREATE TYPE "MemoryLeaseReleaseOutcome" AS ENUM ('COMMITTED', 'CLEAN', 'ABANDONED', 'FAILED');

-- CreateEnum
CREATE TYPE "MemoryChangeKind" AS ENUM ('NOTE_PUT', 'NOTE_REMOVED', 'REVISION', 'SCOPE_UPDATED');

-- CreateTable
CREATE TABLE "memory_sync_settings" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabled_at" TIMESTAMP(3),
    "user_scope_mode" "MemorySyncMode" NOT NULL DEFAULT 'SYNC',
    "default_project_scope_mode" "MemorySyncMode" NOT NULL DEFAULT 'SYNC',
    "server_consolidation" "MemoryServerConsolidationConsent" NOT NULL DEFAULT 'ALLOWED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_project_preferences" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "mode" "MemorySyncMode" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_project_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_devices" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "device_id" UUID NOT NULL,
    "installation_generation" INTEGER NOT NULL,
    "session_id" UUID NOT NULL,
    "session_nonce" UUID NOT NULL,
    "label" VARCHAR(256) NOT NULL,
    "platform" VARCHAR(16) NOT NULL,
    "app_version" VARCHAR(64) NOT NULL,
    "protocol_version" INTEGER NOT NULL,
    "last_seen_at" TIMESTAMP(3) NOT NULL,
    "superseded_sessions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_scopes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "kind" "MemoryScopeKind" NOT NULL,
    "project_external_id" UUID,
    "tracked_workspace_id" INTEGER,
    "orphaned_at" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "change_seq" BIGINT NOT NULL DEFAULT 0,
    "feed_generation" INTEGER NOT NULL DEFAULT 1,
    "feed_pruned_through_seq" BIGINT NOT NULL DEFAULT 0,
    "lease_epoch" INTEGER NOT NULL DEFAULT 0,
    "sync_state" "MemoryScopeSyncState" NOT NULL DEFAULT 'ACTIVE',
    "suspended_at" TIMESTAMP(3),
    "suspended_reason" VARCHAR(256),
    "server_consolidation" "MemoryScopeServerConsolidation" NOT NULL DEFAULT 'INHERIT',
    "usage_tracking_since" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "oldest_pending_at" TIMESTAMP(3),
    "last_consolidated_at" TIMESTAMP(3),
    "stored_bytes" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_notes" (
    "id" BIGSERIAL NOT NULL,
    "external_id" VARCHAR(26) NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "kind" "MemoryNoteKind" NOT NULL,
    "state" "MemoryNoteState" NOT NULL DEFAULT 'PENDING',
    "file_key" VARCHAR(256) NOT NULL,
    "file_key_identity" VARCHAR(256) NOT NULL,
    "body_encrypted" TEXT NOT NULL,
    "meta_encrypted" TEXT NOT NULL,
    "key_version" VARCHAR(32) NOT NULL,
    "content_digest" CHAR(64) NOT NULL,
    "digest_key_version" VARCHAR(32) NOT NULL,
    "import_origin_digest" CHAR(64),
    "body_bytes" INTEGER NOT NULL,
    "device_id" UUID NOT NULL,
    "device_label" VARCHAR(256) NOT NULL,
    "origin_project_id" UUID,
    "origin_organization_id" UUID,
    "supersedes_external_id" VARCHAR(26),
    "note_created_at" TIMESTAMP(3) NOT NULL,
    "note_modified_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumed_in_revision" INTEGER,
    "closed_at" TIMESTAMP(3),
    "closed_reason" "MemoryNoteClosedReason",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_document_versions" (
    "id" BIGSERIAL NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "path" VARCHAR(256) NOT NULL,
    "path_identity" VARCHAR(256) NOT NULL,
    "content_encrypted" TEXT NOT NULL,
    "key_version" VARCHAR(32) NOT NULL,
    "content_digest" CHAR(64) NOT NULL,
    "content_bytes" INTEGER NOT NULL,
    "revision_added" INTEGER NOT NULL,
    "revision_removed" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_revisions" (
    "id" SERIAL NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "base_revision" INTEGER NOT NULL,
    "commit_external_id" VARCHAR(26) NOT NULL,
    "request_digest" CHAR(64) NOT NULL,
    "request_digest_key_version" VARCHAR(32) NOT NULL,
    "kind" "MemoryRevisionKind" NOT NULL,
    "holder_kind" "MemoryHolderKind" NOT NULL,
    "holder_device_id" UUID,
    "holder_label" VARCHAR(256),
    "holder_worker_id" VARCHAR(128),
    "model_id" VARCHAR(256),
    "model_provider" VARCHAR(64),
    "thinking_level" VARCHAR(32),
    "prompt_version" VARCHAR(64),
    "package_version" VARCHAR(64),
    "input_hash" CHAR(64),
    "restored_from_revision" INTEGER,
    "consumed_note_count" INTEGER NOT NULL,
    "changed_paths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "committed_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_leases" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "epoch" INTEGER NOT NULL,
    "holder_kind" "MemoryHolderKind" NOT NULL,
    "holder_session_id" UUID,
    "holder_device_id" UUID,
    "holder_label" VARCHAR(256),
    "holder_worker_id" VARCHAR(128),
    "reason" "MemoryLeaseReason" NOT NULL,
    "state" "MemoryLeaseState" NOT NULL,
    "granted_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "max_until" TIMESTAMP(3) NOT NULL,
    "base_revision" INTEGER NOT NULL,
    "released_at" TIMESTAMP(3),
    "release_outcome" "MemoryLeaseReleaseOutcome",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_leases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_changes" (
    "id" BIGSERIAL NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "seq" BIGINT NOT NULL,
    "feed_generation" INTEGER NOT NULL,
    "kind" "MemoryChangeKind" NOT NULL,
    "memory_note_id" BIGINT,
    "memory_revision_id" INTEGER,
    "removed_reason" "MemoryNoteRemovalReason",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_sync_usage_counters" (
    "id" SERIAL NOT NULL,
    "memory_scope_id" INTEGER NOT NULL,
    "file_key_identity" VARCHAR(256) NOT NULL,
    "device_id" UUID NOT NULL,
    "usage_count" INTEGER NOT NULL DEFAULT 0,
    "last_used_at" TIMESTAMP(3),
    "first_seen_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_usage_counters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_settings_user_id_key" ON "memory_sync_settings"("user_id");

-- CreateIndex
CREATE INDEX "memory_sync_project_preferences_tracked_workspace_id_idx" ON "memory_sync_project_preferences"("tracked_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_project_preferences_user_id_tracked_workspace_i_key" ON "memory_sync_project_preferences"("user_id", "tracked_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_devices_external_id_key" ON "memory_sync_devices"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_devices_session_id_key" ON "memory_sync_devices"("session_id");

-- CreateIndex
CREATE INDEX "memory_sync_devices_user_id_last_seen_at_idx" ON "memory_sync_devices"("user_id", "last_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_devices_user_id_device_id_key" ON "memory_sync_devices"("user_id", "device_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_scopes_external_id_key" ON "memory_sync_scopes"("external_id");

-- CreateIndex
CREATE INDEX "memory_sync_scopes_sync_state_oldest_pending_at_idx" ON "memory_sync_scopes"("sync_state", "oldest_pending_at");

-- CreateIndex
CREATE INDEX "memory_sync_scopes_tracked_workspace_id_idx" ON "memory_sync_scopes"("tracked_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_scopes_user_id_kind_project_external_id_key" ON "memory_sync_scopes"("user_id", "kind", "project_external_id");

-- CreateIndex
-- One user scope per account. NULL project IDs never collide in the unique
-- key above, so the user scope has its own key. Hand-authored: Prisma cannot
-- express the predicate.
CREATE UNIQUE INDEX "memory_sync_scopes_user_scope_key" ON "memory_sync_scopes"("user_id", "kind") WHERE "kind" = 'USER';

-- CreateIndex
CREATE INDEX "memory_sync_notes_memory_scope_id_state_received_at_idx" ON "memory_sync_notes"("memory_scope_id", "state", "received_at");

-- CreateIndex
CREATE INDEX "memory_sync_notes_memory_scope_id_consumed_in_revision_idx" ON "memory_sync_notes"("memory_scope_id", "consumed_in_revision");

-- CreateIndex
CREATE INDEX "memory_sync_notes_memory_scope_id_closed_at_idx" ON "memory_sync_notes"("memory_scope_id", "closed_at");

-- CreateIndex
CREATE INDEX "memory_sync_notes_origin_organization_id_state_idx" ON "memory_sync_notes"("origin_organization_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_notes_memory_scope_id_external_id_key" ON "memory_sync_notes"("memory_scope_id", "external_id");

-- CreateIndex
-- Two pending notes never share a case-folded file key; closed notes may.
-- Hand-authored: Prisma cannot express the predicate.
CREATE UNIQUE INDEX "memory_sync_notes_pending_file_key" ON "memory_sync_notes"("memory_scope_id", "file_key_identity") WHERE "state" = 'PENDING';

-- CreateIndex
CREATE INDEX "memory_sync_document_versions_memory_scope_id_revision_remo_idx" ON "memory_sync_document_versions"("memory_scope_id", "revision_removed");

-- CreateIndex
-- One current version per document. Hand-authored: Prisma cannot express the
-- predicate.
CREATE UNIQUE INDEX "memory_sync_document_versions_current_key" ON "memory_sync_document_versions"("memory_scope_id", "path_identity") WHERE "revision_removed" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_document_versions_memory_scope_id_path_identity_key" ON "memory_sync_document_versions"("memory_scope_id", "path_identity", "revision_added");

-- CreateIndex
CREATE INDEX "memory_sync_revisions_memory_scope_id_committed_at_idx" ON "memory_sync_revisions"("memory_scope_id", "committed_at");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_revisions_memory_scope_id_revision_key" ON "memory_sync_revisions"("memory_scope_id", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_revisions_memory_scope_id_commit_external_id_key" ON "memory_sync_revisions"("memory_scope_id", "commit_external_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_leases_external_id_key" ON "memory_sync_leases"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_leases_memory_scope_id_key" ON "memory_sync_leases"("memory_scope_id");

-- CreateIndex
CREATE INDEX "memory_sync_changes_memory_scope_id_created_at_idx" ON "memory_sync_changes"("memory_scope_id", "created_at");

-- CreateIndex
CREATE INDEX "memory_sync_changes_memory_note_id_idx" ON "memory_sync_changes"("memory_note_id");

-- CreateIndex
CREATE INDEX "memory_sync_changes_memory_revision_id_idx" ON "memory_sync_changes"("memory_revision_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_changes_memory_scope_id_seq_key" ON "memory_sync_changes"("memory_scope_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_usage_counters_memory_scope_id_file_key_identit_key" ON "memory_sync_usage_counters"("memory_scope_id", "file_key_identity", "device_id");

-- AddForeignKey
ALTER TABLE "memory_sync_settings" ADD CONSTRAINT "memory_sync_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_project_preferences" ADD CONSTRAINT "memory_sync_project_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_project_preferences" ADD CONSTRAINT "memory_sync_project_preferences_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_devices" ADD CONSTRAINT "memory_sync_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_scopes" ADD CONSTRAINT "memory_sync_scopes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_scopes" ADD CONSTRAINT "memory_sync_scopes_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_notes" ADD CONSTRAINT "memory_sync_notes_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_document_versions" ADD CONSTRAINT "memory_sync_document_versions_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_revisions" ADD CONSTRAINT "memory_sync_revisions_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_leases" ADD CONSTRAINT "memory_sync_leases_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_changes" ADD CONSTRAINT "memory_sync_changes_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_changes" ADD CONSTRAINT "memory_sync_changes_memory_note_id_fkey" FOREIGN KEY ("memory_note_id") REFERENCES "memory_sync_notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_changes" ADD CONSTRAINT "memory_sync_changes_memory_revision_id_fkey" FOREIGN KEY ("memory_revision_id") REFERENCES "memory_sync_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_sync_usage_counters" ADD CONSTRAINT "memory_sync_usage_counters_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row invariants the services rely on. Hand-authored: Prisma does not model
-- CHECK constraints.

-- A project scope names its project; a user scope names none.
ALTER TABLE "memory_sync_scopes" ADD CONSTRAINT "memory_sync_scopes_kind_project_check" CHECK (
    ("kind" = 'PROJECT') = ("project_external_id" IS NOT NULL)
);

-- Only a pending note is open. A consolidated note names the revision that
-- consumed it, and every closed note says why it closed.
ALTER TABLE "memory_sync_notes" ADD CONSTRAINT "memory_sync_notes_closure_check" CHECK (
    ("state" = 'PENDING') = ("closed_at" IS NULL)
    AND ("state" = 'PENDING') = ("closed_reason" IS NULL)
    AND ("state" = 'CONSOLIDATED') = ("consumed_in_revision" IS NOT NULL)
    AND ("state" <> 'CONSOLIDATED' OR "closed_reason" = 'CONSOLIDATED')
    AND ("state" <> 'WITHHELD' OR "closed_reason" = 'WITHHELD')
    AND ("state" <> 'TOMBSTONED' OR "closed_reason" IN ('TOMBSTONED', 'SUPERSEDED'))
);

-- Only an import carries an import origin.
ALTER TABLE "memory_sync_notes" ADD CONSTRAINT "memory_sync_notes_import_origin_check" CHECK (
    ("kind" = 'IMPORT') = ("import_origin_digest" IS NOT NULL)
);

-- A version is removed by a later revision than the one that added it.
ALTER TABLE "memory_sync_document_versions" ADD CONSTRAINT "memory_sync_document_versions_span_check" CHECK (
    "revision_added" >= 1
    AND ("revision_removed" IS NULL OR "revision_removed" > "revision_added")
);

-- History is linear, a restore names an earlier revision, and the holder
-- columns match the holder kind.
ALTER TABLE "memory_sync_revisions" ADD CONSTRAINT "memory_sync_revisions_lineage_check" CHECK (
    "revision" >= 1
    AND "base_revision" = "revision" - 1
    AND ("kind" = 'RESTORE') = ("restored_from_revision" IS NOT NULL)
    AND ("restored_from_revision" IS NULL OR "restored_from_revision" < "revision")
    AND ("holder_kind" = 'DESKTOP') = ("holder_device_id" IS NOT NULL AND "holder_label" IS NOT NULL)
    AND ("holder_kind" = 'CLOUD') = ("holder_worker_id" IS NOT NULL)
);

-- A lease is held by a desktop session or a cloud worker, never past its
-- hard cap, and released exactly when it records its release.
ALTER TABLE "memory_sync_leases" ADD CONSTRAINT "memory_sync_leases_holder_check" CHECK (
    "epoch" >= 1
    AND "holder_kind" IN ('DESKTOP', 'CLOUD')
    AND ("holder_kind" = 'DESKTOP') = ("holder_session_id" IS NOT NULL AND "holder_device_id" IS NOT NULL AND "holder_label" IS NOT NULL)
    AND ("holder_kind" = 'CLOUD') = ("holder_worker_id" IS NOT NULL)
    AND "expires_at" <= "max_until"
    AND ("state" = 'RELEASED') = ("released_at" IS NOT NULL)
);

-- Each feed entry points at exactly the record its kind describes.
ALTER TABLE "memory_sync_changes" ADD CONSTRAINT "memory_sync_changes_target_check" CHECK (
    CASE "kind"
        WHEN 'NOTE_PUT' THEN "memory_note_id" IS NOT NULL AND "memory_revision_id" IS NULL AND "removed_reason" IS NULL
        WHEN 'NOTE_REMOVED' THEN "memory_note_id" IS NOT NULL AND "memory_revision_id" IS NULL AND "removed_reason" IS NOT NULL
        WHEN 'REVISION' THEN "memory_revision_id" IS NOT NULL AND "memory_note_id" IS NULL AND "removed_reason" IS NULL
        ELSE "memory_note_id" IS NULL AND "memory_revision_id" IS NULL AND "removed_reason" IS NULL
    END
);
