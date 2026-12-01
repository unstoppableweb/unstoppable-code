-- Authentication secrets and operational counters are excluded from Datastream.
CREATE TABLE "auth_security_windows" (
  "key" VARCHAR(64) PRIMARY KEY,
  "events" TIMESTAMP(3)[] NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "auth_security_windows_expires_at_idx" ON "auth_security_windows" ("expires_at");
CREATE TABLE "auth_email_deliveries" (
  "id" UUID PRIMARY KEY,
  "ciphertext" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "sent_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "auth_email_deliveries_sent_at_expires_at_idx" ON "auth_email_deliveries" ("sent_at", "expires_at");
CREATE TABLE "credential_signup_completions" (
  "user_id" INTEGER PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "completed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "credential_guest_merges" (
  "id" UUID PRIMARY KEY,
  "guest_id" INTEGER NOT NULL,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "challenge" TEXT NOT NULL UNIQUE,
  "authorized_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "completed_at" TIMESTAMP(3)
);
CREATE INDEX "credential_guest_merges_user_id_expires_at_idx" ON "credential_guest_merges" ("user_id", "expires_at");
