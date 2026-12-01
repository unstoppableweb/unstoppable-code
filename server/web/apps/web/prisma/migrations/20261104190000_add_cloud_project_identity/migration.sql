-- Cloud project identity (CAN-5189, docs/planning/2026-10-27-cloud-memory-sync
-- section 21): one cloud project ID per project across devices, repository
-- fingerprints, the repository manifest and portable config, per-device
-- repository selection, redirects for merged duplicates and moved projects,
-- and the project lifecycle event feed. None of these tables or columns is
-- published to `datastream_publication`: like the rest of the catalog they
-- are live access-control and identity state.
--
-- Hand-written beyond `prisma migrate diff`: the two partial unique indexes on
-- tracked_workspace_repositories (Prisma models them as plain @@unique), the
-- CHECK constraints, and the backfill of remote keys and Personal project
-- fingerprints at the end.

-- CreateEnum
CREATE TYPE "TrackedWorkspaceRepoListSource" AS ENUM ('CANOPY_JSON', 'CLOUD_MANIFEST');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceLifecycleEventType" AS ENUM ('RENAMED', 'REPOSITORY_REMOTE_CHANGED', 'MOVED_TO_ORGANIZATION', 'MOVED_TO_PERSONAL', 'MERGED_DUPLICATE', 'ARCHIVED', 'RESTORED', 'INSTANCE_DETACHED', 'DELETED');

-- AlterTable
ALTER TABLE "tracked_workspaces" ADD COLUMN     "fingerprint_digest" CHAR(64),
ADD COLUMN     "lifecycle_event_seq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "portable_config" JSONB,
ADD COLUMN     "redirect_to_id" INTEGER,
ADD COLUMN     "repo_list_source" "TrackedWorkspaceRepoListSource";

-- AlterTable
ALTER TABLE "tracked_workspace_repositories" ADD COLUMN     "directory_name" VARCHAR(255),
ADD COLUMN     "is_root" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "remote_key" VARCHAR(512),
ADD COLUMN     "removed_at" TIMESTAMP(3),
ADD COLUMN     "source_key" VARCHAR(128);

-- AlterTable
ALTER TABLE "workspace_instances" ADD COLUMN     "dismissed_repository_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "selected_repository_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "selection_revision" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "tracked_workspace_lifecycle_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "audience_user_id" INTEGER,
    "type" "TrackedWorkspaceLifecycleEventType" NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_lifecycle_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_lifecycle_events_external_id_key" ON "tracked_workspace_lifecycle_events"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_lifecycle_events_tracked_workspace_id_seq_key" ON "tracked_workspace_lifecycle_events"("tracked_workspace_id", "seq");

-- CreateIndex
CREATE INDEX "tracked_workspace_lifecycle_events_audience_user_id_idx" ON "tracked_workspace_lifecycle_events"("audience_user_id");

-- CreateIndex
CREATE INDEX "tracked_workspaces_owner_user_id_fingerprint_digest_idx" ON "tracked_workspaces"("owner_user_id", "fingerprint_digest");

-- CreateIndex
CREATE INDEX "tracked_workspaces_redirect_to_id_idx" ON "tracked_workspaces"("redirect_to_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_repositories_remote_key_idx" ON "tracked_workspace_repositories"("remote_key");

-- A removed repository keeps its row and ID but holds neither an ordinal nor
-- the root: both keys cover live rows only.
DROP INDEX "tracked_workspace_repositories_tracked_workspace_id_ordinal_key";
CREATE UNIQUE INDEX "tracked_workspace_repositories_tracked_workspace_id_ordinal_key" ON "tracked_workspace_repositories"("tracked_workspace_id", "ordinal") WHERE "removed_at" IS NULL;
CREATE UNIQUE INDEX "tracked_workspace_repositories_live_root_key" ON "tracked_workspace_repositories"("tracked_workspace_id", "is_root") WHERE "is_root" AND "removed_at" IS NULL;

-- AddForeignKey
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_redirect_to_id_fkey" FOREIGN KEY ("redirect_to_id") REFERENCES "tracked_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_lifecycle_events" ADD CONSTRAINT "tracked_workspace_lifecycle_events_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_lifecycle_events" ADD CONSTRAINT "tracked_workspace_lifecycle_events_audience_user_id_fkey" FOREIGN KEY ("audience_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_redirect_check" CHECK ("redirect_to_id" IS NULL OR "redirect_to_id" <> "id");
ALTER TABLE "workspace_instances" ADD CONSTRAINT "workspace_instances_selection_revision_check" CHECK ("selection_revision" >= 1);
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_lifecycle_event_seq_check" CHECK ("lifecycle_event_seq" >= 0);
ALTER TABLE "tracked_workspace_lifecycle_events" ADD CONSTRAINT "tracked_workspace_lifecycle_events_seq_check" CHECK ("seq" >= 1);

-- Backfill: every repository's remote key from its stored coordinates, the
-- same key `normalizeRepoRemote` gives an https URL of them, and each
-- Personal project's fingerprint over its keys (code-unit order, as
-- `cloudProjectFingerprintMaterial` sorts).
UPDATE "tracked_workspace_repositories"
SET "remote_key" = left(
  CASE lower(regexp_replace("host", '^www\.', '', 'i'))
    WHEN 'ssh.github.com' THEN 'github.com'
    ELSE lower(regexp_replace("host", '^www\.', '', 'i'))
  END
  || '/' || lower("owner_login")
  || '/' || lower(regexp_replace("repo_name", '\.git$', '', 'i')),
  512
);

UPDATE "tracked_workspaces" AS workspace
SET "fingerprint_digest" = fingerprint."digest"
FROM (
  SELECT
    "tracked_workspace_id",
    encode(
      sha256(convert_to(string_agg("key", E'\n' ORDER BY "key"), 'UTF8')),
      'hex'
    ) AS "digest"
  FROM (
    SELECT DISTINCT "tracked_workspace_id", "remote_key" COLLATE "C" AS "key"
    FROM "tracked_workspace_repositories"
    WHERE "removed_at" IS NULL
  ) AS keys
  GROUP BY "tracked_workspace_id"
) AS fingerprint
WHERE workspace."id" = fingerprint."tracked_workspace_id"
  AND workspace."owner_type" = 'USER';
