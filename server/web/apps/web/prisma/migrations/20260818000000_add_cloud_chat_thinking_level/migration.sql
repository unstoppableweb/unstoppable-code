-- Persist the last explicit cloud-chat thinking level so a bootstrap/reload can
-- reseed the composer. Null means no sticky override is currently stored. On
-- the wire, omission preserves the current setting, null resets it, and `off`
-- is a concrete sticky value stored verbatim.
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `cloud_chats` is absent from the datastream_publication bootstrap and every
-- dated publication migration. The table is unpublished, so this additive
-- column needs no apps/web/manual-migrations change.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "thinking_level" TEXT;
