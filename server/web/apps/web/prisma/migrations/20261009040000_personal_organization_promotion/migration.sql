ALTER TABLE organizations ADD COLUMN automatic_personal_project_conversion_excluded BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE organization_promotions (
  id SERIAL PRIMARY KEY,
  external_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  name VARCHAR(256) NOT NULL,
  personal_organization_external_id UUID NOT NULL,
  invalidation_pending BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, operation_id)
);

ALTER TABLE tracked_workspaces ADD COLUMN member_creation_key VARCHAR(128), ADD COLUMN member_creation_payload TEXT;
CREATE UNIQUE INDEX tracked_workspaces_member_creation_key ON tracked_workspaces(created_by_user_id, owner_organization_id, member_creation_key);
