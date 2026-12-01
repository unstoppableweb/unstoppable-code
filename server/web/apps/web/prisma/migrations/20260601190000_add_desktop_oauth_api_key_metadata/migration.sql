CREATE TYPE "UserApiKeySource" AS ENUM ('MANUAL', 'OAUTH_DESKTOP');

ALTER TABLE "user_api_keys"
  ADD COLUMN "source" "UserApiKeySource" NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN "created_ip" VARCHAR(128);

CREATE INDEX "user_api_keys_user_id_source_idx"
  ON "user_api_keys"("user_id", "source");

CREATE TABLE "desktop_oauth_codes" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code_hash" VARCHAR(64) NOT NULL,
  "code_challenge" VARCHAR(128) NOT NULL,
  "code_challenge_method" VARCHAR(16) NOT NULL DEFAULT 'S256',
  "redirect_uri" VARCHAR(512) NOT NULL,
  "client_name" VARCHAR(256) NOT NULL,
  "client_device_id" VARCHAR(256),
  "client_version" VARCHAR(128),
  "client_hostname" VARCHAR(256),
  "created_ip" VARCHAR(128),
  "user_agent" VARCHAR(512),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,
  "api_key_id" INTEGER,

  CONSTRAINT "desktop_oauth_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "desktop_oauth_codes_external_id_key"
  ON "desktop_oauth_codes"("external_id");

CREATE UNIQUE INDEX "desktop_oauth_codes_code_hash_key"
  ON "desktop_oauth_codes"("code_hash");

CREATE INDEX "desktop_oauth_codes_user_id_expires_at_idx"
  ON "desktop_oauth_codes"("user_id", "expires_at");

CREATE INDEX "desktop_oauth_codes_expires_at_idx"
  ON "desktop_oauth_codes"("expires_at");

ALTER TABLE "desktop_oauth_codes"
  ADD CONSTRAINT "desktop_oauth_codes_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "desktop_oauth_codes"
  ADD CONSTRAINT "desktop_oauth_codes_api_key_id_fkey"
  FOREIGN KEY ("api_key_id") REFERENCES "user_api_keys"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
