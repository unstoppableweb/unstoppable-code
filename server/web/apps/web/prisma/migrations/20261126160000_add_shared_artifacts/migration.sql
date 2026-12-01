-- CreateEnum
CREATE TYPE "SharedArtifactOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "SharedArtifactKind" AS ENUM ('HTML', 'MARKDOWN', 'IMAGE', 'PDF');

-- CreateEnum
CREATE TYPE "SharedArtifactUploadStatus" AS ENUM ('OPEN', 'UPLOADED', 'COMMITTED');

-- CreateEnum
CREATE TYPE "SharedArtifactReportReason" AS ENUM ('MALWARE_OR_PHISHING', 'ILLEGAL_CONTENT', 'HARASSMENT', 'PRIVATE_INFORMATION', 'SPAM', 'OTHER');

-- CreateEnum
CREATE TYPE "SharedArtifactReportStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateEnum
CREATE TYPE "SharedArtifactReportResolution" AS ENUM ('NO_ACTION', 'TAKEN_DOWN');

-- AlterEnum
ALTER TYPE "ShareEventEntityType" ADD VALUE 'SHARED_ARTIFACT';

-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "allow_public_artifact_sharing" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "shared_artifacts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "kind" "SharedArtifactKind" NOT NULL,
    "title" VARCHAR(256) NOT NULL,
    "created_by_user_id" INTEGER,
    "owner_type" "SharedArtifactOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "governing_organization_id" INTEGER,
    "latest_revision_number" INTEGER NOT NULL DEFAULT 0,
    "is_public" BOOLEAN NOT NULL DEFAULT false,
    "published_at" TIMESTAMP(3),
    "unpublished_at" TIMESTAMP(3),
    "published_by_user_id" INTEGER,
    "taken_down_at" TIMESTAMP(3),
    "takedown_reason" "SharedArtifactReportReason",
    "takedown_note" VARCHAR(1000),
    "taken_down_by_user_id" INTEGER,
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "unique_view_count" INTEGER NOT NULL DEFAULT 0,
    "bytes_used" BIGINT NOT NULL DEFAULT 0,
    "last_changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_revisions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "byte_length" INTEGER NOT NULL,
    "media_type" VARCHAR(128) NOT NULL,
    "object_key" VARCHAR(512) NOT NULL,
    "encrypted_data_key" TEXT NOT NULL,
    "encryption_key_version" VARCHAR(32) NOT NULL,
    "author_user_id" INTEGER,
    "republish_grant_id" INTEGER,
    "automation_label" VARCHAR(256),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_uploads" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "artifact_id" INTEGER,
    "republish_grant_id" INTEGER,
    "kind" "SharedArtifactKind" NOT NULL,
    "media_type" VARCHAR(128) NOT NULL,
    "declared_hash" VARCHAR(64) NOT NULL,
    "declared_byte_length" INTEGER NOT NULL,
    "object_key" VARCHAR(512),
    "encrypted_data_key" TEXT,
    "encryption_key_version" VARCHAR(32),
    "uploaded_at" TIMESTAMP(3),
    "status" "SharedArtifactUploadStatus" NOT NULL DEFAULT 'OPEN',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "committed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_republish_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "granted_by_user_id" INTEGER NOT NULL,
    "automation_local_id" VARCHAR(128) NOT NULL,
    "automation_label" VARCHAR(256) NOT NULL,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "revoked_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_republish_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_reports" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "reporter_user_id" INTEGER,
    "reason" "SharedArtifactReportReason" NOT NULL,
    "detail" VARCHAR(1000),
    "status" "SharedArtifactReportStatus" NOT NULL DEFAULT 'OPEN',
    "resolution" "SharedArtifactReportResolution",
    "resolved_at" TIMESTAMP(3),
    "resolved_by_user_id" INTEGER,
    "resolution_note" VARCHAR(1000),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_viewers" (
    "id" SERIAL NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "viewer_key" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_viewers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifacts_external_id_key" ON "shared_artifacts"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifacts_created_by_user_id_last_changed_at_idx" ON "shared_artifacts"("created_by_user_id", "last_changed_at");

-- CreateIndex
CREATE INDEX "shared_artifacts_owner_type_owner_user_id_last_changed_at_idx" ON "shared_artifacts"("owner_type", "owner_user_id", "last_changed_at");

-- CreateIndex
CREATE INDEX "shared_artifacts_owner_type_owner_organization_team_id_last_idx" ON "shared_artifacts"("owner_type", "owner_organization_team_id", "last_changed_at");

-- CreateIndex
CREATE INDEX "shared_artifacts_owner_type_owner_organization_id_last_chan_idx" ON "shared_artifacts"("owner_type", "owner_organization_id", "last_changed_at");

-- CreateIndex
CREATE INDEX "shared_artifacts_governing_organization_id_is_public_last_c_idx" ON "shared_artifacts"("governing_organization_id", "is_public", "last_changed_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_revisions_external_id_key" ON "shared_artifact_revisions"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_revisions_author_user_id_idx" ON "shared_artifact_revisions"("author_user_id");

-- CreateIndex
CREATE INDEX "shared_artifact_revisions_republish_grant_id_idx" ON "shared_artifact_revisions"("republish_grant_id");

-- CreateIndex
CREATE INDEX "shared_artifact_revisions_object_key_idx" ON "shared_artifact_revisions"("object_key");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_revisions_artifact_id_revision_number_key" ON "shared_artifact_revisions"("artifact_id", "revision_number");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_uploads_external_id_key" ON "shared_artifact_uploads"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_uploads_status_expires_at_idx" ON "shared_artifact_uploads"("status", "expires_at");

-- CreateIndex
CREATE INDEX "shared_artifact_uploads_created_by_user_id_status_idx" ON "shared_artifact_uploads"("created_by_user_id", "status");

-- CreateIndex
CREATE INDEX "shared_artifact_uploads_artifact_id_idx" ON "shared_artifact_uploads"("artifact_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_republish_grants_external_id_key" ON "shared_artifact_republish_grants"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_republish_grants_artifact_id_revoked_at_idx" ON "shared_artifact_republish_grants"("artifact_id", "revoked_at");

-- CreateIndex
CREATE INDEX "shared_artifact_republish_grants_granted_by_user_id_idx" ON "shared_artifact_republish_grants"("granted_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_reports_external_id_key" ON "shared_artifact_reports"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_reports_artifact_id_created_at_idx" ON "shared_artifact_reports"("artifact_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_artifact_reports_status_created_at_idx" ON "shared_artifact_reports"("status", "created_at");

-- CreateIndex
CREATE INDEX "shared_artifact_reports_reporter_user_id_idx" ON "shared_artifact_reports"("reporter_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_viewers_artifact_id_viewer_key_key" ON "shared_artifact_viewers"("artifact_id", "viewer_key");

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_owner_organization_team_id_fkey" FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_governing_organization_id_fkey" FOREIGN KEY ("governing_organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_taken_down_by_user_id_fkey" FOREIGN KEY ("taken_down_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_revisions" ADD CONSTRAINT "shared_artifact_revisions_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_revisions" ADD CONSTRAINT "shared_artifact_revisions_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_revisions" ADD CONSTRAINT "shared_artifact_revisions_republish_grant_id_fkey" FOREIGN KEY ("republish_grant_id") REFERENCES "shared_artifact_republish_grants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_uploads" ADD CONSTRAINT "shared_artifact_uploads_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_uploads" ADD CONSTRAINT "shared_artifact_uploads_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_uploads" ADD CONSTRAINT "shared_artifact_uploads_republish_grant_id_fkey" FOREIGN KEY ("republish_grant_id") REFERENCES "shared_artifact_republish_grants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_republish_grants" ADD CONSTRAINT "shared_artifact_republish_grants_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_republish_grants" ADD CONSTRAINT "shared_artifact_republish_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_republish_grants" ADD CONSTRAINT "shared_artifact_republish_grants_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_reports" ADD CONSTRAINT "shared_artifact_reports_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_reports" ADD CONSTRAINT "shared_artifact_reports_reporter_user_id_fkey" FOREIGN KEY ("reporter_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_reports" ADD CONSTRAINT "shared_artifact_reports_resolved_by_user_id_fkey" FOREIGN KEY ("resolved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_viewers" ADD CONSTRAINT "shared_artifact_viewers_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

