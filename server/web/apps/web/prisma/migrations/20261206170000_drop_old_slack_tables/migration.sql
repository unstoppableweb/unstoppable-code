-- CAN-9015: drop Slack's old tables. CAN-9008 (#12076) moved the Slack bot
-- onto the shared `channel_*` tables and kept writing these beside them, behind
-- the `canopy-web-slack-channel-tables` flag, only so web could roll back.
-- This release stops reading and writing them and drops the seven tables:
-- `slack_account_links`, `slack_link_attempts`, `slack_connect_intents`,
-- `slack_events`, `slack_mention_dispatches`, `slack_dispatch_updates` and
-- `slack_setup_notices`. `slack_bot_installs` stays.
--
-- IRREVERSIBLE: once this runs in an environment, web there can no longer roll
-- back past this release for Slack, and the rows in these tables are gone. The
-- owner signed off on the drop with the new tables live in every hosted
-- environment, waiving the 72-hour soak and the final `verify` run.
--
-- ROLLOUT WINDOW (accepted): the migration Job runs before the pods roll out.
-- Until the web and Slack worker rollouts finish, a Slack write on an old-build
-- pod fails as a whole, because it still mirrors into these tables in the same
-- transaction. Slack's event retries and Pub/Sub redelivery cover most of that
-- window; a Connect Slack started in it may need a retry.
--
-- INSTALLS THAT NEVER TURNED THE FLAG ON: the flag's unconfigured default kept
-- an install without LaunchDarkly (self-host, local development) reading these
-- tables. Its Slack rows from before CAN-9008 deployed exist only here unless
-- the operator backfill ran, so after this release its people reconnect Slack
-- in Settings, and its open follow-up windows and in-flight requests are lost.
-- Hosted environments are not affected.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md): none of the
-- seven tables is a member of `datastream_publication` or appears in the
-- manual publication declarations, so no manual publication migration or
-- infrastructure Datastream change is required.
--
-- LOCK TIMEOUT: dropping the foreign keys to `users`, `agent_connections` and
-- `agent_remote_identities` takes an ACCESS EXCLUSIVE lock on those tables,
-- held until this migration commits; a drop waiting for its lock also queues
-- other statements on that table for up to the timeout. `lock_timeout` keeps a
-- long transaction on them from stalling this migration and queueing every
-- query behind it. The migration is then expected to fail without changing
-- anything, because Postgres runs a multi-statement script as one implicit
-- transaction. Before recovering, confirm all seven tables still exist.
-- Recover from the repository root with
--   DATABASE_URL=<environment url> pnpm --filter @canopy/web exec prisma \
--     migrate resolve --rolled-back 20261206170000_drop_old_slack_tables
-- and redeploy.

SET lock_timeout = '10s';

-- DropForeignKey
ALTER TABLE "slack_account_links" DROP CONSTRAINT "slack_account_links_user_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_account_links" DROP CONSTRAINT "slack_account_links_agent_remote_identity_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_account_links" DROP CONSTRAINT "slack_account_links_agent_connection_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_link_attempts" DROP CONSTRAINT "slack_link_attempts_user_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_connect_intents" DROP CONSTRAINT "slack_connect_intents_user_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_connect_intents" DROP CONSTRAINT "slack_connect_intents_agent_remote_identity_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_mention_dispatches" DROP CONSTRAINT "slack_mention_dispatches_slack_event_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_mention_dispatches" DROP CONSTRAINT "slack_mention_dispatches_user_id_fkey";

-- DropForeignKey
ALTER TABLE "slack_dispatch_updates" DROP CONSTRAINT "slack_dispatch_updates_slack_mention_dispatch_id_fkey";

-- DropTable
DROP TABLE "slack_dispatch_updates";

-- DropTable
DROP TABLE "slack_mention_dispatches";

-- DropTable
DROP TABLE "slack_events";

-- DropTable
DROP TABLE "slack_setup_notices";

-- DropTable
DROP TABLE "slack_link_attempts";

-- DropTable
DROP TABLE "slack_connect_intents";

-- DropTable
DROP TABLE "slack_account_links";

RESET lock_timeout;
