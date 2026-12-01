-- CAN-2948 / D25: binding tables remain unpublished. public.workspaces is
-- whole-table published; no column is added there and no publication change
-- is required. Replaces the unmerged source_tracked_workspace_id migration.
CREATE TABLE "telemetry_workspace_tracked_bindings" (
    "id" SERIAL NOT NULL,
    "workspace_id" INTEGER NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "telemetry_workspace_tracked_bindings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "telemetry_workspace_tracked_bindings_workspace_id_key" ON "telemetry_workspace_tracked_bindings"("workspace_id");
CREATE INDEX "telemetry_tracked_binding_source_org_idx" ON "telemetry_workspace_tracked_bindings"("tracked_workspace_id", "organization_id");
CREATE INDEX "telemetry_workspace_tracked_bindings_organization_id_idx" ON "telemetry_workspace_tracked_bindings"("organization_id");
ALTER TABLE "telemetry_workspace_tracked_bindings" ADD CONSTRAINT "telemetry_workspace_tracked_bindings_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "telemetry_workspace_tracked_bindings" ADD CONSTRAINT "telemetry_tracked_binding_source_org_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "telemetry_workspace_tracked_bindings" ADD CONSTRAINT "telemetry_workspace_tracked_bindings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
