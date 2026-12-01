-- CAN-5989: a web core connection, and its lease-acquire keys, may belong to
-- the desktop key it was opened with instead of a browser session. Exactly
-- one owner each; revoking either cascades them away.

ALTER TABLE "web_core_connections"
  ALTER COLUMN "session_id" DROP NOT NULL,
  ADD COLUMN "user_api_key_id" INTEGER,
  ADD COLUMN "token_hash" VARCHAR(64);

ALTER TABLE "web_core_connections"
  ADD CONSTRAINT "web_core_connections_user_api_key_id_fkey"
  FOREIGN KEY ("user_api_key_id") REFERENCES "user_api_keys"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_connections"
  ADD CONSTRAINT "web_core_connections_one_owner"
  CHECK (("session_id" IS NULL) <> ("user_api_key_id" IS NULL));

CREATE UNIQUE INDEX "web_core_connections_token_hash_key"
  ON "web_core_connections"("token_hash");

CREATE INDEX "web_core_connections_user_api_key_id_idx"
  ON "web_core_connections"("user_api_key_id");

ALTER TABLE "web_core_lease_acquires"
  ALTER COLUMN "session_id" DROP NOT NULL,
  ADD COLUMN "user_api_key_id" INTEGER;

ALTER TABLE "web_core_lease_acquires"
  ADD CONSTRAINT "web_core_lease_acquires_user_api_key_id_fkey"
  FOREIGN KEY ("user_api_key_id") REFERENCES "user_api_keys"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_lease_acquires"
  ADD CONSTRAINT "web_core_lease_acquires_one_owner"
  CHECK (("session_id" IS NULL) <> ("user_api_key_id" IS NULL));

CREATE UNIQUE INDEX "web_core_lease_acquires_key_scope_key"
  ON "web_core_lease_acquires"("user_api_key_id", "brand_id", "client_instance_id", "idempotency_key");
