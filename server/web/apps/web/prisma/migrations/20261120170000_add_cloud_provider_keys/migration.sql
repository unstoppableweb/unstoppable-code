-- A person's own Anthropic and OpenAI API keys for cloud chats, plus the
-- fixed-window counter that rate-limits saves. Additive: one enum and two new
-- tables; old code never reads them, so this is safe under a rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `cloud_provider_keys` holds envelope-encrypted secrets and
-- `cloud_provider_key_save_rate_limits` is an operational counter. Neither is a
-- member of `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- CreateEnum
CREATE TYPE "CloudModelProvider" AS ENUM ('ANTHROPIC', 'OPENAI');

-- CreateTable
CREATE TABLE "cloud_provider_keys" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "provider" "CloudModelProvider" NOT NULL,
    "api_key_enc" TEXT,
    "key_version" VARCHAR(16),
    "key_hint" VARCHAR(8),
    "model_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "models_listed" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "validated_at" TIMESTAMP(3),
    "last_rejected_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_provider_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_provider_key_save_rate_limits" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "window_started_at" TIMESTAMP(3) NOT NULL,
    "request_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_provider_key_save_rate_limits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_provider_keys_user_id_provider_key" ON "cloud_provider_keys"("user_id", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_provider_key_save_rate_limits_user_id_key" ON "cloud_provider_key_save_rate_limits"("user_id");

-- AddForeignKey
ALTER TABLE "cloud_provider_keys" ADD CONSTRAINT "cloud_provider_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_provider_key_save_rate_limits" ADD CONSTRAINT "cloud_provider_key_save_rate_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
