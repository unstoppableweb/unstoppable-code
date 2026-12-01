-- Desktop Connect Slack intents (CAN-7606): a single-use, 5-minute token the
-- desktop-connect route mints after pairing this computer for agents, and the
-- link start route redeems. Stored hashed. Additive: one new table.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_connect_intents` is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "slack_connect_intents" (
    "id" SERIAL NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "user_id" INTEGER NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_connect_intents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "slack_connect_intents_token_hash_key" ON "slack_connect_intents"("token_hash");

-- CreateIndex
CREATE INDEX "slack_connect_intents_user_identity_idx" ON "slack_connect_intents"("user_id", "agent_remote_identity_id");

-- AddForeignKey
ALTER TABLE "slack_connect_intents" ADD CONSTRAINT "slack_connect_intents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_connect_intents" ADD CONSTRAINT "slack_connect_intents_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;
