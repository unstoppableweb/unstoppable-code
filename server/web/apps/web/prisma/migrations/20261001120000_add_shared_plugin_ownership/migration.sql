CREATE TYPE "SharedPluginOwnerType" AS ENUM ('USER', 'TEAM', 'ORGANIZATION');

ALTER TABLE "shared_plugins"
  ADD COLUMN "created_by_user_id" INTEGER,
  ADD COLUMN "owner_type" "SharedPluginOwnerType" NOT NULL DEFAULT 'USER',
  ADD COLUMN "owner_organization_team_id" INTEGER,
  ADD COLUMN "owner_organization_id" INTEGER;

UPDATE "shared_plugins"
SET "created_by_user_id" = "owner_user_id";

ALTER TABLE "shared_plugins"
  ALTER COLUMN "created_by_user_id" SET NOT NULL,
  ALTER COLUMN "owner_user_id" DROP NOT NULL;

DROP INDEX "shared_plugins_owner_user_id_ref_key_key";
CREATE UNIQUE INDEX "shared_plugins_created_by_user_id_ref_key_key"
  ON "shared_plugins"("created_by_user_id", "ref_key");
CREATE INDEX "shared_plugins_owner_type_owner_user_id_idx"
  ON "shared_plugins"("owner_type", "owner_user_id");
CREATE INDEX "shared_plugins_owner_type_owner_organization_team_id_idx"
  ON "shared_plugins"("owner_type", "owner_organization_team_id");
CREATE INDEX "shared_plugins_owner_type_owner_organization_id_idx"
  ON "shared_plugins"("owner_type", "owner_organization_id");

ALTER TABLE "shared_plugins"
  ADD CONSTRAINT "shared_plugins_created_by_user_id_fkey"
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plugins"
  ADD CONSTRAINT "shared_plugins_owner_organization_team_id_fkey"
  FOREIGN KEY ("owner_organization_team_id") REFERENCES "organization_teams"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plugins"
  ADD CONSTRAINT "shared_plugins_owner_organization_id_fkey"
  FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
