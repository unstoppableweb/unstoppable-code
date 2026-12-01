-- Organization transcript browse and export (docs/organization-transcripts.md).
-- Both tables stay outside `datastream_publication`
-- (docs/web-datastream-publication-changes.md).

-- CreateEnum
CREATE TYPE "OrganizationTranscriptExportStatus" AS ENUM ('QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED', 'DELETED');

-- CreateEnum
CREATE TYPE "OrganizationTranscriptAccessEventType" AS ENUM ('SESSION_VIEWED', 'SESSION_DOWNLOADED', 'EXPORT_REQUESTED', 'EXPORT_DOWNLOADED', 'EXPORT_DELETED');

-- CreateTable
CREATE TABLE "organization_transcript_exports" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "requested_by_user_id" INTEGER,
    "filters_json" JSONB NOT NULL,
    "as_of" TIMESTAMP(3) NOT NULL,
    "status" "OrganizationTranscriptExportStatus" NOT NULL DEFAULT 'QUEUED',
    "session_count" INTEGER,
    "turn_count" INTEGER,
    "plan_count" INTEGER,
    "summary_count" INTEGER,
    "size_bytes" BIGINT,
    "object_key" TEXT,
    "wrapped_data_key" TEXT,
    "key_version" TEXT,
    "failure_reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "not_before" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_by" TEXT,
    "locked_at" TIMESTAMP(3),
    "last_heartbeat_at" TIMESTAMP(3),
    "last_error" TEXT,
    "ready_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_transcript_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_transcript_access_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "actor_user_id" INTEGER,
    "subject_user_id" INTEGER,
    "event_type" "OrganizationTranscriptAccessEventType" NOT NULL,
    "session_ref" UUID,
    "session_branch_name" TEXT,
    "export_id" INTEGER,
    "session_count" INTEGER,
    "format" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_transcript_access_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_transcript_exports_external_id_key" ON "organization_transcript_exports"("external_id");

-- CreateIndex
CREATE INDEX "organization_transcript_exports_status_not_before_idx" ON "organization_transcript_exports"("status", "not_before");

-- CreateIndex
CREATE INDEX "organization_transcript_exports_organization_id_created_at_idx" ON "organization_transcript_exports"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "organization_transcript_exports_requested_by_user_id_create_idx" ON "organization_transcript_exports"("requested_by_user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "organization_transcript_access_events_external_id_key" ON "organization_transcript_access_events"("external_id");

-- CreateIndex
CREATE INDEX "organization_transcript_access_events_organization_id_creat_idx" ON "organization_transcript_access_events"("organization_id", "created_at");

-- AddForeignKey
ALTER TABLE "organization_transcript_exports" ADD CONSTRAINT "organization_transcript_exports_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_transcript_exports" ADD CONSTRAINT "organization_transcript_exports_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_transcript_access_events" ADD CONSTRAINT "organization_transcript_access_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_transcript_access_events" ADD CONSTRAINT "organization_transcript_access_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_transcript_access_events" ADD CONSTRAINT "organization_transcript_access_events_subject_user_id_fkey" FOREIGN KEY ("subject_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_transcript_access_events" ADD CONSTRAINT "organization_transcript_access_events_export_id_fkey" FOREIGN KEY ("export_id") REFERENCES "organization_transcript_exports"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- One QUEUED or RUNNING export per organization. Two requesters racing past
-- the in-transaction check hit this backstop.
CREATE UNIQUE INDEX "organization_transcript_exports_one_active_per_org_key"
    ON "organization_transcript_exports"("organization_id")
    WHERE "status" IN ('QUEUED', 'RUNNING');

-- Closed vocabularies for free-text columns.
ALTER TABLE "organization_transcript_exports"
    ADD CONSTRAINT "organization_transcript_exports_failure_reason_check"
    CHECK ("failure_reason" IS NULL OR "failure_reason" IN ('unreadable', 'too_large', 'storage_unavailable'));
ALTER TABLE "organization_transcript_access_events"
    ADD CONSTRAINT "organization_transcript_access_events_format_check"
    CHECK ("format" IS NULL OR "format" IN ('md', 'jsonl'));
