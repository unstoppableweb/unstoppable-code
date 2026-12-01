-- CAN-6252: scheduled runs on shared connections. A connection keeps the
-- names of the tools its server marks read-only (readOnlyHint), which a
-- scheduled run may always call; any other tool is a write the run must have
-- been allowed. A refused write is queued as a notice the organization's
-- owners and admins are emailed. Operational only; not published to
-- Datastream.

-- AlterTable
ALTER TABLE "mcp_connections" ADD COLUMN "read_only_tools" JSONB;
ALTER TABLE "mcp_connections" ADD COLUMN "read_only_tools_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "shared_connection_admin_notices" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "connection_id" INTEGER,
    "connection_name" VARCHAR(256) NOT NULL,
    "tracked_workspace_id" INTEGER,
    "project_name" VARCHAR(256),
    "user_id" INTEGER,
    "person_name" VARCHAR(256),
    "tool" VARCHAR(256),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_connection_admin_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_connection_admin_notices_external_id_key" ON "shared_connection_admin_notices"("external_id");

-- CreateIndex
CREATE INDEX "shared_connection_admin_notices_delivered_at_next_attempt__idx" ON "shared_connection_admin_notices"("delivered_at", "next_attempt_at");

-- CreateIndex
CREATE INDEX "shared_connection_admin_notices_organization_id_kind_creat_idx" ON "shared_connection_admin_notices"("organization_id", "kind", "created_at");

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notices" ADD CONSTRAINT "shared_connection_admin_notices_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notices" ADD CONSTRAINT "shared_connection_admin_notices_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notices" ADD CONSTRAINT "shared_connection_admin_notices_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notices" ADD CONSTRAINT "shared_connection_admin_notices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
