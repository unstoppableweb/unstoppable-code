-- CreateTable
CREATE TABLE "recommended_connector_dismissals" (
 "id" SERIAL NOT NULL,
 "user_id" INTEGER NOT NULL,
 "organization_id" INTEGER NOT NULL,
 "scope_key" VARCHAR(160) NOT NULL,
 "tracked_workspace_id" INTEGER,
 "server_key" VARCHAR(256) NOT NULL,
 "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "recommended_connector_dismissals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recommended_connector_dismissals_member_scope_server_key" ON "recommended_connector_dismissals"("user_id", "organization_id", "scope_key", "server_key");
CREATE INDEX "recommended_connector_dismissals_scope_idx" ON "recommended_connector_dismissals"("organization_id", "scope_key", "server_key");
CREATE INDEX "recommended_connector_dismissals_tracked_workspace_id_idx" ON "recommended_connector_dismissals"("tracked_workspace_id");
ALTER TABLE "recommended_connector_dismissals" ADD CONSTRAINT "recommended_connector_dismissals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recommended_connector_dismissals" ADD CONSTRAINT "recommended_connector_dismissals_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recommended_connector_dismissals" ADD CONSTRAINT "recommended_connector_dismissals_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
