-- PUBLICATION REVIEW: cloud_workspaces is absent from the publication baseline
-- and dated manual publication migrations. These operational checkpoint columns
-- require no publication migration or external Datastream configuration change.
ALTER TABLE "cloud_workspaces"
  ADD COLUMN "workspace_files_reconcile_state" JSONB,
  ADD COLUMN "workspace_files_reconcile_version" INTEGER NOT NULL DEFAULT 0;
