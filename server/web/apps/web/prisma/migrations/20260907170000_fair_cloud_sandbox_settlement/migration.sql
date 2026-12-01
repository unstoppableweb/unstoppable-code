-- cloud_accounts is not in the Datastream publication; no publication change
-- is required. Nullable scheduling state lets existing accounts enter first.
ALTER TABLE "cloud_accounts" ADD COLUMN "last_sandbox_usage_swept_at" TIMESTAMP(3);
CREATE INDEX "cloud_accounts_last_sandbox_usage_swept_at_id_idx"
  ON "cloud_accounts"("last_sandbox_usage_swept_at", "id");

-- cloud_chats is also unpublished. Bound lookup runs on every billing-token mint.
CREATE INDEX "cloud_chats_core_agent_session_id_idx"
  ON "cloud_chats"("core_agent_session_id");
