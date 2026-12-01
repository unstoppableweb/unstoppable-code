-- The user whose message started a cloud chat's latest turn (CAN-5656).
ALTER TABLE "cloud_chats" ADD COLUMN "last_turn_sender_user_id" INTEGER,
ADD COLUMN "last_turn_sent_at" TIMESTAMP(3);
ALTER TABLE "cloud_chats" ADD CONSTRAINT "cloud_chats_last_turn_sender_user_id_fkey" FOREIGN KEY ("last_turn_sender_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "cloud_chats_last_turn_sender_user_id_idx" ON "cloud_chats"("last_turn_sender_user_id");
