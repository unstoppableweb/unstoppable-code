CREATE TYPE "UserInviteStatus" AS ENUM ('ACTIVE', 'REDEEMED', 'REVOKED');

ALTER TABLE "users"
  ADD COLUMN "invite_limit" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "invited_by_user_id" INTEGER;

CREATE INDEX "users_invited_by_user_id_idx"
  ON "users"("invited_by_user_id");

ALTER TABLE "users"
  ADD CONSTRAINT "users_invited_by_user_id_fkey"
  FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "user_invites" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code" VARCHAR(64) NOT NULL,
  "status" "UserInviteStatus" NOT NULL DEFAULT 'ACTIVE',
  "created_by_ip" VARCHAR(128),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "redeemed_at" TIMESTAMP(3),
  "redeemed_by_ip" VARCHAR(128),
  "revoked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_by_user_id" INTEGER NOT NULL,
  "organization_id" INTEGER,
  "redeemed_by_user_id" INTEGER,

  CONSTRAINT "user_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_invites_external_id_key"
  ON "user_invites"("external_id");

CREATE UNIQUE INDEX "user_invites_code_key"
  ON "user_invites"("code");

CREATE UNIQUE INDEX "user_invites_redeemed_by_user_id_key"
  ON "user_invites"("redeemed_by_user_id");

CREATE INDEX "user_invites_created_by_user_id_idx"
  ON "user_invites"("created_by_user_id");

ALTER TABLE "user_invites"
  ADD CONSTRAINT "user_invites_created_by_user_id_fkey"
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "user_invites"
  ADD CONSTRAINT "user_invites_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "user_invites"
  ADD CONSTRAINT "user_invites_redeemed_by_user_id_fkey"
  FOREIGN KEY ("redeemed_by_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
