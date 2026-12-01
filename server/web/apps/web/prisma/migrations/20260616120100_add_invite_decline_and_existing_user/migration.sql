-- AlterTable
ALTER TABLE "user_invites"
  ADD COLUMN "declined_at" TIMESTAMP(3),
  ADD COLUMN "for_existing_user" BOOLEAN NOT NULL DEFAULT false;
