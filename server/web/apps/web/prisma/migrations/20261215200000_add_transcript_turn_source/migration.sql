-- Who started each chat turn, and whether it armed a watcher or wakeup for its
-- own chat, so the completed-run sweep pushes only work a person is waiting on.
-- Additive: a nullable enum column and a boolean with a constant default, both
-- metadata-only in PostgreSQL. Old code never reads them, so this is safe under
-- a rolling deploy.

-- CreateEnum
CREATE TYPE "TelemetryTurnSource" AS ENUM ('PERSON', 'AGENT', 'CONTINUATION');

-- AlterTable
ALTER TABLE "transcript_turns" ADD COLUMN "turn_source" "TelemetryTurnSource",
ADD COLUMN "awaiting_wake" BOOLEAN NOT NULL DEFAULT false;
