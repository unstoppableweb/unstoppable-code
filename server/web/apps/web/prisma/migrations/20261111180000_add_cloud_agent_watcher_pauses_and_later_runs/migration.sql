-- Cloud pipeline watchers report pauses and follow later runs (CAN-6391): a
-- worktree_pipeline_completion watcher without a run follows the runs its
-- chat starts after it was armed, of one workflow or any, and a pause it
-- reported is kept so it is not delivered twice.
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "target_pipeline_id" VARCHAR(512);
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "armed_at" TIMESTAMP(3);
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "reported_pause_keys" VARCHAR(128)[] DEFAULT ARRAY[]::VARCHAR(128)[];
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "tracked_run_ids" UUID[] DEFAULT ARRAY[]::UUID[];
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "delivery_count" INTEGER NOT NULL DEFAULT 0;
