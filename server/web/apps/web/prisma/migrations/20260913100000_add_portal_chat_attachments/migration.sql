-- CreateEnum
CREATE TYPE "PortalChatAttachmentStatus" AS ENUM ('UPLOADED', 'CONSUMED');

-- AlterTable
ALTER TABLE "portal_chat_messages" ADD COLUMN "attachments" JSONB;

-- CreateTable
CREATE TABLE "portal_chat_attachments" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "session_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "filename" VARCHAR(512) NOT NULL,
    "media_type" VARCHAR(128) NOT NULL,
    "size" INTEGER NOT NULL,
    "content_sha256" VARCHAR(64) NOT NULL,
    "object_path" VARCHAR(512) NOT NULL,
    "status" "PortalChatAttachmentStatus" NOT NULL DEFAULT 'UPLOADED',
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "portal_chat_attachments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "portal_chat_attachments_external_id_key" ON "portal_chat_attachments"("external_id");
CREATE INDEX "portal_chat_attachments_session_id_status_idx" ON "portal_chat_attachments"("session_id", "status");
CREATE INDEX "portal_chat_attachments_created_at_idx" ON "portal_chat_attachments"("created_at");

ALTER TABLE "portal_chat_attachments" ADD CONSTRAINT "portal_chat_attachments_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "portal_chat_attachments" ADD CONSTRAINT "portal_chat_attachments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
