-- CAN-6856: sends a cloud chat's user gave up on
-- (`src/lib/cloud/cloud-chat-command-fence.ts`). Each `core.chat.send.supersede`
-- attempt writes its own fence row before fencing the command in Agentic
-- Core, and a send checks the command's rows before its Core post. Additive:
-- no existing row is fenced. A settled fence lives as long as its chat.
--
-- PUBLICATION REVIEW: `cloud_chat_command_fences` is a new table, not a member
-- of `datastream_publication`, so no manual-migrations change is required.

CREATE TABLE "cloud_chat_command_fences" (
    "id" SERIAL NOT NULL,
    "chat_id" INTEGER NOT NULL,
    "command_id" TEXT NOT NULL,
    "attempt_id" UUID NOT NULL,
    "superseded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chat_command_fences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_chat_command_fences_chat_id_command_id_attempt_id_key"
    ON "cloud_chat_command_fences"("chat_id", "command_id", "attempt_id");

ALTER TABLE "cloud_chat_command_fences"
    ADD CONSTRAINT "cloud_chat_command_fences_chat_id_fkey"
    FOREIGN KEY ("chat_id") REFERENCES "cloud_chats"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
