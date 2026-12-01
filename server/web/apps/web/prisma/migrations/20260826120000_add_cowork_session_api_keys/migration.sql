-- Short-lived, least-privilege API keys issued to agentic-core cowork sessions.
ALTER TYPE "UserApiKeySource" ADD VALUE 'COWORK_SESSION';

ALTER TABLE "user_api_keys"
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "scope" VARCHAR(64),
  ADD COLUMN "core_session_id" VARCHAR(256),
  ADD COLUMN "session_spent_credits" DECIMAL(12,6) NOT NULL DEFAULT 0,
  ADD COLUMN "session_ceiling_credits" DECIMAL(12,6);

CREATE INDEX "user_api_keys_core_session_id_idx"
  ON "user_api_keys"("core_session_id");
