-- Per-organization default Chats definitions. `tracked_workspaces` remains
-- outside `datastream_publication`, so this catalog-only column and backfill
-- require no publication or external Datastream configuration change.

-- CreateEnum
CREATE TYPE "TrackedWorkspacePurpose" AS ENUM ('PROJECT', 'DEFAULT_CHATS');

-- AlterTable
ALTER TABLE "tracked_workspaces"
  ADD COLUMN "purpose" "TrackedWorkspacePurpose" NOT NULL DEFAULT 'PROJECT';

-- One live default Chats definition per organization. Deleted rows remain as
-- lifecycle history and do not prevent recovery by creating a replacement.
CREATE UNIQUE INDEX "tracked_workspaces_one_live_default_chats_per_org"
  ON "tracked_workspaces" ("owner_organization_id")
  WHERE "purpose" = 'DEFAULT_CHATS' AND "state" <> 'DELETED';

-- Backfill live organizations using their earliest OWNER, or their earliest
-- ADMIN when no owner exists. Organizations with neither are intentionally
-- skipped; the authenticated ensure path provisions them later.
INSERT INTO "tracked_workspaces" (
  "external_id",
  "owner_type",
  "owner_organization_id",
  "created_by_user_id",
  "name",
  "kind",
  "location",
  "topology",
  "layout",
  "source",
  "purpose"
)
SELECT
  gen_random_uuid(),
  'ORGANIZATION',
  organization."id",
  creator."user_id",
  'Chats',
  'COWORK',
  'LOCAL',
  'SINGLE_REPO',
  'TREE',
  'SEEDED',
  'DEFAULT_CHATS'
FROM "organizations" AS organization
JOIN LATERAL (
  SELECT membership."user_id"
  FROM "organization_users" AS membership
  WHERE membership."organization_id" = organization."id"
    AND membership."role" IN ('OWNER', 'ADMIN')
  ORDER BY
    CASE membership."role" WHEN 'OWNER' THEN 0 ELSE 1 END,
    membership."created_at" ASC,
    membership."user_id" ASC
  LIMIT 1
) AS creator ON TRUE
WHERE organization."deleted_at" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "tracked_workspaces" AS existing
    WHERE existing."owner_organization_id" = organization."id"
      AND existing."purpose" = 'DEFAULT_CHATS'
      AND existing."state" <> 'DELETED'
  );
