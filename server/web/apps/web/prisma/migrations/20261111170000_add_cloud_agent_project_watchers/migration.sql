-- Cloud project chat watchers (CAN-6310). A project_new_chat_started watcher
-- watches a project, or one of its tasks, for a chat that starts after it was
-- armed (`started_after`), and remembers the chats in its scope found to have
-- started before then (`excluded_chat_external_ids`), so later polls skip
-- them. Both are additive and unused by every other trigger.
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "started_after" TIMESTAMP(3);
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "excluded_chat_external_ids" UUID[] DEFAULT ARRAY[]::UUID[];
