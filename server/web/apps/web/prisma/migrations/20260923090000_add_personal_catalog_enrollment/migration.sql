-- CAN-2963: operational Personal enrollment, intentionally unpublished.
-- tracked_workspaces is absent from init and every dated publication migration,
-- not an explicit-column-list publication. Keep these fields and the new table
-- out of Datastream; no publication or infrastructure addition is required.
ALTER TYPE "TrackedWorkspaceRepositoryProvider" ADD VALUE 'GENERIC';
ALTER TABLE "tracked_workspaces"
  ADD COLUMN "personal_catalog_removed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "personal_registration_digest" VARCHAR(64);
CREATE TABLE "personal_catalog_states" (
  "id" SERIAL PRIMARY KEY,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
  "generation" INTEGER NOT NULL DEFAULT 0 CHECK ("generation" >= 0),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  UNIQUE ("external_id")
);
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "personal_catalog_removal_owner_check"
  CHECK (NOT "personal_catalog_removed" OR ("owner_type" = 'USER' AND "personal_catalog_id" IS NOT NULL));
