-- shared_container_staging_sessions remains intentionally excluded from
-- datastream_publication. This additive operational counter and the realtime
-- trigger do not change that decision, so no manual publication migration or
-- external Datastream configuration change is required.

ALTER TABLE "shared_container_staging_sessions"
ADD COLUMN "upload_target_refresh_count" INTEGER NOT NULL DEFAULT 0,
ADD CONSTRAINT "shared_container_staging_sessions_upload_target_refresh_count_check"
CHECK ("upload_target_refresh_count" >= 0 AND "upload_target_refresh_count" <= 2);

-- Keep transient infrastructure retry history independent from permanent
-- object-specific failures. The <= 2 check above mirrors
-- MAX_UPLOAD_TARGET_REFRESHES_PER_SESSION in revision-publish-service.ts.
ALTER TABLE "shared_container_object_deletions"
ADD COLUMN "transient_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "first_transient_failure_at" TIMESTAMP(3);

CREATE INDEX "shared_container_staging_sessions_status_created_at_idx"
ON "shared_container_staging_sessions"("status", "created_at");

CREATE INDEX "shared_container_staging_sessions_status_committed_at_idx"
ON "shared_container_staging_sessions"("status", "committed_at");

-- A new deletion decision gets a fresh failure budget and current reason. An
-- actively leased row retains its worker-owned state until that lease expires.
CREATE OR REPLACE FUNCTION "enqueue_shared_container_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
    deletion_reason "SharedContainerObjectDeletionReason";
BEGIN
    -- A committed session's artifacts were already promoted and enqueued by
    -- commit. Pruning its idempotency record must not make those tombstones
    -- eligible sooner by enqueueing the staged keys a second time.
    IF TG_TABLE_NAME = 'shared_container_staged_artifacts' THEN
        IF EXISTS (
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

-- Retain at most the current detail replay row for a grant. Revocation still
-- replaces it atomically with the terminal signal through the original trigger.
CREATE OR REPLACE FUNCTION "publish_shared_container_grant"(
    p_container_external_id UUID,
    p_container_revision INTEGER,
    p_recipient_user_id INTEGER,
    p_grant_external_id UUID
) RETURNS VOID AS $$
DECLARE
    inserted_event_id INTEGER;
    event_prefix TEXT;
BEGIN
    event_prefix := 'sharedcontainer:' || p_container_external_id::TEXT || ':' || p_recipient_user_id::TEXT || '@' || p_grant_external_id::TEXT || ':';
    DELETE FROM "realtime_events"
    WHERE "owner_type" = 'USER'::"TelemetryOwnerType"
      AND "owner_user_id" = p_recipient_user_id
      AND "type" = 'sharedcontainer.detail'
      AND "event_id" LIKE event_prefix || '%';

    INSERT INTO "realtime_events" (
        "event_id", "type", "payload", "occurred_at", "owner_type",
        "owner_user_id", "owner_organization_team_id", "owner_organization_id"
    ) VALUES (
        event_prefix || p_container_revision::TEXT,
        'sharedcontainer.detail',
        jsonb_build_object('containerId', p_container_external_id::TEXT, 'revision', p_container_revision),
        CURRENT_TIMESTAMP, 'USER'::"TelemetryOwnerType", p_recipient_user_id, NULL, NULL
    )
    RETURNING "id" INTO inserted_event_id;

    PERFORM pg_notify('realtime_events', json_build_object(
        'id', inserted_event_id,
        'ownerType', 'USER',
        'ownerUserId', p_recipient_user_id,
        'ownerOrganizationTeamId', NULL,
        'ownerOrganizationId', NULL
    )::TEXT);
END;
$$ LANGUAGE plpgsql;

-- Lock the parent container in the grant trigger so grant insert/update and a
-- revision pointer advance cannot each publish a different snapshot.
CREATE OR REPLACE FUNCTION "shared_container_grant_publish_realtime_trigger"() RETURNS TRIGGER AS $$
DECLARE
    container_record RECORD;
BEGIN
    -- INSERT has no child row lock yet, so the trigger can safely establish
    -- parent-before-child ordering. Application UPDATE paths already take the
    -- parent lock before updating the grant; taking it here after PostgreSQL
    -- has locked the grant row would invert the revision path's lock order.
    IF TG_OP = 'INSERT' THEN
        SELECT "external_id", "revision"
        INTO container_record
        FROM "shared_containers"
        WHERE "id" = NEW."container_id"
        FOR UPDATE;
    ELSE
        SELECT "external_id", "revision"
        INTO container_record
        FROM "shared_containers"
        WHERE "id" = NEW."container_id";
    END IF;

    PERFORM "publish_shared_container_grant"(
        container_record."external_id",
        container_record."revision",
        NEW."recipient_user_id",
        NEW."external_id"
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Fan recipient refresh signals out inside the same transaction that advances
-- the visible revision pointer. PostgreSQL delivers NOTIFY only after commit,
-- and the durable event row rolls back with the revision on failure.
CREATE FUNCTION "publish_shared_container_revision"() RETURNS TRIGGER AS $$
DECLARE
    grant_record RECORD;
BEGIN
    IF NEW."revision" = OLD."revision" THEN
        RETURN NEW;
    END IF;

    FOR grant_record IN
        SELECT "recipient_user_id", "external_id"
        FROM "shared_container_grants"
        WHERE "container_id" = NEW."id"
        FOR SHARE
    LOOP
        PERFORM "publish_shared_container_grant"(
            NEW."external_id",
            NEW."revision",
            grant_record."recipient_user_id",
            grant_record."external_id"
        );
    END LOOP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_revision_publish_realtime"
AFTER UPDATE OF "revision" ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "publish_shared_container_revision"();
