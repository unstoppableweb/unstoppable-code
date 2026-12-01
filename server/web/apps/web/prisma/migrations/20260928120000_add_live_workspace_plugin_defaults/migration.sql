-- REG-3015: workspace default plugin selections apply to existing chats too.
--
-- `cloud_workspaces.default_plugin_selections_revision` advances whenever the
-- defaults change. `cloud_chats.applied_defaults_revision` records the revision
-- a chat's capability bundle was last built against, and
-- `cloud_chats.plugin_selection_overrides` holds the chat's own additions and
-- removals relative to those defaults. A chat behind its workspace rebuilds its
-- bundle before its next turn.
--
-- No backfill. Every workspace starts at revision 0 and every chat at applied
-- revision 0, so no existing chat is behind its workspace. Existing chats keep
-- NULL overrides and exactly the selection their pinned bundle has: the
-- service normalizes each one on first use, or before its workspace's defaults
-- next change (against the defaults it has been running under), to added =
-- the chat's bundle selection minus the defaults and removed = the defaults
-- minus that selection; a chat without a bundle selected nothing, so every
-- default counts as removed. Only defaults added after that reach it. Deriving
-- this from `capability_bundles.payload` provenance in SQL would rewrite every
-- chat row inside this migration.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md): neither
-- `cloud_workspaces` nor `cloud_chats` is in `init` or any dated `_add_`
-- publication migration, so these additive operational columns need no manual
-- publication migration and no external Datastream configuration change.
--
-- Rollback: the columns are new and optional. Dropping them only loses the
-- per-chat overrides; chats then fall back to their pinned bundles.

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN     "default_plugin_selections_revision" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "applied_defaults_revision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "plugin_selection_overrides" JSONB;
