ALTER TABLE "portal_chat_attachments"
ADD COLUMN "cleanup_retry_at" TIMESTAMP(3);

CREATE INDEX "portal_chat_attachments_cleanup_retry_at_created_at_idx"
ON "portal_chat_attachments"("cleanup_retry_at", "created_at");
