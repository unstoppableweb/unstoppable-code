-- CAN-3517: repair activity filed under the wrong scope before CAN-3515.
-- A recorded activity ownership transfer now has a direction:
-- TO_ORGANIZATION (a bound checkout's Personal rows move to the organization
-- that owns its project, CAN-3418 and the repair) or TO_PERSONAL (a Personal
-- checkout's rows that were filed in an organization return to the member).
-- A TO_PERSONAL return is vouched for by no organization project, so
-- tracked_workspace_id becomes nullable, and it never holds the one-unreversed
-- -move-per-workspace slot (active_workspace_id).
--
-- activity_ownership_transfers is operational authorization history and is
-- intentionally excluded from datastream_publication (see
-- 20260929000000_add_activity_ownership_transfers), so no manual publication
-- migration is required. The moved activity rows stay in their
-- already-published tables; only their owner columns are updated.

-- CreateEnum
CREATE TYPE "ActivityOwnershipTransferDirection" AS ENUM ('TO_ORGANIZATION', 'TO_PERSONAL');

-- AlterTable
ALTER TABLE "activity_ownership_transfers" ADD COLUMN     "direction" "ActivityOwnershipTransferDirection" NOT NULL DEFAULT 'TO_ORGANIZATION',
ALTER COLUMN "tracked_workspace_id" DROP NOT NULL;

-- A move to an organization is always verified against one of its projects
-- and holds the active slot until reversed; a return to Personal never does.
ALTER TABLE "activity_ownership_transfers"
    DROP CONSTRAINT "activity_ownership_transfers_active_slot_check";
ALTER TABLE "activity_ownership_transfers"
    ADD CONSTRAINT "activity_ownership_transfers_active_slot_check" CHECK (
        (
            "direction" = 'TO_ORGANIZATION'
            AND "tracked_workspace_id" IS NOT NULL
            AND (
                ("reversed_at" IS NULL AND "active_workspace_id" = "workspace_id")
                OR ("reversed_at" IS NOT NULL AND "active_workspace_id" IS NULL)
            )
        )
        OR (
            "direction" = 'TO_PERSONAL'
            AND "active_workspace_id" IS NULL
        )
    );
