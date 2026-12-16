-- AlterTable
ALTER TABLE "channel_webhook_tokens" ADD COLUMN     "bot_id" VARCHAR(128),
ADD COLUMN     "secret_enc" TEXT,
ADD COLUMN     "secret_key_version" VARCHAR(16);

-- CreateIndex
CREATE INDEX "channel_webhook_tokens_bot_active_idx" ON "channel_webhook_tokens"("user_id", "bot_id", "revoked_at");
