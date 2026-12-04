-- Record how many files Slack listed on each recorded message, so the
-- dispatch worker can tell the Orchestrator a file came with the request.
-- Existing rows default to 0.

-- AlterTable
ALTER TABLE "slack_events" ADD COLUMN "file_count" INTEGER NOT NULL DEFAULT 0;
