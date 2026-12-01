-- cloud_workspaces is absent from the baseline and all dated Datastream
-- publication declarations. These operational recovery claims remain unpublished;
-- no manual publication migration, infrastructure or destination change is needed.
-- Preserve legacy UUID claims as opaque barriers; their identity is not provable.
ALTER TABLE "cloud_workspaces"
  ALTER COLUMN "core_provisioning_claims" TYPE TEXT[]
  USING "core_provisioning_claims"::TEXT[];
