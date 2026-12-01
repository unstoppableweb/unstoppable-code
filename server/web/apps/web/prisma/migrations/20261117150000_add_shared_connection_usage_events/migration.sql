-- CAN-6249: every use of an organization's shared connection, recorded by
-- the proxy. Kept 180 days. Operational only; not published to Datastream.

-- CreateEnum
CREATE TYPE "SharedConnectionUseOutcome" AS ENUM ('ALLOWED', 'REFUSED');

-- CreateTable
CREATE TABLE "shared_connection_usage_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "connection_id" INTEGER,
    "connection_name" VARCHAR(256) NOT NULL,
    "user_id" INTEGER,
    "tracked_workspace_id" INTEGER,
    "project_name" VARCHAR(256),
    "chat_id" VARCHAR(256),
    "run_kind" VARCHAR(16),
    "method" VARCHAR(128) NOT NULL,
    "tool" VARCHAR(256),
    "outcome" "SharedConnectionUseOutcome" NOT NULL,
    "reason" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_connection_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_connection_usage_events_external_id_key" ON "shared_connection_usage_events"("external_id");

-- CreateIndex
CREATE INDEX "shared_connection_usage_events_organization_id_created_at_idx" ON "shared_connection_usage_events"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_connection_usage_events_organization_id_connection_i_idx" ON "shared_connection_usage_events"("organization_id", "connection_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_connection_usage_events_organization_id_tracked_work_idx" ON "shared_connection_usage_events"("organization_id", "tracked_workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_connection_usage_events_organization_id_user_id_crea_idx" ON "shared_connection_usage_events"("organization_id", "user_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_connection_usage_events_created_at_idx" ON "shared_connection_usage_events"("created_at");

-- AddForeignKey
ALTER TABLE "shared_connection_usage_events" ADD CONSTRAINT "shared_connection_usage_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_usage_events" ADD CONSTRAINT "shared_connection_usage_events_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_usage_events" ADD CONSTRAINT "shared_connection_usage_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_usage_events" ADD CONSTRAINT "shared_connection_usage_events_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

