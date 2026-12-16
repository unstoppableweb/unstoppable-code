-- CreateIndex
CREATE INDEX "bot_trigger_outbox_events_state_user_idx" ON "bot_trigger_outbox_events"("state", "user_id");

-- CreateIndex
CREATE INDEX "bot_trigger_outbox_events_state_created_idx" ON "bot_trigger_outbox_events"("state", "created_at");
