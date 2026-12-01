CREATE TABLE "mobile_oauth_codes" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "start_code_hash" VARCHAR(64) NOT NULL,
  "exchange_code_hash" VARCHAR(64),
  "redirect_uri" VARCHAR(512) NOT NULL,
  "session_token_ciphertext" TEXT,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "completed_at" TIMESTAMP(3),
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER,

  CONSTRAINT "mobile_oauth_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mobile_oauth_codes_external_id_key"
  ON "mobile_oauth_codes"("external_id");

CREATE UNIQUE INDEX "mobile_oauth_codes_start_code_hash_key"
  ON "mobile_oauth_codes"("start_code_hash");

CREATE UNIQUE INDEX "mobile_oauth_codes_exchange_code_hash_key"
  ON "mobile_oauth_codes"("exchange_code_hash");

CREATE INDEX "mobile_oauth_codes_user_id_expires_at_idx"
  ON "mobile_oauth_codes"("user_id", "expires_at");

CREATE INDEX "mobile_oauth_codes_expires_at_idx"
  ON "mobile_oauth_codes"("expires_at");

ALTER TABLE "mobile_oauth_codes"
  ADD CONSTRAINT "mobile_oauth_codes_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
