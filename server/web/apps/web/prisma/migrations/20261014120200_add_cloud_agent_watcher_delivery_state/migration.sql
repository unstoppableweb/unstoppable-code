-- REG-3060: cloud chat-completion watchers deliver a fixed payload once per
-- arm.
--
-- `fired_event` stores the fired event (target observation, outcome, and
-- `receivedAt`) when a watcher starts firing; every delivery attempt posts
-- exactly that payload, so a retry under the same client request id matches
-- the original request. Arming a key again returns the watcher it armed,
-- also after it fired; only a deleted one is armed again. `arm_generation`
-- counts how often the key's watcher was armed again; the delivery request
-- id names it, so a re-armed watcher posts a new turn instead of replaying
-- the earlier one. `deduped_key_ids` records the arm keys deduped onto a
-- watcher instead of arming their own, so arming such a key again returns
-- that watcher too; the owner's index narrows that lookup.
-- `baseline_session_status` records a v1 target's session status at setup,
-- so a target whose session had already ended fires only for a later turn,
-- not for the end it was armed on. `baseline_queue_order` and
-- `baseline_unfinished_turn_ids` record a v2 target's highest queue position
-- and its queued or running turns at setup, so a turn running then still
-- fires the watcher when a newer one ended first. `bound_client_request_id`
-- names the one turn a watcher bound to its write waits for, and
-- `bound_message_sequence`, `bound_scan_position`, and `bound_history_cursor`
-- keep how far that watcher's search for its turn has got, so it resumes
-- across polls instead of rereading a bounded window; on v1,
-- `bound_scan_position` then keeps how far it has read the turn's messages,
-- and `bound_reply_sequence` the last assistant reply that read has seen.
-- Arming again clears all of them. `target_worktree_external_id` is the
-- task (worktree) the target chat belonged to when the watcher was armed;
-- every event names it, so an archived or moved chat still reports the task
-- it was armed on. Existing rows
-- keep generation 0, no stored event, no setup state, and no stored task,
-- which the poller looks up from the chat, archived or not; the migration
-- does not backfill. Like the rest of the table, the columns stay out of the
-- Datastream publication.

-- AlterTable
ALTER TABLE "cloud_agent_watchers" ADD COLUMN     "arm_generation" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "baseline_queue_order" BIGINT,
ADD COLUMN     "baseline_session_status" VARCHAR(64),
ADD COLUMN     "baseline_unfinished_turn_ids" VARCHAR(256)[] DEFAULT ARRAY[]::VARCHAR(256)[],
ADD COLUMN     "bound_client_request_id" VARCHAR(64),
ADD COLUMN     "bound_history_cursor" VARCHAR(2048),
ADD COLUMN     "bound_message_sequence" BIGINT,
ADD COLUMN     "bound_reply_sequence" BIGINT,
ADD COLUMN     "bound_scan_position" BIGINT,
ADD COLUMN     "deduped_key_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "fired_event" JSONB,
ADD COLUMN     "target_worktree_external_id" UUID;

