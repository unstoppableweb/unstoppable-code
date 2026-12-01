-- Shared-container artifact manifests, staging state, retirement markers, and
-- deletion work contain sensitive operational state and are intentionally excluded from `datastream_publication`.
-- No publication or external Datastream configuration change is required.

CREATE TYPE "SharedContainerArtifactRepresentation" AS ENUM ('BLOB', 'OPERATION_MANIFEST');
CREATE TYPE "SharedContainerStagingStatus" AS ENUM ('OPEN', 'COMMITTED');
CREATE TYPE "SharedContainerRevisionRetirementReason" AS ENUM ('RETENTION_LIMIT');
CREATE TYPE "SharedContainerObjectDeletionReason" AS ENUM ('STAGED_ARTIFACT_REMOVED', 'RETIRED_REVISION', 'CONTAINER_DELETED', 'OVERLAY_PRUNE');
CREATE TYPE "SharedContainerObjectDeletionStatus" AS ENUM ('PENDING', 'LEASED', 'QUARANTINED');

CREATE TABLE "shared_container_artifacts" (
    "id" SERIAL NOT NULL,
    "revision_id" INTEGER NOT NULL,
    "container_id" INTEGER NOT NULL,
    "artifact_id" UUID NOT NULL,
    "path" VARCHAR(1024) NOT NULL,
    "representation" "SharedContainerArtifactRepresentation" NOT NULL,
    "content_hash" VARCHAR(128) NOT NULL,
    "object_size_bytes" BIGINT NOT NULL,
    "object_key" VARCHAR(512) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_artifacts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_artifacts_size_check" CHECK ("object_size_bytes" >= 0 AND "object_size_bytes" <= 26214400),
    CONSTRAINT "shared_container_artifacts_object_key_root_check" CHECK ("object_key" LIKE 'revisions/%'),
    CONSTRAINT "shared_container_artifacts_object_key_length_check" CHECK (length("object_key") <= 512)
);

CREATE TABLE "shared_container_staging_sessions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "revision_external_id" UUID NOT NULL,
    "container_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "parent_revision_id" INTEGER,
    "actor_user_id" INTEGER,
    "source_device_id" VARCHAR(128) NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "status" "SharedContainerStagingStatus" NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committed_at" TIMESTAMP(3),
    CONSTRAINT "shared_container_staging_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_staging_sessions_schema_version_check" CHECK ("schema_version" >= 0)
);

CREATE TABLE "shared_container_staged_artifacts" (
    "id" SERIAL NOT NULL,
    "staging_session_id" INTEGER NOT NULL,
    "artifact_id" UUID NOT NULL,
    "path" VARCHAR(1024) NOT NULL,
    "representation" "SharedContainerArtifactRepresentation" NOT NULL,
    "content_hash" VARCHAR(128) NOT NULL,
    "crc32c" VARCHAR(64) NOT NULL,
    "object_size_bytes" BIGINT NOT NULL,
    "object_key" VARCHAR(512) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_staged_artifacts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_staged_artifacts_size_check" CHECK ("object_size_bytes" >= 0 AND "object_size_bytes" <= 26214400),
    CONSTRAINT "shared_container_staged_artifacts_object_key_root_check" CHECK ("object_key" LIKE 'staged/%'),
    CONSTRAINT "shared_container_staged_artifacts_object_key_length_check" CHECK (length("object_key") <= 512)
);

CREATE TABLE "shared_container_revision_retirements" (
    "revision_id" INTEGER NOT NULL,
    "reason" "SharedContainerRevisionRetirementReason" NOT NULL,
    "retired_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_revision_retirements_pkey" PRIMARY KEY ("revision_id")
);

-- Deliberately has no FK: deletion work must survive every container cascade.
CREATE TABLE "shared_container_object_deletions" (
    "id" SERIAL NOT NULL,
    "object_key" VARCHAR(512) NOT NULL,
    "reason" "SharedContainerObjectDeletionReason" NOT NULL,
    "status" "SharedContainerObjectDeletionStatus" NOT NULL DEFAULT 'PENDING',
    "eligible_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP + INTERVAL '24 hours',
    "locked_until" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_object_deletions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_object_deletions_object_key_length_check" CHECK (length("object_key") <= 512),
    CONSTRAINT "shared_container_object_deletions_eligible_after_check" CHECK ("eligible_after" >= "created_at" + INTERVAL '24 hours')
);

CREATE UNIQUE INDEX "shared_container_artifacts_revision_id_artifact_id_key" ON "shared_container_artifacts"("revision_id", "artifact_id");
CREATE UNIQUE INDEX "shared_container_artifacts_revision_id_path_key" ON "shared_container_artifacts"("revision_id", "path");
CREATE INDEX "shared_container_artifacts_object_key_idx" ON "shared_container_artifacts"("object_key");
CREATE UNIQUE INDEX "shared_container_staging_sessions_external_id_key" ON "shared_container_staging_sessions"("external_id");
CREATE INDEX "shared_container_staging_sessions_container_id_status_created_at_idx" ON "shared_container_staging_sessions"("container_id", "status", "created_at");
CREATE UNIQUE INDEX "shared_container_staged_artifacts_staging_session_id_artifact_id_key" ON "shared_container_staged_artifacts"("staging_session_id", "artifact_id");
CREATE UNIQUE INDEX "shared_container_staged_artifacts_staging_session_id_path_key" ON "shared_container_staged_artifacts"("staging_session_id", "path");
CREATE INDEX "shared_container_staged_artifacts_object_key_idx" ON "shared_container_staged_artifacts"("object_key");
CREATE UNIQUE INDEX "shared_container_object_deletions_object_key_key" ON "shared_container_object_deletions"("object_key");
CREATE INDEX "shared_container_object_deletions_status_eligible_after_idx" ON "shared_container_object_deletions"("status", "eligible_after");

ALTER TABLE "shared_container_artifacts" ADD CONSTRAINT "shared_container_artifacts_revision_id_container_id_fkey" FOREIGN KEY ("revision_id", "container_id") REFERENCES "shared_container_revisions"("id", "container_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_staging_sessions" ADD CONSTRAINT "shared_container_staging_sessions_container_id_organization_id_fkey" FOREIGN KEY ("container_id", "organization_id") REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_staging_sessions" ADD CONSTRAINT "shared_container_staging_sessions_parent_revision_id_container_id_fkey" FOREIGN KEY ("parent_revision_id", "container_id") REFERENCES "shared_container_revisions"("id", "container_id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "shared_container_staging_sessions" ADD CONSTRAINT "shared_container_staging_sessions_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "shared_container_staged_artifacts" ADD CONSTRAINT "shared_container_staged_artifacts_staging_session_id_fkey" FOREIGN KEY ("staging_session_id") REFERENCES "shared_container_staging_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_revision_retirements" ADD CONSTRAINT "shared_container_revision_retirements_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "shared_container_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One trigger is the enqueue boundary for explicit deletes and all FK cascades.
CREATE FUNCTION "enqueue_shared_container_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
    deletion_reason "SharedContainerObjectDeletionReason";
BEGIN
    IF TG_TABLE_NAME = 'shared_container_staged_artifacts' THEN
        deletion_reason := 'STAGED_ARTIFACT_REMOVED';
    ELSIF EXISTS (
        SELECT 1 FROM "shared_container_revision_retirements" r
        WHERE r."revision_id" = OLD."revision_id"
    ) THEN
        deletion_reason := 'RETIRED_REVISION';
    ELSE
        deletion_reason := 'CONTAINER_DELETED';
    END IF;

    INSERT INTO "shared_container_object_deletions" ("object_key", "reason")
    VALUES (OLD."object_key", deletion_reason)
    ON CONFLICT ("object_key") DO UPDATE SET
        "created_at" = LEAST("shared_container_object_deletions"."created_at", EXCLUDED."created_at"),
        "eligible_after" = LEAST("shared_container_object_deletions"."eligible_after", EXCLUDED."eligible_after"),
        "status" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."status"
            ELSE 'PENDING'::"SharedContainerObjectDeletionStatus"
        END,
        "locked_until" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."locked_until"
            ELSE NULL
        END;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_artifact_delete_enqueue"
BEFORE DELETE ON "shared_container_artifacts"
FOR EACH ROW EXECUTE FUNCTION "enqueue_shared_container_object_deletion"();

CREATE TRIGGER "shared_container_staged_artifact_delete_enqueue"
BEFORE DELETE ON "shared_container_staged_artifacts"
FOR EACH ROW EXECUTE FUNCTION "enqueue_shared_container_object_deletion"();
