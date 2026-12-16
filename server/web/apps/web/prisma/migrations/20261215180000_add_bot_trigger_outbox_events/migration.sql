-- Bot trigger events waiting for one account's computer (CAN-10229),
-- recorded by `/api/v1/linear/webhook` for the linked Linear member who
-- acted. The event's title, URL and text are one envelope-encrypted secret.
-- Additive: one new table; old code never reads it, so this is safe under a
-- rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `bot_trigger_outbox_events` holds envelope-encrypted event content. It is
-- not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "bot_trigger_outbox_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "realm" VARCHAR(128) NOT NULL,
    "external_user_id" VARCHAR(128) NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "dedupe_key" VARCHAR(512) NOT NULL,
    "item_key" VARCHAR(512) NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "envelope_enc" TEXT,
    "key_version" VARCHAR(16),
    "state" VARCHAR(16) NOT NULL DEFAULT 'queued',
    "lease_until" TIMESTAMPTZ(3),
    "send_count" INTEGER NOT NULL DEFAULT 0,
    "drop_reason" VARCHAR(32),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_trigger_outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bot_trigger_outbox_events_external_id_key" ON "bot_trigger_outbox_events"("external_id");

-- CreateIndex
CREATE INDEX "bot_trigger_outbox_events_user_state_idx" ON "bot_trigger_outbox_events"("user_id", "state", "created_at");

-- CreateIndex
CREATE INDEX "bot_trigger_outbox_events_realm_state_idx" ON "bot_trigger_outbox_events"("source", "realm", "state");

-- CreateIndex
CREATE UNIQUE INDEX "bot_trigger_outbox_events_user_id_dedupe_key_key" ON "bot_trigger_outbox_events"("user_id", "dedupe_key");

-- AddForeignKey
ALTER TABLE "bot_trigger_outbox_events" ADD CONSTRAINT "bot_trigger_outbox_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

