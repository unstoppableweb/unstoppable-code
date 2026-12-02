-- Account → Notifications → "Artifacts shared with me" emails. On by default,
-- including the users that existed before the column.
ALTER TABLE "users" ADD COLUMN "artifact_share_emails_enabled" BOOLEAN NOT NULL DEFAULT true;
