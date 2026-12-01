ALTER TABLE "user_api_keys"
  ADD COLUMN "session_mint_expires_at" TIMESTAMP(3),
  ADD COLUMN "session_mint_key_hash" VARCHAR(64),
  ADD COLUMN "session_mint_request_hash" VARCHAR(64),
  ADD COLUMN "session_token_envelope" TEXT,
  ADD COLUMN "session_token_key_version" VARCHAR(16);
CREATE UNIQUE INDEX "user_api_keys_core_session_id_session_mint_key_hash_key"
  ON "user_api_keys"("core_session_id", "session_mint_key_hash");
