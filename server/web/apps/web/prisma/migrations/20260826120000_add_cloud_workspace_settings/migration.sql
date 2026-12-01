-- ---------------------------------------------------------------------------
-- Cloud workspace settings (REG-2847): the description/color blurb the settings
-- dialog edits, plus the two agent defaults new chats inherit — a system-prompt
-- instruction block and a `PortalChatTabPluginSelections` snapshot.
--
-- All four columns are nullable and additive: existing rows need no backfill,
-- and NULL is the "unset" state every read path already has to handle (no
-- instructions, no default selections, no color, no description).
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `datastream_publication` uses explicit per-table column lists and
-- `cloud_workspaces` is not a member of it. Adding columns to an UNPUBLISHED
-- table changes no publication membership and no column list, so no
-- `apps/web/manual-migrations/` change is required.
-- ---------------------------------------------------------------------------

ALTER TABLE "cloud_workspaces" ADD COLUMN "description" TEXT;
ALTER TABLE "cloud_workspaces" ADD COLUMN "color" VARCHAR(16);
ALTER TABLE "cloud_workspaces" ADD COLUMN "default_agent_instructions" TEXT;
ALTER TABLE "cloud_workspaces" ADD COLUMN "default_plugin_selections" JSONB;
