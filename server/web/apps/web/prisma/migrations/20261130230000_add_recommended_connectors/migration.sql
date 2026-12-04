-- Catalog recommendations grant nothing. Separate JSON keeps strict older readers compatible.
ALTER TABLE "organization_capability_defaults" ADD COLUMN "recommended_connector_items" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "tracked_workspaces" ADD COLUMN "recommended_connector_setup" JSONB NOT NULL DEFAULT '{"added":[],"removed":[]}';
