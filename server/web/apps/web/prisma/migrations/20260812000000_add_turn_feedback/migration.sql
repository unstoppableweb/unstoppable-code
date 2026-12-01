-- CreateEnum
CREATE TYPE "TurnFeedbackRating" AS ENUM ('UP', 'DOWN');

-- CreateEnum
CREATE TYPE "TurnFeedbackReasonCode" AS ENUM ('INCORRECT_OR_DIDNT_WORK', 'IGNORED_INSTRUCTIONS', 'CHANGED_MORE_THAN_ASKED', 'BROKE_SOMETHING', 'GOT_STUCK', 'MISSED_CONTEXT', 'UNSAFE_ACTION', 'OTHER');

-- AlterTable
ALTER TABLE "transcript_turns" ADD COLUMN "client_user_message_id" VARCHAR(128);

-- CreateIndex
CREATE INDEX "tt_created_by_user_message_idx" ON "transcript_turns"("created_by_user_id", "client_user_message_id");

-- CreateTable
CREATE TABLE "turn_feedback" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "client_user_message_id" VARCHAR(128) NOT NULL,
    "client_chat_id" VARCHAR(128),
    "rating" "TurnFeedbackRating" NOT NULL,
    "encrypted_comment" TEXT,
    "key_version" VARCHAR(32),
    "comment_expires_at" TIMESTAMP(3),
    "provider" "TelemetryAgentProvider",
    "model" VARCHAR(256),
    "event_type" "TelemetryEventType",
    "chat_mode" "TelemetryChatMode",
    "app_version" VARCHAR(64),
    "user_id" INTEGER NOT NULL,
    "organization_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "turn_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "turn_feedback_reasons" (
    "turn_feedback_id" INTEGER NOT NULL,
    "reason" "TurnFeedbackReasonCode" NOT NULL,

    CONSTRAINT "turn_feedback_reasons_pkey" PRIMARY KEY ("turn_feedback_id","reason")
);

-- CreateIndex
CREATE UNIQUE INDEX "turn_feedback_external_id_key" ON "turn_feedback"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "turn_feedback_user_message_key" ON "turn_feedback"("user_id", "client_user_message_id");

-- CreateIndex
CREATE INDEX "turn_feedback_user_created" ON "turn_feedback"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "turn_feedback_org_created" ON "turn_feedback"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "turn_feedback_reasons_reason_idx" ON "turn_feedback_reasons"("reason");

-- AddForeignKey
ALTER TABLE "turn_feedback" ADD CONSTRAINT "turn_feedback_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "turn_feedback" ADD CONSTRAINT "turn_feedback_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "turn_feedback_reasons" ADD CONSTRAINT "turn_feedback_reasons_turn_feedback_id_fkey" FOREIGN KEY ("turn_feedback_id") REFERENCES "turn_feedback"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-appended below this line. Prisma cannot express any of it.
-- ---------------------------------------------------------------------------

-- A comment is only ever collected on a thumbs-DOWN (the dialog opens only for
-- DOWN). Enforced in the DB so a future writer cannot quietly start storing
-- free text against a one-click thumbs-up.
ALTER TABLE "turn_feedback"
    ADD CONSTRAINT "turn_feedback_comment_requires_down"
    CHECK ("rating" = 'DOWN' OR "encrypted_comment" IS NULL);

-- Envelope integrity: the ciphertext, its key version, and its retention
-- deadline are written together or not at all. A row with a ciphertext but no
-- key version is permanently undecryptable; a row with no expiry escapes the
-- 90-day retention sweep.
ALTER TABLE "turn_feedback"
    ADD CONSTRAINT "turn_feedback_comment_envelope_complete"
    CHECK (
        (
            "encrypted_comment" IS NULL
            AND "key_version" IS NULL
            AND "comment_expires_at" IS NULL
        )
        OR (
            "encrypted_comment" IS NOT NULL
            AND "key_version" IS NOT NULL
            AND "comment_expires_at" IS NOT NULL
        )
    );

-- Retention sweep index, re-created as a PARTIAL index. Most rows are
-- thumbs-up with no comment and therefore no expiry; indexing only the rows the
-- sweep can actually act on keeps it small.
CREATE INDEX "turn_feedback_comment_expires" ON "turn_feedback"("comment_expires_at")
    WHERE "encrypted_comment" IS NOT NULL;
