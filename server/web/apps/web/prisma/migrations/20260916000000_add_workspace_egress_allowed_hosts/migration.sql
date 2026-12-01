ALTER TABLE "cloud_workspaces" ADD COLUMN "egress_allowed_hosts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
