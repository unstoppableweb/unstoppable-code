-- CAN-10986: artifacts shared with people by email (docs/shared-artifacts.md).
-- A grant is a verified address on an active, registered, non-service
-- account; anything else is a pending invite only an account that verifies
-- that exact address claims. Invitation attempts gain a surface, so the
-- hourly limit counts live share and artifact invites together while the
-- per-address email cooldown stays per surface (and, for artifacts, per
-- artifact through subject_id). Existing attempts are all live share's,
-- which the column default records.
--
-- Authorization state, like live share's tables: none of these tables or
-- columns join datastream_publication.
--
-- Rollback: inert until the viewer operations are served. A code revert
-- leaves the tables unread; their rows can be deleted outright, and the
-- surface column is ignored by the earlier code, which counts every attempt.

-- CreateEnum
CREATE TYPE "InviteAttemptSurface" AS ENUM ('LIVE_SHARE', 'SHARED_ARTIFACT');

-- AlterTable
ALTER TABLE "live_share_invite_attempts" ADD COLUMN     "subject_id" VARCHAR(64),
ADD COLUMN     "surface" "InviteAttemptSurface" NOT NULL DEFAULT 'LIVE_SHARE';

-- CreateTable
CREATE TABLE "shared_artifact_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "recipient_email" VARCHAR(256) NOT NULL,
    "invited_by_user_id" INTEGER,
    "accepted_at" TIMESTAMP(3),
    "last_notified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_pending_invites" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "normalized_email" VARCHAR(256) NOT NULL,
    "invited_by_user_id" INTEGER,
    "last_notified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_pending_invites_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_grants_external_id_key" ON "shared_artifact_grants"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_grants_recipient_user_id_created_at_idx" ON "shared_artifact_grants"("recipient_user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_grants_artifact_id_recipient_user_id_key" ON "shared_artifact_grants"("artifact_id", "recipient_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_pending_invites_external_id_key" ON "shared_artifact_pending_invites"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_pending_invites_normalized_email_created_at_idx" ON "shared_artifact_pending_invites"("normalized_email", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_pending_invites_artifact_id_normalized_emai_key" ON "shared_artifact_pending_invites"("artifact_id", "normalized_email");

-- AddForeignKey
ALTER TABLE "shared_artifact_grants" ADD CONSTRAINT "shared_artifact_grants_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_grants" ADD CONSTRAINT "shared_artifact_grants_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_grants" ADD CONSTRAINT "shared_artifact_grants_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_pending_invites" ADD CONSTRAINT "shared_artifact_pending_invites_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_pending_invites" ADD CONSTRAINT "shared_artifact_pending_invites_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

