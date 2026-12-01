-- ---------------------------------------------------------------------------
-- Cloud workspace host mode (REG-2859): the per-workspace opt-in toggle, the
-- ports it declares on the workspace's Core sandbox, and the drift signal the
-- best-effort Core sync uses to guarantee repair.
--
-- All four columns are additive with defaults, so existing rows need no
-- backfill. `host_ports` is stored even while the toggle is off — the toggle
-- gates the sandbox sync, not storage — so re-enabling restores the same
-- ports. `host_ports_sync_pending` is set when a Core sync fails or is
-- deferred, and `host_ports_sync_generation` advances with every such mark so
-- an older successful reconciliation can clear only the exact marker it
-- observed, even after host settings cycle back to the same values.
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `datastream_publication` uses explicit per-table column lists and
-- `cloud_workspaces` is not a member of it. Adding columns to an UNPUBLISHED
-- table changes no publication membership and no column list, so no
-- `apps/web/manual-migrations/` change is required.
-- ---------------------------------------------------------------------------

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN     "host_mode_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "host_ports" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN     "host_ports_sync_generation" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "host_ports_sync_pending" BOOLEAN NOT NULL DEFAULT false;
