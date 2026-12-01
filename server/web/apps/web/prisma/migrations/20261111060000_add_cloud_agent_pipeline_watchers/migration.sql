-- Cloud chat watchers on cloud pipeline runs (CAN-6339): a
-- worktree_pipeline_completion watcher names a run instead of a chat.
ALTER TABLE "cloud_agent_watchers" ALTER COLUMN "target_chat_external_id" DROP NOT NULL;
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "target_operation_id" UUID;
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "target_terminal_statuses" VARCHAR(16)[] DEFAULT ARRAY[]::VARCHAR(16)[];
