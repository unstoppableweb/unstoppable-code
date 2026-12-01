-- One-time, short-TTL auth-link codes ("magic link"): an already-authenticated
-- client (desktop `csk_` API key or a mobile/web Better Auth session bearer)
-- mints a single-use code that a browser redeems for an already-signed-in web
-- session and is then redirected to `redirect_path`. Only the SHA-256 hash of
-- the code is stored; redemption is single-use via a conditional UPDATE and
-- expired/invalid codes fail closed to `/login`. Client-neutral: desktop and
-- mobile share this table and the consume endpoint.
--
-- Datastream: these rows are ephemeral and secret-bearing (they gate a browser
-- session mint), so they are intentionally NOT added to `datastream_publication`
-- (see docs/web-datastream-publication-changes.md). No publication change here.

-- CreateTable
CREATE TABLE "auth_link_codes" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code_hash" VARCHAR(64) NOT NULL,
  "redirect_path" VARCHAR(2048) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,

  CONSTRAINT "auth_link_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "auth_link_codes_external_id_key"
  ON "auth_link_codes"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "auth_link_codes_code_hash_key"
  ON "auth_link_codes"("code_hash");

-- CreateIndex
CREATE INDEX "auth_link_codes_expires_at_idx"
  ON "auth_link_codes"("expires_at");

-- AddForeignKey
ALTER TABLE "auth_link_codes"
  ADD CONSTRAINT "auth_link_codes_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
