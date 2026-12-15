-- Live share binding recheck backoff (CAN-10197). A recheck that fails or
-- runs out of time is put off (failed_attempts, retry_at) instead of staying
-- at the front of the queue, so it can't hold back the shares queued behind
-- it. A share queued again by a newer binding change is due at once, and
-- bumps version, so a backoff written for the version a recheck read never
-- lands on the newer change.
--
-- Authorization state: not added to datastream_publication.
--
-- Rollback: a code revert leaves the three columns unused, and the function
-- below still maintains them. To remove them, restore the previous
-- queue_live_share_binding_rechecks (its conflict clause set only
-- updated_at) and drop the three columns.

ALTER TABLE "live_share_binding_rechecks"
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "failed_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "retry_at" TIMESTAMP(3);

-- As in 20261214220000, except a share already queued is also due again at
-- once, its backoff cleared and its version bumped.
CREATE OR REPLACE FUNCTION "queue_live_share_binding_rechecks"(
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
    SET "updated_at" = EXCLUDED."updated_at",
        "version" = "live_share_binding_rechecks"."version" + 1,
        "failed_attempts" = 0,
        "retry_at" = NULL;
END;
$$ LANGUAGE plpgsql;
