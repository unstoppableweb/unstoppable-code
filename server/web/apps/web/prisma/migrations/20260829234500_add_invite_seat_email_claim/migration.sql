CREATE TYPE "UserInviteSeatEmailDeliveryStatus" AS ENUM ('PENDING', 'PUBLISHING', 'QUEUED');

ALTER TABLE "user_invites"
  ADD COLUMN "seat_email_delivery_status" "UserInviteSeatEmailDeliveryStatus",
  ADD COLUMN "seat_email_claimed_at" TIMESTAMP(3);
