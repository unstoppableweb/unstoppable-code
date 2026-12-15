-- Server-verified live share organization (CAN-10169, CAN-10118 D28): a live
-- container names the entry's workspace on the host, its local workspace id,
-- so the server can derive the share's organization from the owner's project
-- binding (workspace_instances) at creation and again at every token mint.
--
-- Nullable: live rows created before this migration have no workspace. They
-- never mint again, and the owner's next share.create backfills it once when
-- the derived organization matches the share's. Once set it is immutable, like
-- the host device and entry. Other container types never carry it.
--
-- Authorization state: not added to datastream_publication.
--
-- Rollback: inert while `canopy-live-share` is off, since nothing inserts
-- live rows. A code revert must also restore the previous migration's
-- validate_shared_container_type, or the old code's live inserts fail the
-- new workspace rule. The column itself can stay.

ALTER TABLE "shared_containers"
ADD COLUMN "host_workspace_id" VARCHAR(128);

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
            AND "host_workspace_id" IS NULL
    END
);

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
        -- New live containers name the entry's workspace (CAN-10169). Rows
        -- from before it stay null; they never mint and may be backfilled once.
        IF TG_OP = 'INSERT' AND NEW."host_workspace_id" IS NULL THEN
            RAISE EXCEPTION USING
                ERRCODE = '23514',
                CONSTRAINT = 'shared_container_workspace_type_invariant',
                MESSAGE = 'shared_container_workspace_type_invariant: Live-share containers require a host workspace';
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
            OR (
                OLD."host_workspace_id" IS NOT NULL
                AND NEW."host_workspace_id" IS DISTINCT FROM OLD."host_workspace_id"
            )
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
BEFORE INSERT OR UPDATE OF "container_type", "worktree_id", "cloud_chat_id", "host_device_id", "host_entry_id", "host_workspace_id" ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_type"();
