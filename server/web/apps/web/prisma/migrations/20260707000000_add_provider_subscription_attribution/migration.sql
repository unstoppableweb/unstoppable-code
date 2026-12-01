-- AlterTable: denormalized subscription-attribution columns on transcript turns.
ALTER TABLE "transcript_turns"
  ADD COLUMN "ai_credits_routed" BOOLEAN,
  ADD COLUMN "provider_account_key" VARCHAR(128),
  ADD COLUMN "provider_account_email" VARCHAR(256),
  ADD COLUMN "provider_plan_type" VARCHAR(64);

-- CreateIndex
CREATE INDEX "tt_owner_org_account_idx" ON "transcript_turns"("owner_type", "owner_organization_id", "provider_account_key", "started_at");

-- CreateTable
CREATE TABLE "provider_subscription_accounts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "provider" "TelemetryAgentProvider" NOT NULL,
    "account_key" VARCHAR(128) NOT NULL,
    "account_email" VARCHAR(256) NOT NULL,
    "plan_type" VARCHAR(64),
    "first_seen_at" TIMESTAMP(3) NOT NULL,
    "last_seen_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_subscription_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "provider_subscription_accounts_external_id_key" ON "provider_subscription_accounts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "provider_subscription_accounts_organization_id_account_key_key" ON "provider_subscription_accounts"("organization_id", "account_key");

-- CreateIndex
CREATE INDEX "provider_subscription_accounts_organization_id_provider_idx" ON "provider_subscription_accounts"("organization_id", "provider");

-- AddForeignKey
ALTER TABLE "provider_subscription_accounts" ADD CONSTRAINT "provider_subscription_accounts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
