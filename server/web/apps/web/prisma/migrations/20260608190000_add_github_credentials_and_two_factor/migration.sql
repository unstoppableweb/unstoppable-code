ALTER TABLE "users"
  ADD COLUMN "two_factor_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "user_two_factors" (
  "id" SERIAL NOT NULL,
  "secret" TEXT NOT NULL,
  "backup_codes" TEXT NOT NULL,
  "verified" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,

  CONSTRAINT "user_two_factors_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_two_factors_user_id_key"
  ON "user_two_factors"("user_id");

CREATE INDEX "user_two_factors_secret_idx"
  ON "user_two_factors"("secret");

ALTER TABLE "user_two_factors"
  ADD CONSTRAINT "user_two_factors_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
