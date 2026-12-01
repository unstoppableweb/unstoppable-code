-- Server-only continuity receipts; intentionally outside Datastream.
CREATE TABLE "cloud_chat_attachment_transfers" (
    "id" SERIAL NOT NULL,
    "chat_id" INTEGER NOT NULL,
    "source_session_id" TEXT NOT NULL,
    "source_attachment_id" UUID NOT NULL,
    "target_session_id" TEXT NOT NULL,
    "source_ref" JSONB NOT NULL,
    "target_ref" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cloud_chat_attachment_transfers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "cloud_chat_attachment_transfers_scope_key"
    ON "cloud_chat_attachment_transfers"("chat_id", "source_session_id", "source_attachment_id", "target_session_id");
ALTER TABLE "cloud_chat_attachment_transfers"
    ADD CONSTRAINT "cloud_chat_attachment_transfers_chat_id_fkey"
    FOREIGN KEY ("chat_id") REFERENCES "cloud_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
