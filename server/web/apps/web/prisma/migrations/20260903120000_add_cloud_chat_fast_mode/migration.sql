-- Persist the cloud chat's Fast-mode selection so reloads, retries, and native
-- continuation forks keep the UI and Core session configuration aligned.
-- NULL means Canopy has never sent the setting, preserving compatibility with
-- Core versions that predate Fast mode. FALSE is an explicit Standard reset.
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `cloud_chats` is absent from the datastream_publication bootstrap and every
-- dated publication migration. The table is unpublished, so this additive
-- column needs no apps/web/manual-migrations change or infrastructure update.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN "fast_mode" BOOLEAN;
