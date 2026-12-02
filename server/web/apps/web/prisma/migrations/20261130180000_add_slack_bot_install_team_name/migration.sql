-- Slack workspace name (CAN-8455): the name `oauth.v2.access` reports for the
-- install's team, saved at install. The Slack settings card shows it when a
-- link has no name of its own (Sign in with Slack's `openid` id_token carries
-- none). Additive and nullable with no backfill: the settings read names an
-- older install from Slack's `auth.test` the first time it shows it, pods on
-- the old build keep working under a rolling deploy, and a rollback leaves a
-- harmless column.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_bot_installs` holds encrypted bot tokens and is not a member of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "slack_bot_installs" ADD COLUMN     "team_name" VARCHAR(120);
