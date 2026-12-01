-- Operational, validated signup attribution and bounded email retries.
ALTER TABLE "credential_signup_completions" ADD COLUMN "context_json" TEXT;
ALTER TABLE "auth_email_deliveries" ADD COLUMN "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
