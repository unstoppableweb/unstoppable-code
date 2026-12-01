-- CAN-8016: the hosted shared artifact service.
--
-- PUBLICATION REVIEW: no table here is Datastream-published. The new
-- takedown_authority column and the shared_artifact_object_deletions table
-- are operational-only and are not added to datastream_publication.
--
-- Assumes the shared artifact tables are empty: CAN-8015 created them and no
-- host has served a write before this migration.
--
-- Foreign keys: every owner and governing-organization key on
-- shared_artifacts cascades (20261126160000_add_shared_artifacts), so the
-- owner CHECK below never makes a parent delete fail. created_by_user_id,
-- published_by_user_id and taken_down_by_user_id are SET NULL and stay out of
-- every CHECK.

-- CreateEnum
CREATE TYPE "SharedArtifactTakedownAuthority" AS ENUM ('PLATFORM', 'ORGANIZATION');

-- AlterTable
ALTER TABLE "shared_artifacts" ADD COLUMN "takedown_authority" "SharedArtifactTakedownAuthority";

-- Owner columns agree with owner_type and the governing organization. A
-- CHECK cannot compare a team's organization across tables; the service
-- keeps governing_organization_id equal to the owner team's organization.
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_owner_check" CHECK (
  (
    "owner_type" = 'USER'
    AND "owner_user_id" IS NOT NULL
    AND "owner_organization_team_id" IS NULL
    AND "owner_organization_id" IS NULL
    AND "governing_organization_id" IS NULL
  ) OR (
    "owner_type" = 'TEAM'
    AND "owner_user_id" IS NULL
    AND "owner_organization_team_id" IS NOT NULL
    AND "owner_organization_id" IS NULL
    AND "governing_organization_id" IS NOT NULL
  ) OR (
    "owner_type" = 'ORGANIZATION'
    AND "owner_user_id" IS NULL
    AND "owner_organization_team_id" IS NULL
    AND "owner_organization_id" IS NOT NULL
    -- Explicit, since NULL = x is NULL and a NULL CHECK passes.
    AND "governing_organization_id" IS NOT NULL
    AND "governing_organization_id" = "owner_organization_id"
  )
);

-- A takedown sets its time, reason and authority together. The note is
-- optional, and taken_down_by_user_id is nulled when that account is deleted.
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_takedown_check" CHECK (
  (
    "taken_down_at" IS NULL
    AND "takedown_reason" IS NULL
    AND "takedown_authority" IS NULL
  ) OR (
    "taken_down_at" IS NOT NULL
    AND "takedown_reason" IS NOT NULL
    AND "takedown_authority" IS NOT NULL
  )
);

-- CreateTable: the artifact object deletion queue, shaped like
-- transcript_archive_object_deletions. Rows are inserted by the triggers
-- below, so every column they leave out has a database default.
CREATE TABLE "shared_artifact_object_deletions" (
  "id" SERIAL NOT NULL,
  "object_key" VARCHAR(512) NOT NULL,
  "status" "SharedContainerObjectDeletionStatus" NOT NULL DEFAULT 'PENDING',
  "eligible_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP + INTERVAL '24 hours',
  "locked_until" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "transient_attempts" INTEGER NOT NULL DEFAULT 0,
  "first_transient_failure_at" TIMESTAMP(3),
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "shared_artifact_object_deletions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "shared_artifact_object_deletions_eligible_after_check"
    CHECK ("eligible_after" >= "created_at" + INTERVAL '24 hours')
);

CREATE UNIQUE INDEX "shared_artifact_object_deletions_object_key_key"
  ON "shared_artifact_object_deletions"("object_key");
CREATE INDEX "shared_artifact_object_deletions_status_eligible_after_idx"
  ON "shared_artifact_object_deletions"("status", "eligible_after");

-- Every delete path (user, team, organization, artifact, revision
-- retirement, upload expiry) enqueues its object without a call-site list.
-- A committed upload shares its key with a live revision, so only the
-- revision's delete enqueues it.
CREATE FUNCTION "enqueue_shared_artifact_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
  artifact_key VARCHAR(512);
BEGIN
  IF TG_TABLE_NAME = 'shared_artifact_revisions' THEN
    artifact_key := OLD."object_key";
  ELSIF OLD."status" <> 'COMMITTED' THEN
    artifact_key := OLD."object_key";
  END IF;

  IF artifact_key IS NOT NULL THEN
    INSERT INTO "shared_artifact_object_deletions" ("object_key")
    VALUES (artifact_key)
    ON CONFLICT ("object_key") DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_artifact_revision_delete_enqueue"
AFTER DELETE ON "shared_artifact_revisions"
FOR EACH ROW EXECUTE FUNCTION "enqueue_shared_artifact_object_deletion"();

CREATE TRIGGER "shared_artifact_upload_delete_enqueue"
AFTER DELETE ON "shared_artifact_uploads"
FOR EACH ROW EXECUTE FUNCTION "enqueue_shared_artifact_object_deletion"();
