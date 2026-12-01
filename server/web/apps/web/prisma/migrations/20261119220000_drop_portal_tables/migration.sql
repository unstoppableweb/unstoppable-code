-- CAN-7213: drop the retired Portal tables and enums. CAN-5986 (#9755) removed
-- every read and write of them and kept the tables only so web could roll
-- back. This drops the nine `portal_*` tables (sessions, auth attempts, auth
-- code deliveries, commands, events, event projection cursors, cached
-- entities, chat messages, chat attachments) and the seven Portal enums.
--
-- IRREVERSIBLE: once this runs in an environment, web there can no longer roll
-- back past #9755, and the Portal rows are gone.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `portal_auth_code_deliveries` is a member of `datastream_publication` with an
-- explicit column list (`encrypted_code` excluded). The other eight tables
-- were never published. Postgres silently removes a dropped table from a
-- publication, so the ordering below is enforced by the rollout, not here.
--
-- Prerequisites, in each environment, before this deploys there:
--   1. The paired infrastructure change that removes the table from the
--      Datastream stream and from the replication role's grants is applied.
--   2. Where `datastream_publication` exists,
--      `manual-migrations/20261119_remove_portal_auth_code_deliveries_from_datastream_publication`
--      has run.
--   3. The `canopy/portal-attachments/` prefix in the private quarantine
--      bucket is deleted.
--
-- LOCK TIMEOUT: dropping the foreign keys to `users` and `user_api_keys` takes
-- an ACCESS EXCLUSIVE lock on those tables, held until this migration commits.
-- `lock_timeout` keeps a long transaction on them from stalling this migration
-- and queueing every query behind it. The migration is then expected to fail
-- without changing anything, because Postgres runs a multi-statement script as
-- one implicit transaction. Before recovering, confirm all nine tables still
-- exist. Recover from the repository root with
--   DATABASE_URL=<environment url> pnpm --filter @canopy/web exec prisma \
--     migrate resolve --rolled-back 20261119220000_drop_portal_tables
-- and redeploy.

SET lock_timeout = '10s';

-- DropForeignKey
ALTER TABLE "portal_sessions" DROP CONSTRAINT "portal_sessions_user_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_sessions" DROP CONSTRAINT "portal_sessions_api_key_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_auth_attempts" DROP CONSTRAINT "portal_auth_attempts_user_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_auth_attempts" DROP CONSTRAINT "portal_auth_attempts_session_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_commands" DROP CONSTRAINT "portal_commands_session_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_events" DROP CONSTRAINT "portal_events_session_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_event_projection_cursors" DROP CONSTRAINT "portal_event_projection_cursors_session_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_cached_entities" DROP CONSTRAINT "portal_cached_entities_session_id_fkey";

-- DropForeignKey
ALTER TABLE "portal_chat_messages" DROP CONSTRAINT "portal_chat_messages_session_id_fkey";

-- DropTable
DROP TABLE "portal_sessions";

-- DropTable
DROP TABLE "portal_auth_attempts";

-- DropTable
DROP TABLE "portal_auth_code_deliveries";

-- DropTable
DROP TABLE "portal_commands";

-- DropTable
DROP TABLE "portal_events";

-- DropTable
DROP TABLE "portal_event_projection_cursors";

-- DropTable
DROP TABLE "portal_cached_entities";

-- DropTable
DROP TABLE "portal_chat_messages";

-- DropTable
DROP TABLE "portal_chat_attachments";

-- DropEnum
DROP TYPE "PortalSessionStatus";

-- DropEnum
DROP TYPE "PortalClientPlatform";

-- DropEnum
DROP TYPE "PortalConnectionStatus";

-- DropEnum
DROP TYPE "PortalCommandStatus";

-- DropEnum
DROP TYPE "PortalAuthAttemptResult";

-- DropEnum
DROP TYPE "PortalChatScope";

-- DropEnum
DROP TYPE "PortalChatAttachmentStatus";

RESET lock_timeout;
