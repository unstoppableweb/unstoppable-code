-- Live share binding rechecks (CAN-10177, CAN-10118 D28): a live share's
-- organization is derived from its owner's project binding for the entry's
-- workspace (workspace_instances to tracked_workspaces). When that binding
-- changes, the share is queued here, whatever changed it: a claim, a detach
-- or access revoke, a re-key, a project moving organization or being deleted,
-- or a cascade. The relay's revocation pull and the viewer's list rederive
-- each queued share and delete its grants and invites when it no longer
-- stands; the grant delete trigger then records each revocation, so the
-- relay closes the viewers' sockets on its next pull.
--
-- The triggers only queue; they never decide. Deriving stays in one place
-- (resolveLiveShareWorkspaceOwner), and a change that leaves the share
-- standing costs one recheck that revokes nothing.
--
-- Authorization state: not added to datastream_publication.
--
-- Rollback: drop the triggers, the functions and the table. A code revert
-- alone leaves the table filling with one row per live share, bounded by the
-- shares, and nothing reads it.

CREATE TABLE "live_share_binding_rechecks" (
    "id" SERIAL NOT NULL,
    "container_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_share_binding_rechecks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "live_share_binding_rechecks_container_id_key"
ON "live_share_binding_rechecks"("container_id");

ALTER TABLE "live_share_binding_rechecks"
ADD CONSTRAINT "live_share_binding_rechecks_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Queues the owner's live shares on these workspaces. A re-keyed id
-- (`released_` and a digest of the project and the original id) can't be
-- traced back to its workspace, so it queues every live share of the owner.
--
-- A share already queued stays queued once, but its row is touched: a
-- recheck that takes the row then waits for this transaction and derives
-- after it commits, and one that took the row first makes this insert wait
-- and then queue the share again. Either way no change goes unchecked.
CREATE FUNCTION "queue_live_share_binding_rechecks"(
    p_owner_user_id INTEGER,
    p_local_workspace_ids TEXT[]
) RETURNS VOID AS $$
DECLARE
    stamp TIMESTAMP(3) := clock_timestamp() AT TIME ZONE 'UTC';
    every_share BOOLEAN := EXISTS (
        SELECT 1 FROM unnest(p_local_workspace_ids) AS workspace_id
        WHERE left(workspace_id, 9) = 'released_'
    );
BEGIN
    INSERT INTO "live_share_binding_rechecks" ("container_id", "created_at", "updated_at")
    SELECT container."id", stamp, stamp
    FROM "shared_containers" AS container
    WHERE container."owner_user_id" = p_owner_user_id
      AND container."container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType")
      AND container."host_workspace_id" IS NOT NULL
      AND (every_share OR container."host_workspace_id" = ANY (p_local_workspace_ids))
    ON CONFLICT ("container_id") DO UPDATE
    SET "updated_at" = EXCLUDED."updated_at";
END;
$$ LANGUAGE plpgsql;

-- A binding inserted, deleted (cascades included), or moved between states,
-- workspaces, projects or accounts: both its old and new workspace.
CREATE FUNCTION "queue_live_share_rechecks_for_instance"() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        PERFORM "queue_live_share_binding_rechecks"(OLD."actor_user_id", ARRAY[OLD."local_workspace_id"]::TEXT[]);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        PERFORM "queue_live_share_binding_rechecks"(NEW."actor_user_id", ARRAY[NEW."local_workspace_id"]::TEXT[]);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workspace_instances_queue_live_share_rechecks"
AFTER INSERT OR DELETE ON "workspace_instances"
FOR EACH ROW EXECUTE FUNCTION "queue_live_share_rechecks_for_instance"();

CREATE TRIGGER "workspace_instances_queue_live_share_rechecks_on_update"
AFTER UPDATE OF "state", "local_workspace_id", "tracked_workspace_id", "actor_user_id" ON "workspace_instances"
FOR EACH ROW
WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."local_workspace_id" IS DISTINCT FROM NEW."local_workspace_id"
    OR OLD."tracked_workspace_id" IS DISTINCT FROM NEW."tracked_workspace_id"
    OR OLD."actor_user_id" IS DISTINCT FROM NEW."actor_user_id"
)
EXECUTE FUNCTION "queue_live_share_rechecks_for_instance"();

-- A project changing owner or state: every binding of it. A hard delete
-- cascades its bindings, which the instance trigger queues.
CREATE FUNCTION "queue_live_share_rechecks_for_tracked_workspace"() RETURNS TRIGGER AS $$
BEGIN
    PERFORM "queue_live_share_binding_rechecks"(instance."actor_user_id", ARRAY[instance."local_workspace_id"]::TEXT[])
    FROM "workspace_instances" AS instance
    WHERE instance."tracked_workspace_id" = NEW."id";
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "tracked_workspaces_queue_live_share_rechecks"
AFTER UPDATE OF "state", "owner_type", "owner_user_id", "owner_organization_id" ON "tracked_workspaces"
FOR EACH ROW
WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."owner_type" IS DISTINCT FROM NEW."owner_type"
    OR OLD."owner_user_id" IS DISTINCT FROM NEW."owner_user_id"
    OR OLD."owner_organization_id" IS DISTINCT FROM NEW."owner_organization_id"
)
EXECUTE FUNCTION "queue_live_share_rechecks_for_tracked_workspace"();
