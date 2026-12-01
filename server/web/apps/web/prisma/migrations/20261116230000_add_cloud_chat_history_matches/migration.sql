-- CreateTable
CREATE TABLE "cloud_chat_history_matches" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "calling_chat_external_id" UUID NOT NULL,
    "source_chat_external_id" UUID NOT NULL,
    "binding_hash" VARCHAR(64) NOT NULL,
    "sealed_locator" VARCHAR(65536) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chat_history_matches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_chat_history_matches_external_id_key" ON "cloud_chat_history_matches"("external_id");

-- CreateIndex
CREATE INDEX "cloud_chat_history_matches_user_id_expires_at_id_idx" ON "cloud_chat_history_matches"("user_id", "expires_at", "id");

-- CreateIndex
CREATE INDEX "cloud_chat_history_matches_calling_chat_external_id_idx" ON "cloud_chat_history_matches"("calling_chat_external_id");

-- CreateIndex
CREATE INDEX "cloud_chat_history_matches_source_chat_external_id_idx" ON "cloud_chat_history_matches"("source_chat_external_id");

-- CreateIndex
CREATE INDEX "cloud_chat_history_matches_expires_at_idx" ON "cloud_chat_history_matches"("expires_at");

-- AddForeignKey
ALTER TABLE "cloud_chat_history_matches" ADD CONSTRAINT "cloud_chat_history_matches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_chat_history_matches" ADD CONSTRAINT "cloud_chat_history_matches_calling_chat_external_id_fkey" FOREIGN KEY ("calling_chat_external_id") REFERENCES "cloud_chats"("external_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_chat_history_matches" ADD CONSTRAINT "cloud_chat_history_matches_source_chat_external_id_fkey" FOREIGN KEY ("source_chat_external_id") REFERENCES "cloud_chats"("external_id") ON DELETE CASCADE ON UPDATE CASCADE;
