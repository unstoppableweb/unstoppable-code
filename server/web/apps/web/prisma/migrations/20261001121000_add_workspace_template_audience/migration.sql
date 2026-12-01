CREATE TYPE "WorkspaceTemplateShareAudience" AS ENUM ('PUBLIC', 'TEAM', 'ORGANIZATION');

ALTER TABLE "workspace_template_shares"
  ADD COLUMN "audience" "WorkspaceTemplateShareAudience" NOT NULL DEFAULT 'PUBLIC',
  ADD COLUMN "owner_organization_team_id" INTEGER,
  ADD COLUMN "owner_organization_id" INTEGER;

CREATE INDEX "workspace_template_shares_audience_owner_organization_team_id_updated_at_idx"
  ON "workspace_template_shares"("audience", "owner_organization_team_id", "updated_at");
CREATE INDEX "workspace_template_shares_audience_owner_organization_id_updated_at_idx"
  ON "workspace_template_shares"("audience", "owner_organization_id", "updated_at");

ALTER TABLE "workspace_template_shares"
  ADD CONSTRAINT "workspace_template_shares_owner_organization_team_id_fkey"
  FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "workspace_template_shares"
  ADD CONSTRAINT "workspace_template_shares_owner_organization_id_fkey"
  FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
