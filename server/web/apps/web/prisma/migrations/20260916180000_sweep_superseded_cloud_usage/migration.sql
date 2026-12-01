-- cloud_chat_core_sessions is absent from the baseline and all dated
-- Datastream publication declarations. This operational sweep timestamp stays
-- unpublished; no manual publication or infrastructure change is needed.
ALTER TABLE "cloud_chat_core_sessions"
  ADD COLUMN "last_usage_swept_at" TIMESTAMP(3);

CREATE INDEX "cloud_chat_core_sessions_usage_sweep_idx"
  ON "cloud_chat_core_sessions"("usage_settled_at", "last_usage_swept_at");
