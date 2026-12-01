-- ---------------------------------------------------------------------------
-- Persist user-defined ordering for visible cloud workspaces (REG-2820).
-- The nullable column is intentionally additive: existing all-NULL rows retain
-- their created-at order, and newly created rows sort last without changing the
-- workspace creation path.
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `datastream_publication` uses explicit per-table column lists and
-- `cloud_workspaces` is not a member of it. Adding a column to an UNPUBLISHED
-- table changes no publication membership and no column list, so no
-- `apps/web/manual-migrations/` change is required.
-- ---------------------------------------------------------------------------

ALTER TABLE "cloud_workspaces" ADD COLUMN "sort_order" INTEGER;
