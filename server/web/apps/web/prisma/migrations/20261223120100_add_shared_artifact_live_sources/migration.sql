-- CAN-10935: live artifacts (docs/shared-artifacts.md, "Live artifacts"). One
-- source row per LIVE artifact and the viewer sessions the artifact gateway
-- re-checks. Nothing reads or writes them yet; CAN-10936 serves them.

-- CreateEnum
CREATE TYPE "SharedArtifactLiveWorkspaceKind" AS ENUM ('PROJECT', 'BOT');

-- CreateTable
CREATE TABLE "shared_artifact_live_sources" (
    "id" SERIAL NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "host_user_id" INTEGER NOT NULL,
    "device_id" VARCHAR(22) NOT NULL,
    "workspace_kind" "SharedArtifactLiveWorkspaceKind" NOT NULL,
    "workspace_id" VARCHAR(256) NOT NULL,
    "task_id" VARCHAR(256) NOT NULL,
    "port" INTEGER NOT NULL,
    "connection_id" UUID,
    "connected_at" TIMESTAMP(3),
    "presence_seen_at" TIMESTAMP(3),
    "last_connected_at" TIMESTAMP(3),
    "public_link_off_for_inactivity_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_live_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_artifact_live_viewer_sessions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "artifact_id" INTEGER NOT NULL,
    "viewer_user_id" INTEGER,
    "redeemed_at" TIMESTAMP(3),
    "last_checked_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_artifact_live_viewer_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_live_sources_artifact_id_key" ON "shared_artifact_live_sources"("artifact_id");

-- CreateIndex
CREATE INDEX "shared_artifact_live_sources_last_connected_at_idx" ON "shared_artifact_live_sources"("last_connected_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_live_sources_host_source_key" ON "shared_artifact_live_sources"("host_user_id", "device_id", "workspace_kind", "workspace_id", "task_id", "port");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_live_viewer_sessions_external_id_key" ON "shared_artifact_live_viewer_sessions"("external_id");

-- CreateIndex
CREATE INDEX "shared_artifact_live_viewer_sessions_artifact_id_ended_at_idx" ON "shared_artifact_live_viewer_sessions"("artifact_id", "ended_at");

-- CreateIndex
CREATE INDEX "shared_artifact_live_viewer_sessions_viewer_user_id_idx" ON "shared_artifact_live_viewer_sessions"("viewer_user_id");

-- CreateIndex
CREATE INDEX "shared_artifact_live_viewer_sessions_created_at_idx" ON "shared_artifact_live_viewer_sessions"("created_at");

-- AddForeignKey
ALTER TABLE "shared_artifact_live_sources" ADD CONSTRAINT "shared_artifact_live_sources_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_live_sources" ADD CONSTRAINT "shared_artifact_live_sources_host_user_id_fkey" FOREIGN KEY ("host_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_live_viewer_sessions" ADD CONSTRAINT "shared_artifact_live_viewer_sessions_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "shared_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_artifact_live_viewer_sessions" ADD CONSTRAINT "shared_artifact_live_viewer_sessions_viewer_user_id_fkey" FOREIGN KEY ("viewer_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A live artifact never has revisions or stored bytes. 20261223120000 added
-- the LIVE value in its own transaction so this CHECK can use it. Both CHECKs
-- on existing tables are added NOT VALID, which checks new and updated rows
-- without scanning the table under this migration's lock;
-- 20261223120200_validate_shared_artifact_live_checks validates them.
ALTER TABLE "shared_artifacts" ADD CONSTRAINT "shared_artifacts_live_no_content_check" CHECK (
    "kind" <> 'LIVE' OR ("latest_revision_number" = 0 AND "bytes_used" = 0)
) NOT VALID;

-- An upload's own kind is never LIVE. This doesn't stop an upload of a
-- static kind that targets a live artifact: `stage` refusing with
-- core.sharedArtifact.live.noContent is that guard.
ALTER TABLE "shared_artifact_uploads" ADD CONSTRAINT "shared_artifact_uploads_static_kind_check" CHECK (
    "kind" <> 'LIVE'
) NOT VALID;

-- A loopback port, a device relay device id (22 base64url characters), and a
-- connection start only while a connection is current.
ALTER TABLE "shared_artifact_live_sources" ADD CONSTRAINT "shared_artifact_live_sources_port_check" CHECK (
    "port" BETWEEN 1 AND 65535
);
ALTER TABLE "shared_artifact_live_sources" ADD CONSTRAINT "shared_artifact_live_sources_device_id_check" CHECK (
    "device_id" ~ '^[A-Za-z0-9_-]{22}$'
);
ALTER TABLE "shared_artifact_live_sources" ADD CONSTRAINT "shared_artifact_live_sources_connection_check" CHECK (
    ("connection_id" IS NULL) = ("connected_at" IS NULL)
);
