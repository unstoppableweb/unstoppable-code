-- Shared-container rows are live access-control and artifact-manifest state.
-- `shared_containers`, `shared_container_grants`, and
-- `shared_container_revisions` are intentionally excluded from
-- `datastream_publication`: analytics must not retain a stale authorization
-- copy after a grant is revoked. No manual publication migration or external
-- Datastream configuration change is required.

ALTER TYPE "ShareEventEntityType" ADD VALUE 'SHARED_CONTAINER';
ALTER TYPE "ShareEventAudience" ADD VALUE 'DIRECT';
ALTER TYPE "ShareEventType" ADD VALUE 'DISMISSED';

CREATE TYPE "SharedContainerType" AS ENUM ('CODE_WORKTREE', 'COWORK_WORK_ENTRY');
CREATE TYPE "SharedContainerCapability" AS ENUM ('VIEW');

CREATE TABLE "shared_containers" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_type" "SharedContainerType" NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "worktree_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_containers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_containers_revision_check" CHECK ("revision" >= 0)
);

CREATE TABLE "shared_container_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "capabilities" "SharedContainerCapability"[] NOT NULL DEFAULT ARRAY['VIEW']::"SharedContainerCapability"[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_grants_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_grants_capabilities_check" CHECK ("capabilities" = ARRAY['VIEW']::"SharedContainerCapability"[])
);

CREATE TABLE "shared_container_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "parent_revision_id" INTEGER,
    "actor_user_id" INTEGER,
    "source_device_id" VARCHAR(128) NOT NULL,
    "artifact_object_key" VARCHAR(1024) NOT NULL,
    "artifact_hash" VARCHAR(128) NOT NULL,
    "artifact_size_bytes" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_revisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_revisions_revision_check" CHECK ("revision" >= 0),
    CONSTRAINT "shared_container_revisions_schema_version_check" CHECK ("schema_version" >= 0),
    CONSTRAINT "shared_container_revisions_artifact_size_bytes_check" CHECK ("artifact_size_bytes" >= 0),
    CONSTRAINT "shared_container_revisions_parent_not_self_check" CHECK ("parent_revision_id" IS NULL OR "parent_revision_id" <> "id")
);

CREATE UNIQUE INDEX "shared_containers_external_id_key" ON "shared_containers"("external_id");
CREATE UNIQUE INDEX "shared_containers_worktree_id_key" ON "shared_containers"("worktree_id");
CREATE UNIQUE INDEX "shared_containers_id_organization_id_key" ON "shared_containers"("id", "organization_id");
CREATE INDEX "shared_containers_organization_id_owner_user_id_updated_at_idx" ON "shared_containers"("organization_id", "owner_user_id", "updated_at");
CREATE UNIQUE INDEX "shared_container_grants_external_id_key" ON "shared_container_grants"("external_id");
CREATE UNIQUE INDEX "shared_container_grants_container_id_recipient_user_id_key" ON "shared_container_grants"("container_id", "recipient_user_id");
CREATE INDEX "shared_container_grants_organization_id_recipient_user_id_updated_at_idx" ON "shared_container_grants"("organization_id", "recipient_user_id", "updated_at");
CREATE UNIQUE INDEX "shared_container_revisions_external_id_key" ON "shared_container_revisions"("external_id");
CREATE UNIQUE INDEX "shared_container_revisions_container_id_revision_key" ON "shared_container_revisions"("container_id", "revision");
CREATE UNIQUE INDEX "shared_container_revisions_id_container_id_key" ON "shared_container_revisions"("id", "container_id");
CREATE INDEX "shared_container_revisions_parent_revision_id_idx" ON "shared_container_revisions"("parent_revision_id");
CREATE INDEX "shared_container_revisions_actor_user_id_idx" ON "shared_container_revisions"("actor_user_id");

ALTER TABLE "shared_containers" ADD CONSTRAINT "shared_containers_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_containers" ADD CONSTRAINT "shared_containers_organization_id_owner_user_id_fkey" FOREIGN KEY ("organization_id", "owner_user_id") REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_grants" ADD CONSTRAINT "shared_container_grants_container_id_organization_id_fkey" FOREIGN KEY ("container_id", "organization_id") REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_grants" ADD CONSTRAINT "shared_container_grants_organization_id_recipient_user_id_fkey" FOREIGN KEY ("organization_id", "recipient_user_id") REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_revisions" ADD CONSTRAINT "shared_container_revisions_container_id_fkey" FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_revisions" ADD CONSTRAINT "shared_container_revisions_parent_revision_id_container_id_fkey" FOREIGN KEY ("parent_revision_id", "container_id") REFERENCES "shared_container_revisions"("id", "container_id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "shared_container_revisions" ADD CONSTRAINT "shared_container_revisions_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A workspace may move between the two code workspace variants, but crossing
-- the code/Cowork boundary changes the shared artifact contract. Empty
-- containers follow that transition; once a grant or revision exists, the
-- classification is immutable. The explicit container row locks serialize the
-- check against direct grant/revision inserts through their container FKs.
CREATE FUNCTION "sync_shared_container_type_for_workspace"() RETURNS TRIGGER AS $$
DECLARE
    target_container_type "SharedContainerType";
BEGIN
    IF NEW."workspace_type" IS NOT DISTINCT FROM OLD."workspace_type" THEN
        RETURN NEW;
    END IF;

    target_container_type := CASE
        WHEN NEW."workspace_type" = 'COWORK'::"WorkspaceType"
            THEN 'COWORK_WORK_ENTRY'::"SharedContainerType"
        ELSE 'CODE_WORKTREE'::"SharedContainerType"
    END;

    PERFORM 1
    FROM "shared_containers" AS container
    INNER JOIN "worktrees" AS worktree
        ON worktree."id" = container."worktree_id"
    WHERE worktree."workspace_id" = OLD."id"
      AND container."container_type" IS DISTINCT FROM target_container_type
    FOR UPDATE OF container;

    IF EXISTS (
        SELECT 1
        FROM "shared_containers" AS container
        INNER JOIN "worktrees" AS worktree
            ON worktree."id" = container."worktree_id"
        WHERE worktree."workspace_id" = OLD."id"
          AND container."container_type" IS DISTINCT FROM target_container_type
          AND (
              EXISTS (
                  SELECT 1
                  FROM "shared_container_grants" AS grant_row
                  WHERE grant_row."container_id" = container."id"
              )
              OR EXISTS (
                  SELECT 1
                  FROM "shared_container_revisions" AS revision_row
                  WHERE revision_row."container_id" = container."id"
              )
          )
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'shared_container_workspace_type_invariant',
            MESSAGE = 'shared_container_workspace_type_invariant: Shared-container workspace type is immutable after publication';
    END IF;

    UPDATE "shared_containers" AS container
    SET "container_type" = target_container_type,
        "updated_at" = CURRENT_TIMESTAMP
    FROM "worktrees" AS worktree
    WHERE worktree."id" = container."worktree_id"
      AND worktree."workspace_id" = OLD."id"
      AND container."container_type" IS DISTINCT FROM target_container_type;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workspace_shared_container_type_invariant"
AFTER UPDATE OF "workspace_type" ON "workspaces"
FOR EACH ROW EXECUTE FUNCTION "sync_shared_container_type_for_workspace"();

-- Validate every direct container write too, so bypassing the service cannot
-- persist a classification that disagrees with the source workspace. Moving a
-- published container to another worktree is also forbidden even when both
-- workspaces happen to share the same broad classification.
CREATE FUNCTION "validate_shared_container_type"() RETURNS TRIGGER AS $$
DECLARE
    expected_container_type "SharedContainerType";
BEGIN
    SELECT CASE
        WHEN workspace_row."workspace_type" = 'COWORK'::"WorkspaceType"
            THEN 'COWORK_WORK_ENTRY'::"SharedContainerType"
        ELSE 'CODE_WORKTREE'::"SharedContainerType"
    END
    INTO expected_container_type
    FROM "worktrees" AS worktree
    INNER JOIN "workspaces" AS workspace_row
        ON workspace_row."id" = worktree."workspace_id"
    WHERE worktree."id" = NEW."worktree_id"
    FOR SHARE OF worktree, workspace_row;

    IF NOT FOUND OR NEW."container_type" IS DISTINCT FROM expected_container_type THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'shared_container_workspace_type_invariant',
            MESSAGE = 'shared_container_workspace_type_invariant: Shared-container type must match its source workspace';
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF (
            NEW."container_type" IS DISTINCT FROM OLD."container_type"
            OR NEW."worktree_id" IS DISTINCT FROM OLD."worktree_id"
        ) AND (
            EXISTS (
                SELECT 1
                FROM "shared_container_grants" AS grant_row
                WHERE grant_row."container_id" = OLD."id"
            )
            OR EXISTS (
                SELECT 1
                FROM "shared_container_revisions" AS revision_row
                WHERE revision_row."container_id" = OLD."id"
            )
        ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: Published shared-container classification is immutable';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_type_invariant"
BEFORE INSERT OR UPDATE OF "container_type", "worktree_id" ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_type"();

-- A worktree with a container cannot be reassigned to a different workspace:
-- container creation locks the worktree in SHARE mode, so either interleaving
-- observes the committed move or the move observes and rejects the container.
CREATE FUNCTION "prevent_shared_container_worktree_move"() RETURNS TRIGGER AS $$
BEGIN
    IF NEW."workspace_id" IS NOT DISTINCT FROM OLD."workspace_id" THEN
        RETURN NEW;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "shared_containers"
        WHERE "worktree_id" = OLD."id"
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'shared_container_workspace_type_invariant',
            MESSAGE = 'shared_container_workspace_type_invariant: A shared-container worktree cannot move between workspaces';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "worktree_shared_container_workspace_invariant"
BEFORE UPDATE OF "workspace_id" ON "worktrees"
FOR EACH ROW EXECUTE FUNCTION "prevent_shared_container_worktree_move"();

-- Revision manifests and lineage are immutable once published. Standalone
-- deletes are rejected while the owning container's FK cascade may remove its
-- entire lineage. The sole permitted update is the actor FK's ON DELETE SET
-- NULL cleanup. Parent rows must belong to this container (enforced here and
-- backstopped by the composite FK above) and precede the child revision, so
-- forward links and every multi-node cycle are impossible by construction.
CREATE FUNCTION "enforce_shared_container_revision_invariants"() RETURNS TRIGGER AS $$
DECLARE
    parent_revision INTEGER;
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM 1
        FROM "shared_containers"
        WHERE "id" = OLD."container_id";
        IF FOUND THEN
            RAISE EXCEPTION 'Shared-container revisions are immutable'
                USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF ROW(
            NEW."id",
            NEW."external_id",
            NEW."container_id",
            NEW."revision",
            NEW."schema_version",
            NEW."parent_revision_id",
            NEW."source_device_id",
            NEW."artifact_object_key",
            NEW."artifact_hash",
            NEW."artifact_size_bytes",
            NEW."created_at"
        ) IS DISTINCT FROM ROW(
            OLD."id",
            OLD."external_id",
            OLD."container_id",
            OLD."revision",
            OLD."schema_version",
            OLD."parent_revision_id",
            OLD."source_device_id",
            OLD."artifact_object_key",
            OLD."artifact_hash",
            OLD."artifact_size_bytes",
            OLD."created_at"
        ) OR (
            NEW."actor_user_id" IS DISTINCT FROM OLD."actor_user_id"
            AND NOT (
                OLD."actor_user_id" IS NOT NULL
                AND NEW."actor_user_id" IS NULL
                AND pg_trigger_depth() > 1
            )
        ) THEN
            RAISE EXCEPTION 'Shared-container revisions are immutable'
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW."parent_revision_id" IS NOT NULL THEN
        SELECT "revision"
        INTO parent_revision
        FROM "shared_container_revisions"
        WHERE "id" = NEW."parent_revision_id"
          AND "container_id" = NEW."container_id";

        -- This BEFORE trigger runs ahead of the composite
        -- ("parent_revision_id", "container_id") FK, so a parent that lives in
        -- another container is reported here as a container-scope violation
        -- rather than reaching the FK as a foreign-key violation. The FK
        -- remains as a backstop for any path that bypasses this trigger.
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Shared-container parent revision must belong to the same container'
                USING ERRCODE = '23514';
        END IF;

        IF parent_revision >= NEW."revision" THEN
            RAISE EXCEPTION 'Shared-container parent revision must be older'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_revision_invariants"
BEFORE INSERT OR UPDATE OR DELETE ON "shared_container_revisions"
FOR EACH ROW EXECUTE FUNCTION "enforce_shared_container_revision_invariants"();

-- Publish the initial/refreshed detail signal inside the grant transaction.
-- A concurrent revoke must wait for the grant row lock, then its delete trigger
-- removes this detail row before committing the revocation signal.
-- Updates cannot change capabilities while the exact-VIEW constraint exists,
-- so an update intentionally reuses the insert event id as an idempotent replay
-- repair. Expand the event generation before adding another capability.
CREATE FUNCTION "publish_shared_container_grant"(
    p_container_external_id UUID,
    p_container_revision INTEGER,
    p_recipient_user_id INTEGER,
    p_grant_external_id UUID
) RETURNS VOID AS $$
DECLARE
    inserted_event_id INTEGER;
BEGIN
    INSERT INTO "realtime_events" (
        "event_id",
        "type",
        "payload",
        "occurred_at",
        "owner_type",
        "owner_user_id",
        "owner_organization_team_id",
        "owner_organization_id"
    ) VALUES (
        'sharedcontainer:' || p_container_external_id::TEXT || ':' || p_recipient_user_id::TEXT || '@' || p_grant_external_id::TEXT || ':' || p_container_revision::TEXT,
        'sharedcontainer.detail',
        jsonb_build_object(
            'containerId', p_container_external_id::TEXT,
            'revision', p_container_revision
        ),
        CURRENT_TIMESTAMP,
        'USER'::"TelemetryOwnerType",
        p_recipient_user_id,
        NULL,
        NULL
    )
    ON CONFLICT ("event_id") DO NOTHING
    RETURNING "id" INTO inserted_event_id;

    IF inserted_event_id IS NOT NULL THEN
        PERFORM pg_notify('realtime_events', json_build_object(
            'id', inserted_event_id,
            'ownerType', 'USER',
            'ownerUserId', p_recipient_user_id,
            'ownerOrganizationTeamId', NULL,
            'ownerOrganizationId', NULL
        )::TEXT);
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "shared_container_grant_publish_realtime_trigger"() RETURNS TRIGGER AS $$
DECLARE
    container_record RECORD;
BEGIN
    SELECT "external_id", "revision"
    INTO container_record
    FROM "shared_containers"
    WHERE "id" = NEW."container_id";

    PERFORM "publish_shared_container_grant"(
        container_record."external_id",
        container_record."revision",
        NEW."recipient_user_id",
        NEW."external_id"
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_grant_publish_realtime"
AFTER INSERT OR UPDATE ON "shared_container_grants"
FOR EACH ROW EXECUTE FUNCTION "shared_container_grant_publish_realtime_trigger"();

-- Revocation is authorization state, so its durable replay mutation must
-- commit atomically with the grant deletion. Database triggers cover both
-- service-driven deletes and every FK cascade (membership, owner, org, and
-- source-worktree deletion). PostgreSQL delivers NOTIFY only after commit.
CREATE FUNCTION "revoke_shared_container_grant"(
    p_container_external_id UUID,
    p_container_revision INTEGER,
    p_recipient_user_id INTEGER,
    p_grant_external_id UUID
) RETURNS VOID AS $$
DECLARE
    inserted_event_id INTEGER;
    detail_prefix TEXT := 'sharedcontainer:' || p_container_external_id::TEXT || ':' || p_recipient_user_id::TEXT || '@';
    revocation_prefix TEXT := 'sharedcontainer-revoked:' || p_container_external_id::TEXT || ':' || p_recipient_user_id::TEXT || '@';
BEGIN
    DELETE FROM "realtime_events"
    WHERE "owner_type" = 'USER'::"TelemetryOwnerType"
      AND "owner_user_id" = p_recipient_user_id
      AND "owner_organization_team_id" IS NULL
      AND "owner_organization_id" IS NULL
      AND ("event_id" LIKE detail_prefix || '%' OR "event_id" LIKE revocation_prefix || '%');

    INSERT INTO "realtime_events" (
        "event_id",
        "type",
        "payload",
        "occurred_at",
        "owner_type",
        "owner_user_id",
        "owner_organization_team_id",
        "owner_organization_id"
    ) VALUES (
        revocation_prefix || p_grant_external_id::TEXT || ':' || p_container_revision::TEXT,
        'sharedcontainer.detail',
        jsonb_build_object(
            'containerId', p_container_external_id::TEXT,
            'revision', p_container_revision
        ),
        CURRENT_TIMESTAMP,
        'USER'::"TelemetryOwnerType",
        p_recipient_user_id,
        NULL,
        NULL
    )
    ON CONFLICT ("event_id") DO NOTHING
    RETURNING "id" INTO inserted_event_id;

    IF inserted_event_id IS NOT NULL THEN
        PERFORM pg_notify('realtime_events', json_build_object(
            'id', inserted_event_id,
            'ownerType', 'USER',
            'ownerUserId', p_recipient_user_id,
            'ownerOrganizationTeamId', NULL,
            'ownerOrganizationId', NULL
        )::TEXT);
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "shared_container_grant_revoke_realtime_trigger"() RETURNS TRIGGER AS $$
DECLARE
    container_record RECORD;
BEGIN
    SELECT "external_id", "revision"
    INTO container_record
    FROM "shared_containers"
    WHERE "id" = OLD."container_id";

    IF FOUND THEN
        PERFORM "revoke_shared_container_grant"(
            container_record."external_id",
            container_record."revision",
            OLD."recipient_user_id",
            OLD."external_id"
        );
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_grant_revoke_realtime"
BEFORE DELETE ON "shared_container_grants"
FOR EACH ROW EXECUTE FUNCTION "shared_container_grant_revoke_realtime_trigger"();

CREATE FUNCTION "shared_container_revoke_realtime_trigger"() RETURNS TRIGGER AS $$
DECLARE
    grant_record RECORD;
BEGIN
    FOR grant_record IN
        SELECT "external_id", "recipient_user_id"
        FROM "shared_container_grants"
        WHERE "container_id" = OLD."id"
    LOOP
        PERFORM "revoke_shared_container_grant"(
            OLD."external_id",
            OLD."revision",
            grant_record."recipient_user_id",
            grant_record."external_id"
        );
    END LOOP;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_revoke_realtime"
BEFORE DELETE ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "shared_container_revoke_realtime_trigger"();

ALTER TABLE "share_events" ADD COLUMN "shared_container_id" INTEGER;
ALTER TABLE "share_events" ADD COLUMN "target_user_id" INTEGER;
CREATE INDEX "share_events_shared_container_id_idx" ON "share_events"("shared_container_id");
CREATE INDEX "share_events_target_user_id_idx" ON "share_events"("target_user_id");
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_shared_container_id_fkey" FOREIGN KEY ("shared_container_id") REFERENCES "shared_containers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
