-- REG-2963: additive archive/delete retention and durable Core cleanup tracking.
-- Existing archives receive expires_at NULL and are kept indefinitely.
-- Datastream: cloud_workspaces, cloud_chats, and cloud_chat_core_sessions are
-- not members of datastream_publication. These operational fields are not
-- replicated; no manual publication migration or infrastructure change is needed.
ALTER TABLE "cloud_workspaces"
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "purged_at" TIMESTAMP(3),
  ADD COLUMN "core_purged_at" TIMESTAMP(3),
  ADD COLUMN "core_delete_requested_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_next_attempt_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_lease_expires_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "deletion_retention_days" INTEGER NOT NULL DEFAULT 7;
CREATE INDEX "cloud_workspaces_trash_expiry_idx" ON "cloud_workspaces"("expires_at") WHERE "purged_at" IS NULL AND "expires_at" IS NOT NULL;
CREATE INDEX "cloud_workspaces_core_purge_idx" ON "cloud_workspaces"("purged_at") WHERE "purged_at" IS NOT NULL AND "core_purged_at" IS NULL;
CREATE INDEX "cloud_workspaces_core_purge_due_idx" ON "cloud_workspaces"("core_purge_next_attempt_at", "core_purge_lease_expires_at") WHERE "purged_at" IS NOT NULL AND "core_purged_at" IS NULL;
ALTER TABLE "cloud_workspaces"
  ADD CONSTRAINT "cloud_workspaces_expiry_requires_archive" CHECK (expires_at IS NULL OR archived_at IS NOT NULL),
  ADD CONSTRAINT "cloud_workspaces_purge_requires_archive" CHECK (purged_at IS NULL OR archived_at IS NOT NULL),
  ADD CONSTRAINT "cloud_workspaces_core_purge_requires_purge" CHECK (core_purged_at IS NULL OR purged_at IS NOT NULL);
ALTER TABLE "cloud_chats"
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "purged_at" TIMESTAMP(3),
  ADD COLUMN "core_purged_at" TIMESTAMP(3),
  ADD COLUMN "core_delete_requested_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_next_attempt_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_lease_expires_at" TIMESTAMP(3),
  ADD COLUMN "core_purge_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "retention_group_id" UUID;
CREATE INDEX "cloud_chats_trash_expiry_idx" ON "cloud_chats"("expires_at") WHERE "purged_at" IS NULL AND "expires_at" IS NOT NULL;
CREATE INDEX "cloud_chats_core_purge_idx" ON "cloud_chats"("purged_at") WHERE "purged_at" IS NOT NULL AND "core_purged_at" IS NULL;
CREATE INDEX "cloud_chats_core_purge_due_idx" ON "cloud_chats"("core_purge_next_attempt_at", "core_purge_lease_expires_at") WHERE "purged_at" IS NOT NULL AND "core_purged_at" IS NULL;
ALTER TABLE "cloud_chats"
  ADD CONSTRAINT "cloud_chats_expiry_requires_archive" CHECK (expires_at IS NULL OR archived_at IS NOT NULL),
  ADD CONSTRAINT "cloud_chats_purge_requires_archive" CHECK (purged_at IS NULL OR archived_at IS NOT NULL),
  ADD CONSTRAINT "cloud_chats_core_purge_requires_purge" CHECK (core_purged_at IS NULL OR purged_at IS NOT NULL);
ALTER TABLE "cloud_workspaces" ADD CONSTRAINT "cloud_workspaces_retention_bounds" CHECK (deletion_retention_days BETWEEN 1 AND 36500);
CREATE TABLE "cloud_chat_core_sessions" (
 "id" SERIAL PRIMARY KEY,
 "chat_id" INTEGER NOT NULL REFERENCES "cloud_chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
 "core_agent_session_id" TEXT NOT NULL,
 "superseded_at" TIMESTAMP(3) NOT NULL,
 "billed_through_core_message_id" TEXT,
 "usage_settled_at" TIMESTAMP(3),
 "core_delete_requested_at" TIMESTAMP(3),
 "core_purged_at" TIMESTAMP(3),
 "core_purge_next_attempt_at" TIMESTAMP(3),
 "core_purge_lease_expires_at" TIMESTAMP(3),
 "core_purge_attempts" INTEGER NOT NULL DEFAULT 0,
 "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "cloud_chat_core_sessions_chat_id_core_agent_session_id_key" ON "cloud_chat_core_sessions"("chat_id", "core_agent_session_id");
CREATE INDEX "cloud_chat_core_sessions_purge_due_idx" ON "cloud_chat_core_sessions"("core_purge_next_attempt_at", "id") WHERE "core_purged_at" IS NULL;
-- Only the immediate predecessor is recoverable for historical continuation chains.
INSERT INTO "cloud_chat_core_sessions" (chat_id, core_agent_session_id, superseded_at, billed_through_core_message_id)
 SELECT id, continued_from_core_session_id, updated_at, NULL FROM "cloud_chats" WHERE continued_from_core_session_id IS NOT NULL;
