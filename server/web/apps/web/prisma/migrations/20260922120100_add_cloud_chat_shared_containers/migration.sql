-- Cloud-chat containers reuse the live shared-container authorization rail but
-- remain intentionally excluded from datastream_publication with the existing
-- shared-container tables. Backend identity is derived from container_type and
-- is not persisted separately.
ALTER TABLE "shared_containers"
ALTER COLUMN "worktree_id" DROP NOT NULL,
ADD COLUMN "cloud_chat_id" INTEGER,
ADD CONSTRAINT "shared_containers_exactly_one_anchor_check"
CHECK (num_nonnulls("worktree_id", "cloud_chat_id") = 1);

CREATE UNIQUE INDEX "shared_containers_cloud_chat_id_key"
ON "shared_containers"("cloud_chat_id");

ALTER TABLE "shared_containers"
ADD CONSTRAINT "shared_containers_cloud_chat_id_fkey"
FOREIGN KEY ("cloud_chat_id") REFERENCES "cloud_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "shared_container_grants"
DROP CONSTRAINT "shared_container_grants_capabilities_check",
ADD CONSTRAINT "shared_container_grants_capabilities_check"
CHECK ("capabilities" IN (ARRAY['VIEW']::"SharedContainerCapability"[], ARRAY['VIEW', 'PROMPT']::"SharedContainerCapability"[]));

CREATE TABLE "shared_container_turn_attributions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_id" INTEGER NOT NULL,
    "client_request_id" UUID NOT NULL,
    "actor_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_turn_attributions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "shared_container_turn_attributions_external_id_key"
ON "shared_container_turn_attributions"("external_id");
CREATE UNIQUE INDEX "shared_container_turn_attributions_container_id_client_request_id_key"
ON "shared_container_turn_attributions"("container_id", "client_request_id");
CREATE INDEX "shared_container_turn_attributions_actor_user_id_idx"
ON "shared_container_turn_attributions"("actor_user_id");

ALTER TABLE "shared_container_turn_attributions"
ADD CONSTRAINT "shared_container_turn_attributions_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_container_turn_attributions"
ADD CONSTRAINT "shared_container_turn_attributions_actor_user_id_fkey"
FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The original trigger derives worktree-backed container types from their
-- workspace. Cloud chats have no worktree, so validate their anchor directly
-- and preserve the same published-container immutability rule.
CREATE OR REPLACE FUNCTION "validate_shared_container_type"() RETURNS TRIGGER AS $$
DECLARE
    expected_container_type "SharedContainerType";
BEGIN
    IF NEW."container_type" = 'CLOUD_CHAT'::"SharedContainerType" THEN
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
BEFORE INSERT OR UPDATE OF "container_type", "worktree_id", "cloud_chat_id" ON "shared_containers"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_type"();
