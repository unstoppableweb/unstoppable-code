-- REG-2938: last completed historical workspace file repair.
-- PUBLICATION REVIEW: cloud_workspaces is not a member of
-- datastream_publication. No publication list or infrastructure Datastream
-- configuration changes are required for this operational timestamp.
ALTER TABLE "cloud_workspaces" ADD COLUMN "workspace_files_reconciled_at" TIMESTAMP(3);
