-- CAN-10018: in-app desktop sign-in transactions. Additive: a new table only;
-- the existing desktop authorization codes and token exchange are unchanged.
CREATE TABLE "desktop_auth_flows" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "start_code_hash" VARCHAR(64) NOT NULL,
    "challenge_code_hash" VARCHAR(64),
    "provider" VARCHAR(64) NOT NULL,
    "state" TEXT NOT NULL,
    "code_challenge" VARCHAR(128) NOT NULL,
    "redirect_uri" VARCHAR(512) NOT NULL,
    "client_name" VARCHAR(256) NOT NULL,
    "client_device_id" VARCHAR(256),
    "client_version" VARCHAR(128),
    "client_hostname" VARCHAR(256),
    "created_ip" VARCHAR(128),
    "user_agent" VARCHAR(512),
    "browser_nonce_hash" VARCHAR(64),
    "provider_state_hash" VARCHAR(64),
    "session_id" VARCHAR(64),
    "session_token_ciphertext" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" INTEGER,
    "guest_user_id" INTEGER,

    CONSTRAINT "desktop_auth_flows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "desktop_auth_flows_external_id_key" ON "desktop_auth_flows"("external_id");
CREATE UNIQUE INDEX "desktop_auth_flows_start_code_hash_key" ON "desktop_auth_flows"("start_code_hash");
CREATE UNIQUE INDEX "desktop_auth_flows_challenge_code_hash_key" ON "desktop_auth_flows"("challenge_code_hash");
CREATE UNIQUE INDEX "desktop_auth_flows_provider_state_hash_key" ON "desktop_auth_flows"("provider_state_hash");
CREATE INDEX "desktop_auth_flows_expires_at_idx" ON "desktop_auth_flows"("expires_at");
CREATE INDEX "desktop_auth_flows_user_id_expires_at_idx" ON "desktop_auth_flows"("user_id", "expires_at");

ALTER TABLE "desktop_auth_flows"
    ADD CONSTRAINT "desktop_auth_flows_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "desktop_auth_flows"
    ADD CONSTRAINT "desktop_auth_flows_guest_user_id_fkey"
    FOREIGN KEY ("guest_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
