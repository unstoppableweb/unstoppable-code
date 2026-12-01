CREATE TYPE "OrganizationRole" AS ENUM ('OWNER', 'ADMIN', 'MEMBER');

ALTER TABLE "organization_users"
  ADD COLUMN "role" "OrganizationRole" NOT NULL DEFAULT 'MEMBER';

WITH first_members AS (
  SELECT DISTINCT ON ("organization_id") "organization_id", "user_id"
  FROM "organization_users"
  ORDER BY "organization_id", "created_at" ASC, "user_id" ASC
)
UPDATE "organization_users" AS ou
SET "role" = 'OWNER'
FROM first_members
WHERE ou."organization_id" = first_members."organization_id"
  AND ou."user_id" = first_members."user_id";

ALTER TABLE "user_invites"
  ADD COLUMN "organization_team_id" INTEGER,
  ADD COLUMN "role" "OrganizationRole",
  ADD COLUMN "invited_email" VARCHAR(256);

CREATE INDEX "user_invites_organization_team_id_idx"
  ON "user_invites"("organization_team_id");

ALTER TABLE "user_invites"
  ADD CONSTRAINT "user_invites_organization_team_id_fkey"
  FOREIGN KEY ("organization_team_id") REFERENCES "organization_teams"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
