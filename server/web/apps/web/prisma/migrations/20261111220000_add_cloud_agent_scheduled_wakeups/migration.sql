-- Cloud scheduled wakeups (CAN-6311). A scheduled_wakeup watcher stores its
-- delay, which with its follow-up instruction dedupes a pending wakeup, and
-- when it is due. Both are additive and unused by every other trigger.
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "wakeup_delay_seconds" INTEGER;
ALTER TABLE "cloud_agent_watchers" ADD COLUMN "wakeup_due_at" TIMESTAMP(3);
