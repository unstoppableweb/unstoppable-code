-- AlterTable
ALTER TABLE "organization_configs"
    ADD COLUMN "enforce_sync_transcripts" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "enforce_sync_plans" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "enforce_sync_metadata" BOOLEAN NOT NULL DEFAULT false;
