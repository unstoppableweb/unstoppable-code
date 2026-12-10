-- AlterTable
ALTER TABLE "organization_capability_defaults" ADD COLUMN "suggested_bot_items" JSONB NOT NULL DEFAULT '[]';
