-- Session chain links on cloud_chat_core_sessions (REG-3022 C3). Additive
-- only: one new enum and two nullable columns with no default, so no
-- existing row is rewritten. Nothing is backfilled: a row with no successor
-- kind is a legacy fork whose history its successor carries.
--
-- A row now records how its session was succeeded on the chat:
-- CORE_FORK (a Core continue; the successor carries the history),
-- RECOVERY_REBIND (a fresh session on a rebuilt worktree's sandbox; the
-- history stays readable only on this session) or ABANDONED (a session that
-- never became the chat's, kept only for its purge).
--
-- cloud_chat_core_sessions is absent from the baseline and all dated
-- Datastream publication declarations. These operational columns stay
-- unpublished; no manual publication or infrastructure change is needed.

-- CreateEnum
CREATE TYPE "CloudChatSessionSuccession" AS ENUM ('CORE_FORK', 'RECOVERY_REBIND', 'ABANDONED');

-- AlterTable
ALTER TABLE "cloud_chat_core_sessions" ADD COLUMN     "successor_core_agent_session_id" TEXT,
ADD COLUMN     "successor_kind" "CloudChatSessionSuccession";
