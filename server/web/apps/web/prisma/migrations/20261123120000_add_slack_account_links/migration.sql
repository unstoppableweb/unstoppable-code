-- Sign in with Slack account links (CAN-7606): the link from a Slack user to
-- an account and one agents-paired computer, the one-use link attempts, and
-- the FIRST_PARTY OAuth client kind for the token-less "Slack" connection.
-- Additive: two new tables and one enum value. The enum value is only added
-- here, never used: Postgres refuses to use a new enum value in the
-- transaction that adds it. The `canopy:slack` client row is upserted at
-- runtime by `lib/slack/link/first-party-client.ts`.
--
-- Rollback: code from before this change can't decode FIRST_PARTY, so revoke
-- and delete the Slack connection and client rows before rolling back.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- neither new table is a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.

-- AlterEnum
ALTER TYPE "OAuthClientKind" ADD VALUE 'FIRST_PARTY';

-- CreateTable
CREATE TABLE "slack_account_links" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "slack_install_team_id" VARCHAR(32) NOT NULL,
    "slack_user_team_id" VARCHAR(32) NOT NULL,
    "slack_user_id" VARCHAR(32) NOT NULL,
    "slack_enterprise_id" VARCHAR(32),
    "slack_app_id" VARCHAR(32) NOT NULL,
    "slack_team_name" VARCHAR(120) NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "linked_at" TIMESTAMPTZ(3) NOT NULL,
    "unlinked_at" TIMESTAMPTZ(3),
    "unlink_reason" VARCHAR(32),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_account_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "slack_link_attempts" (
    "id" SERIAL NOT NULL,
    "state_hash" VARCHAR(64) NOT NULL,
    "nonce_hash" VARCHAR(64) NOT NULL,
    "user_id" INTEGER NOT NULL,
    "session_id" VARCHAR(128) NOT NULL,
    "brand" VARCHAR(20) NOT NULL,
    "frontend_origin" VARCHAR(2048) NOT NULL,
    "redirect_uri" VARCHAR(2048) NOT NULL,
    "agent_remote_identity_id" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "slack_link_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "slack_account_links_external_id_key" ON "slack_account_links"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "slack_account_links_agent_connection_id_key" ON "slack_account_links"("agent_connection_id");

-- CreateIndex
CREATE INDEX "slack_account_links_user_active_idx" ON "slack_account_links"("user_id", "unlinked_at");

-- CreateIndex
CREATE INDEX "slack_account_links_slack_user_idx" ON "slack_account_links"("slack_app_id", "slack_user_team_id", "slack_user_id");

-- One active link per Slack user of the app (Prisma can't express a partial
-- unique index; documented on the model).
CREATE UNIQUE INDEX "slack_account_links_active_slack_user_uq" ON "slack_account_links"("slack_app_id", "slack_user_team_id", "slack_user_id") WHERE "unlinked_at" IS NULL;

-- One active link per account and install workspace.
CREATE UNIQUE INDEX "slack_account_links_active_user_team_uq" ON "slack_account_links"("user_id", "slack_install_team_id") WHERE "unlinked_at" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "slack_link_attempts_state_hash_key" ON "slack_link_attempts"("state_hash");

-- CreateIndex
CREATE INDEX "slack_link_attempts_user_session_idx" ON "slack_link_attempts"("user_id", "session_id");

-- AddForeignKey
ALTER TABLE "slack_account_links" ADD CONSTRAINT "slack_account_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_account_links" ADD CONSTRAINT "slack_account_links_agent_remote_identity_id_fkey" FOREIGN KEY ("agent_remote_identity_id") REFERENCES "agent_remote_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_account_links" ADD CONSTRAINT "slack_account_links_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_link_attempts" ADD CONSTRAINT "slack_link_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
