-- The bot install of the Slack app in each Slack workspace (CAN-7603), saved
-- by `/api/slack/callback`: Slack team and app id, the bot user id, the granted
-- scopes and the bot token as an envelope-encrypted secret. Additive: one new
-- table; old code never reads it, so this is safe under a rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `slack_bot_installs` holds envelope-encrypted secrets. It is not a member of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- CreateTable
CREATE TABLE "slack_bot_installs" (
    "id" SERIAL NOT NULL,
    "team_id" VARCHAR(32) NOT NULL,
    "app_id" VARCHAR(32) NOT NULL,
    "bot_user_id" VARCHAR(32) NOT NULL,
    "bot_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "key_version" VARCHAR(16),
    "token_expires_at" TIMESTAMP(3),
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "installed_at" TIMESTAMP(3) NOT NULL,
    "disabled_at" TIMESTAMP(3),
    "disabled_reason" VARCHAR(32),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_bot_installs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "slack_bot_installs_team_id_app_id_key" ON "slack_bot_installs"("team_id", "app_id");
