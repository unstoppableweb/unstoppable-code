-- shared_container_artifacts and shared_container_staged_artifacts remain
-- intentionally excluded from datastream_publication. These operational
-- carry-forward identity columns therefore require no manual publication
-- migration or external Datastream configuration change.

ALTER TABLE "shared_container_artifacts"
ADD COLUMN "origin_revision_id" UUID;

ALTER TABLE "shared_container_staged_artifacts"
ADD COLUMN "origin_revision_id" UUID;

ALTER TABLE "shared_container_staged_artifacts"
DROP CONSTRAINT "shared_container_staged_artifacts_object_key_root_check",
ADD CONSTRAINT "shared_container_staged_artifacts_object_key_root_check"
CHECK ("object_key" LIKE 'staged/%' OR "object_key" LIKE 'revisions/%'),
ADD CONSTRAINT "shared_container_staged_artifacts_origin_key_check"
CHECK (
    ("origin_revision_id" IS NULL AND "object_key" LIKE 'staged/%')
    OR
    ("origin_revision_id" IS NOT NULL AND "object_key" LIKE 'revisions/%')
);

-- Carried staged rows borrow a live revision object's bytes. Deleting the
-- declaration must not enqueue that borrowed object; the immutable artifact
-- rows that actually own/reference it retain the normal GC protection.
CREATE OR REPLACE FUNCTION "enqueue_shared_container_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
    deletion_reason "SharedContainerObjectDeletionReason";
BEGIN
    IF TG_TABLE_NAME = 'shared_container_staged_artifacts' THEN
        IF OLD."origin_revision_id" IS NOT NULL OR EXISTS (
            SELECT 1 FROM "shared_container_staging_sessions" session
            WHERE session."id" = OLD."staging_session_id"
              AND session."status" = 'COMMITTED'::"SharedContainerStagingStatus"
        ) THEN
            RETURN OLD;
        END IF;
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
        "reason" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."reason"
            ELSE EXCLUDED."reason"
        END,
        "status" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."status"
            ELSE 'PENDING'::"SharedContainerObjectDeletionStatus"
        END,
        "locked_until" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."locked_until"
            ELSE NULL
        END,
        "attempts" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."attempts"
            ELSE 0
        END,
        "transient_attempts" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."transient_attempts"
            ELSE 0
        END,
        "first_transient_failure_at" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."first_transient_failure_at"
            ELSE NULL
        END,
        "last_error" = CASE
            WHEN "shared_container_object_deletions"."locked_until" > CURRENT_TIMESTAMP
                THEN "shared_container_object_deletions"."last_error"
            ELSE NULL
        END;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;
