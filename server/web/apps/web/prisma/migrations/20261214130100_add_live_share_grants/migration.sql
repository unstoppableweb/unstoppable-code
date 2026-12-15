-- Live share (CAN-10166): grants on the kept shared-container tables for a
-- worktree or Cowork work entry on its owner's computer. A live container has
-- no web anchor (no worktree or cloud chat); it names the owner's host relay
-- device and the entry's host-local id instead.
--
-- Authorization state, like the other shared-container tables: none of these
-- tables or columns join datastream_publication. organization_configs is
-- published whole-table, so its new boolean replicates on its own.
--
-- Rollback: every addition is inert while the `canopy-live-share` flag and
-- the relay's live-share switch are off. A code revert leaves the columns
-- null, the revocation table unread, and the setting unused; live rows, if
-- any, can be deleted with `DELETE FROM shared_containers WHERE container_type
-- IN ('LIVE_WORKTREE', 'LIVE_COWORK_ENTRY')`, which cascades their grants and
-- invites.

ALTER TABLE "shared_containers"
ADD COLUMN "host_device_id" VARCHAR(22),
ADD COLUMN "host_entry_id" VARCHAR(256);

-- Exactly one web anchor for web containers; none, and both host columns, for
-- live ones.
ALTER TABLE "shared_containers"
DROP CONSTRAINT "shared_containers_exactly_one_anchor_check",
ADD CONSTRAINT "shared_containers_exactly_one_anchor_check"
CHECK (
    CASE
        WHEN "container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType")
            THEN num_nonnulls("worktree_id", "cloud_chat_id") = 0
                AND "host_device_id" IS NOT NULL
                AND "host_entry_id" IS NOT NULL
        ELSE num_nonnulls("worktree_id", "cloud_chat_id") = 1
            AND "host_device_id" IS NULL
            AND "host_entry_id" IS NULL
    END
);

-- One live container per owner, host device and entry.
CREATE UNIQUE INDEX "shared_containers_owner_user_id_host_device_id_host_entry_i_key"
ON "shared_containers"("owner_user_id", "host_device_id", "host_entry_id");

-- The type trigger derived worktree-backed types from their workspace and
-- validated cloud-chat anchors. Live containers have neither; their host
-- binding is fixed once written, so a grant can never move to another
-- computer or entry.
CREATE OR REPLACE FUNCTION "validate_shared_container_type"() RETURNS TRIGGER AS $$
DECLARE
    expected_container_type "SharedContainerType";
BEGIN
    IF NEW."container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType") THEN
        IF NEW."cloud_chat_id" IS NOT NULL
           OR NEW."worktree_id" IS NOT NULL
           OR NEW."host_device_id" IS NULL
           OR NEW."host_entry_id" IS NULL THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: Live-share containers require a host binding and no web anchor';
        END IF;
    ELSIF NEW."container_type" = 'CLOUD_CHAT'::"SharedContainerType" THEN
        IF NEW."cloud_chat_id" IS NULL OR NEW."worktree_id" IS NOT NULL THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: Cloud-chat containers require a cloud-chat anchor';
        END IF;
    ELSE
        IF NEW."cloud_chat_id" IS NOT NULL OR NEW."worktree_id" IS NULL THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: Worktree containers require a worktree anchor';
        END IF;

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
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF (
            NEW."host_device_id" IS DISTINCT FROM OLD."host_device_id"
            OR NEW."host_entry_id" IS DISTINCT FROM OLD."host_entry_id"
        ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: A live-share host binding is immutable';
        END IF;
        IF (
            NEW."container_type" IS DISTINCT FROM OLD."container_type"
            OR NEW."worktree_id" IS DISTINCT FROM OLD."worktree_id"
            OR NEW."cloud_chat_id" IS DISTINCT FROM OLD."cloud_chat_id"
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
            OR EXISTS (
                SELECT 1
                FROM "shared_container_turn_attributions" AS attribution_row
                WHERE attribution_row."container_id" = OLD."id"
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

DROP TRIGGER "shared_container_type_invariant" ON "shared_containers";
CREATE TRIGGER "shared_container_type_invariant"
BEFORE INSERT OR UPDATE OF "container_type", "worktree_id", "cloud_chat_id", "host_device_id", "host_entry_id" ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_type"();

-- D21: outside sharing is on by default for live share.
ALTER TABLE "organization_configs"
ADD COLUMN "allow_external_live_sharing" BOOLEAN NOT NULL DEFAULT TRUE;

-- Invitation attempts, append-only for 24 h: the per-owner hourly limit and
-- the per-address email cooldown survive removing people or ending a share.
CREATE TABLE "live_share_invite_attempts" (
    "id" SERIAL NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "normalized_email" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_share_invite_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "live_share_invite_attempts_owner_user_id_created_at_idx"
ON "live_share_invite_attempts"("owner_user_id", "created_at");
CREATE INDEX "live_share_invite_attempts_owner_user_id_normalized_email_idx"
ON "live_share_invite_attempts"("owner_user_id", "normalized_email");

ALTER TABLE "live_share_invite_attempts"
ADD CONSTRAINT "live_share_invite_attempts_owner_user_id_fkey"
FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Revoked grants the device relay pulls to close viewer sockets.
CREATE TABLE "live_share_grant_revocations" (
    "id" SERIAL NOT NULL,
    "grant_external_id" UUID NOT NULL,
    "revoked_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_share_grant_revocations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "live_share_grant_revocations_grant_external_id_key"
ON "live_share_grant_revocations"("grant_external_id");
CREATE INDEX "live_share_grant_revocations_revoked_at_idx"
ON "live_share_grant_revocations"("revoked_at");

-- Every deleted live grant is recorded, whatever deleted it: an owner's
-- removal, a membership cascade, an organization setting, deactivation, or
-- the end of its share. Two triggers cover that, because a grant deleted by
-- its container's cascade can no longer see the container:
--   * a grant delete whose live container still exists records the grant;
--   * a live container's own BEFORE DELETE records every grant it is about
--     to take with it.
-- Grants of other container types are never recorded. The stamp is UTC
-- `clock_timestamp()`, taken once the row lock is held: a mint that read the
-- grant under FOR SHARE has finished by then, and its mint time, read
-- before that, is never later.
CREATE FUNCTION "record_live_share_revocations"(p_grant_external_ids UUID[]) RETURNS VOID AS $$
DECLARE
    stamp TIMESTAMP(3) := clock_timestamp() AT TIME ZONE 'UTC';
BEGIN
    INSERT INTO "live_share_grant_revocations" (
        "grant_external_id", "revoked_at", "created_at", "updated_at"
    )
    SELECT grant_external_id, stamp, stamp, stamp
    FROM unnest(p_grant_external_ids) AS grant_external_id
    ON CONFLICT ("grant_external_id") DO UPDATE
    SET "revoked_at" = EXCLUDED."revoked_at",
        "updated_at" = EXCLUDED."updated_at";
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "record_live_share_grant_revocation"() RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM "shared_containers"
        WHERE "id" = OLD."container_id"
          AND "container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType")
    ) THEN
        PERFORM "record_live_share_revocations"(ARRAY[OLD."external_id"]);
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_grant_record_live_share_revocation"
AFTER DELETE ON "shared_container_grants"
FOR EACH ROW EXECUTE FUNCTION "record_live_share_grant_revocation"();

CREATE FUNCTION "record_live_share_container_revocations"() RETURNS TRIGGER AS $$
BEGIN
    -- Lock the grants first, so the stamp below comes after any mint's
    -- FOR SHARE read of them, as the grant trigger's does.
    PERFORM 1 FROM "shared_container_grants"
    WHERE "container_id" = OLD."id"
    FOR UPDATE;
    PERFORM "record_live_share_revocations"(ARRAY(
        SELECT "external_id" FROM "shared_container_grants"
        WHERE "container_id" = OLD."id"
    ));
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_record_live_share_revocations"
BEFORE DELETE ON "shared_containers"
FOR EACH ROW
WHEN (OLD."container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType"))
EXECUTE FUNCTION "record_live_share_container_revocations"();

-- Deactivation ends live share both ways: the account's live shares (with
-- their grants and invites) and its live grants as a viewer. Deleting them
-- records each grant's revocation through the trigger above.
CREATE FUNCTION "revoke_live_share_on_user_deactivation"() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM "shared_container_grants" AS grant_row
    USING "shared_containers" AS container
    WHERE grant_row."container_id" = container."id"
      AND grant_row."recipient_user_id" = NEW."id"
      AND container."container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType");
    DELETE FROM "shared_containers"
    WHERE "owner_user_id" = NEW."id"
      AND "container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType");
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "users_revoke_live_share_on_deactivation"
AFTER UPDATE OF "status" ON "users"
FOR EACH ROW
WHEN (OLD."status" = 'ACTIVE'::"UserStatus" AND NEW."status" <> 'ACTIVE'::"UserStatus")
EXECUTE FUNCTION "revoke_live_share_on_user_deactivation"();
