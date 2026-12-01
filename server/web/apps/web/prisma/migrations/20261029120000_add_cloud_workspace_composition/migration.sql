-- Add repository: an ad-hoc COMPOSITION project kind next to MANIFEST, and
-- the durable temporary-project metadata. Every existing row is MANIFEST and
-- not temporary, so the manifest validators keep their exact meaning.
-- Operational state: `cloud_workspaces` is not in the Datastream publication.

-- CreateEnum
CREATE TYPE "CloudWorkspaceRepositorySourceKind" AS ENUM ('MANIFEST', 'COMPOSITION');

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN     "composition_compatibility_key" VARCHAR(64),
ADD COLUMN     "composition_hash" VARCHAR(64),
ADD COLUMN     "composition_reservation_key" UUID,
ADD COLUMN     "composition_snapshot" JSONB,
ADD COLUMN     "repository_source_kind" "CloudWorkspaceRepositorySourceKind" NOT NULL DEFAULT 'MANIFEST',
ADD COLUMN     "temporary" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "cloud_workspaces_composition_compat_idx" ON "cloud_workspaces"("account_id", "composition_compatibility_key");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspaces_composition_reservation_key" ON "cloud_workspaces"("account_id", "composition_reservation_key");

-- Hand-authored (Prisma cannot express it): the composition columns exist
-- exactly on REPOSITORY COMPOSITION rows, which never carry a manifest; a
-- MANIFEST row is never temporary and carries none of them. Added NOT VALID,
-- then validated separately, so the scan of existing rows takes only a SHARE
-- UPDATE EXCLUSIVE lock instead of holding ACCESS EXCLUSIVE.
ALTER TABLE "cloud_workspaces" ADD CONSTRAINT "cloud_workspaces_repository_source_kind_check" CHECK (
  (
    "repository_source_kind" = 'MANIFEST'
    AND NOT "temporary"
    AND "composition_snapshot" IS NULL
    AND "composition_hash" IS NULL
    AND "composition_compatibility_key" IS NULL
    AND "composition_reservation_key" IS NULL
  )
  OR (
    "repository_source_kind" = 'COMPOSITION'
    AND "execution_kind" = 'REPOSITORY'
    AND "composition_snapshot" IS NOT NULL
    AND "composition_hash" IS NOT NULL
    AND "composition_compatibility_key" IS NOT NULL
    AND "manifest_commit_sha" IS NULL
    AND "manifest_hash" IS NULL
    AND "repository_manifest_snapshot" IS NULL
  )
) NOT VALID;

ALTER TABLE "cloud_workspaces" VALIDATE CONSTRAINT "cloud_workspaces_repository_source_kind_check";
