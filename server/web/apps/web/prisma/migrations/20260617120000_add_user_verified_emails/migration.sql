CREATE TABLE "user_verified_emails" (
  "id" SERIAL NOT NULL,
  "email" VARCHAR(256) NOT NULL,
  "provider" VARCHAR(64) NOT NULL,
  "verified_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,

  CONSTRAINT "user_verified_emails_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_verified_emails_user_id_email_key"
  ON "user_verified_emails"("user_id", "email");

CREATE INDEX "user_verified_emails_email_idx"
  ON "user_verified_emails"("email");

CREATE INDEX "user_verified_emails_user_id_idx"
  ON "user_verified_emails"("user_id");

ALTER TABLE "user_verified_emails"
  ADD CONSTRAINT "user_verified_emails_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
