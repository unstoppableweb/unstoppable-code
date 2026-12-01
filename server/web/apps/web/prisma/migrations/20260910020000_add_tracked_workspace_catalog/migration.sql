-- Organization project catalog (CAN-2941; plan docs/planning/2026-09-07-
-- organization-workspaces chapter 02).
--
-- Every table created here (tracked_workspaces, tracked_workspace_repositories,
-- tracked_workspace_user_grants, tracked_workspace_team_grants,
-- tracked_workspace_preferences, workspace_instances, workspace_operations,
-- workspace_audit_events, tracked_workspace_links) is intentionally NOT
-- published to `datastream_publication`: these rows are live access-control
-- and catalog state, and analytics must never retain a stale grant copy after
-- a revocation. No manual publication migration or external Datastream
-- configuration change is required.
--
-- Same-organization guarantees are composite foreign keys that Prisma models
-- directly (grants reference (tracked_workspace_id, organization_id) against
-- tracked_workspaces(id, owner_organization_id), memberships against
-- organization_users, teams against organization_teams(id, organization_id)),
-- so a future `prisma migrate dev` will not try to drop them. The only
-- hand-written constraints below are CHECKs, which Prisma cannot express and
-- does not diff.

-- CreateEnum
CREATE TYPE "TrackedWorkspaceOwnerType" AS ENUM ('USER', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceKind" AS ENUM ('CODE', 'COWORK');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceLocation" AS ENUM ('LOCAL', 'CLOUD');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceTopology" AS ENUM ('SINGLE_REPO', 'MULTI_REPO');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceLayout" AS ENUM ('TREE', 'FLAT');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceState" AS ENUM ('ACTIVE', 'ARCHIVED', 'DELETED');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceRepositoryProvider" AS ENUM ('GITHUB');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceRepositoryVerification" AS ENUM ('VERIFIED', 'STALE', 'UNVERIFIED');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceListingPreference" AS ENUM ('FOLLOW_DEFAULTS', 'ADDED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "WorkspaceInstanceState" AS ENUM ('CLAIMED', 'READY', 'DETACHED', 'ACCESS_REVOKED');

-- CreateEnum
CREATE TYPE "WorkspaceOperationType" AS ENUM ('CLAIM_INSTANCE', 'COMPLETE_INSTANCE', 'DETACH_INSTANCE', 'CREATE_DEFINITION', 'REPLACE_GRANTS', 'LIFECYCLE');

-- CreateEnum
CREATE TYPE "WorkspaceOperationState" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WorkspaceAuditEventType" AS ENUM ('DEFINITION_CREATED', 'DEFINITION_UPDATED', 'GRANTS_REPLACED', 'LIFECYCLE_ARCHIVE', 'LIFECYCLE_RESTORE', 'LIFECYCLE_DELETE', 'INSTANCE_CLAIMED', 'INSTANCE_COMPLETED', 'INSTANCE_DETACHED');

-- CreateEnum
CREATE TYPE "TrackedWorkspaceLinkDecision" AS ENUM ('ACCEPTED', 'DISMISSED');

-- CreateTable
CREATE TABLE "tracked_workspaces" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "owner_type" "TrackedWorkspaceOwnerType" NOT NULL,
    "owner_user_id" INTEGER,
    "owner_organization_id" INTEGER,
    "created_by_user_id" INTEGER NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "description" VARCHAR(1024),
    "kind" "TrackedWorkspaceKind" NOT NULL,
    "location" "TrackedWorkspaceLocation" NOT NULL,
    "topology" "TrackedWorkspaceTopology" NOT NULL,
    "layout" "TrackedWorkspaceLayout" NOT NULL,
    "state" "TrackedWorkspaceState" NOT NULL DEFAULT 'ACTIVE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "authorization_version" INTEGER NOT NULL DEFAULT 1,
    "policy_version" INTEGER NOT NULL DEFAULT 1,
    "personal_catalog_id" UUID,
    "archived_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracked_workspace_repositories" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "provider" "TrackedWorkspaceRepositoryProvider" NOT NULL,
    "host" VARCHAR(255) NOT NULL,
    "owner_login" VARCHAR(255) NOT NULL,
    "repo_name" VARCHAR(255) NOT NULL,
    "provider_repo_id" VARCHAR(64),
    "default_branch" VARCHAR(255),
    "ordinal" INTEGER NOT NULL,
    "verification_state" "TrackedWorkspaceRepositoryVerification" NOT NULL,
    "verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracked_workspace_user_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "default_listed" BOOLEAN NOT NULL,
    "granted_by_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_user_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracked_workspace_team_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "team_id" INTEGER NOT NULL,
    "default_listed" BOOLEAN NOT NULL,
    "granted_by_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_team_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracked_workspace_preferences" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "preference" "TrackedWorkspaceListingPreference" NOT NULL DEFAULT 'FOLLOW_DEFAULTS',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_instances" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "actor_user_id" INTEGER NOT NULL,
    "device_id" UUID NOT NULL,
    "installation_generation" INTEGER NOT NULL,
    "binding_generation" INTEGER NOT NULL,
    "local_workspace_id" VARCHAR(128) NOT NULL,
    "location" "TrackedWorkspaceLocation" NOT NULL,
    "state" "WorkspaceInstanceState" NOT NULL DEFAULT 'CLAIMED',
    "ready_at" TIMESTAMP(3),
    "detached_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_instances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_operations" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "actor_user_id" INTEGER NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "instance_id" INTEGER,
    "type" "WorkspaceOperationType" NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_digest" CHAR(64) NOT NULL,
    "fencing_generation" INTEGER NOT NULL,
    "state" "WorkspaceOperationState" NOT NULL DEFAULT 'PENDING',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "error_code" VARCHAR(64),
    "lease_expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_audit_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER,
    "tracked_workspace_id" INTEGER NOT NULL,
    "actor_user_id" INTEGER,
    "event_type" "WorkspaceAuditEventType" NOT NULL,
    "changed_fields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "correlation_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracked_workspace_links" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "personal_tracked_workspace_id" INTEGER NOT NULL,
    "organization_tracked_workspace_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "decision" "TrackedWorkspaceLinkDecision" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspaces_external_id_key" ON "tracked_workspaces"("external_id");

-- CreateIndex
CREATE INDEX "tracked_workspaces_owner_organization_id_state_updated_at_idx" ON "tracked_workspaces"("owner_organization_id", "state", "updated_at");

-- CreateIndex
CREATE INDEX "tracked_workspaces_owner_user_id_state_updated_at_idx" ON "tracked_workspaces"("owner_user_id", "state", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspaces_id_owner_organization_id_key" ON "tracked_workspaces"("id", "owner_organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspaces_id_location_key" ON "tracked_workspaces"("id", "location");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspaces_id_owner_user_id_key" ON "tracked_workspaces"("id", "owner_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspaces_owner_user_id_personal_catalog_id_key" ON "tracked_workspaces"("owner_user_id", "personal_catalog_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_repositories_tracked_workspace_id_ordinal_key" ON "tracked_workspace_repositories"("tracked_workspace_id", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_repositories_provider_provider_repo_id_tr_key" ON "tracked_workspace_repositories"("provider", "provider_repo_id", "tracked_workspace_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_user_grants_organization_id_user_id_idx" ON "tracked_workspace_user_grants"("organization_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_user_grants_external_id_key" ON "tracked_workspace_user_grants"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_user_grants_tracked_workspace_id_user_id_key" ON "tracked_workspace_user_grants"("tracked_workspace_id", "user_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_team_grants_organization_id_team_id_idx" ON "tracked_workspace_team_grants"("organization_id", "team_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_team_grants_external_id_key" ON "tracked_workspace_team_grants"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_team_grants_tracked_workspace_id_team_id_key" ON "tracked_workspace_team_grants"("tracked_workspace_id", "team_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_preferences_user_id_idx" ON "tracked_workspace_preferences"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_preferences_external_id_key" ON "tracked_workspace_preferences"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_preferences_tracked_workspace_id_user_id_key" ON "tracked_workspace_preferences"("tracked_workspace_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_instances_external_id_key" ON "workspace_instances"("external_id");

-- CreateIndex
CREATE INDEX "workspace_instances_actor_user_id_state_idx" ON "workspace_instances"("actor_user_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_instances_tracked_workspace_id_actor_user_id_devi_key" ON "workspace_instances"("tracked_workspace_id", "actor_user_id", "device_id", "installation_generation");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_instances_actor_user_id_device_id_installation_ge_key" ON "workspace_instances"("actor_user_id", "device_id", "installation_generation", "local_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_instances_id_tracked_workspace_id_actor_user_id_key" ON "workspace_instances"("id", "tracked_workspace_id", "actor_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_operations_external_id_key" ON "workspace_operations"("external_id");

-- CreateIndex
CREATE INDEX "workspace_operations_tracked_workspace_id_state_idx" ON "workspace_operations"("tracked_workspace_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_operations_actor_user_id_idempotency_key_key" ON "workspace_operations"("actor_user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "workspace_audit_events_tracked_workspace_id_created_at_idx" ON "workspace_audit_events"("tracked_workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "workspace_audit_events_organization_id_created_at_idx" ON "workspace_audit_events"("organization_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_links_external_id_key" ON "tracked_workspace_links"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_links_user_id_personal_tracked_workspace__key" ON "tracked_workspace_links"("user_id", "personal_tracked_workspace_id", "organization_tracked_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_teams_id_organization_id_key" ON "organization_teams"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_repositories_external_id_key" ON "tracked_workspace_repositories"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_audit_events_external_id_key" ON "workspace_audit_events"("external_id");

-- AddForeignKey
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_repositories" ADD CONSTRAINT "tracked_workspace_repositories_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_user_grants" ADD CONSTRAINT "tracked_workspace_user_grants_tracked_workspace_id_organiz_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_user_grants" ADD CONSTRAINT "tracked_workspace_user_grants_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_user_grants" ADD CONSTRAINT "tracked_workspace_user_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_team_grants" ADD CONSTRAINT "tracked_workspace_team_grants_tracked_workspace_id_organiz_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_team_grants" ADD CONSTRAINT "tracked_workspace_team_grants_team_id_organization_id_fkey" FOREIGN KEY ("team_id", "organization_id") REFERENCES "organization_teams"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_team_grants" ADD CONSTRAINT "tracked_workspace_team_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_preferences" ADD CONSTRAINT "tracked_workspace_preferences_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_preferences" ADD CONSTRAINT "tracked_workspace_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_instances" ADD CONSTRAINT "workspace_instances_tracked_workspace_id_location_fkey" FOREIGN KEY ("tracked_workspace_id", "location") REFERENCES "tracked_workspaces"("id", "location") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_instances" ADD CONSTRAINT "workspace_instances_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_operations" ADD CONSTRAINT "workspace_operations_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_operations" ADD CONSTRAINT "workspace_operations_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_operations" ADD CONSTRAINT "workspace_operations_instance_id_tracked_workspace_id_acto_fkey" FOREIGN KEY ("instance_id", "tracked_workspace_id", "actor_user_id") REFERENCES "workspace_instances"("id", "tracked_workspace_id", "actor_user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_audit_events" ADD CONSTRAINT "workspace_audit_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_audit_events" ADD CONSTRAINT "workspace_audit_events_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id") REFERENCES "tracked_workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_audit_events" ADD CONSTRAINT "workspace_audit_events_tracked_workspace_id_organization_i_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_audit_events" ADD CONSTRAINT "workspace_audit_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_links" ADD CONSTRAINT "tracked_workspace_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_links" ADD CONSTRAINT "tracked_workspace_links_personal_tracked_workspace_id_user_fkey" FOREIGN KEY ("personal_tracked_workspace_id", "user_id") REFERENCES "tracked_workspaces"("id", "owner_user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_links" ADD CONSTRAINT "tracked_workspace_links_organization_tracked_workspace_id__fkey" FOREIGN KEY ("organization_tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one owner column, matching owner_type, and the Personal catalog
-- identity exactly when the owner is a user (Prisma cannot express this).
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_owner_check" CHECK (
  ("owner_type" = 'USER' AND "owner_user_id" IS NOT NULL AND "owner_organization_id" IS NULL AND "personal_catalog_id" IS NOT NULL) OR
  ("owner_type" = 'ORGANIZATION' AND "owner_organization_id" IS NOT NULL AND "owner_user_id" IS NULL AND "personal_catalog_id" IS NULL)
);
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_revision_check" CHECK ("revision" >= 1);
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_authorization_version_check" CHECK ("authorization_version" >= 1);
ALTER TABLE "tracked_workspaces" ADD CONSTRAINT "tracked_workspaces_policy_version_check" CHECK ("policy_version" >= 1);
ALTER TABLE "tracked_workspace_repositories" ADD CONSTRAINT "tracked_workspace_repositories_ordinal_check" CHECK ("ordinal" >= 0);
ALTER TABLE "tracked_workspace_preferences" ADD CONSTRAINT "tracked_workspace_preferences_revision_check" CHECK ("revision" >= 1);
ALTER TABLE "workspace_instances" ADD CONSTRAINT "workspace_instances_generations_check" CHECK ("installation_generation" >= 0 AND "binding_generation" >= 0);
ALTER TABLE "workspace_operations" ADD CONSTRAINT "workspace_operations_fencing_generation_check" CHECK ("fencing_generation" >= 0);
ALTER TABLE "workspace_operations" ADD CONSTRAINT "workspace_operations_revision_check" CHECK ("revision" >= 1);
-- Audit rows name fields, never values: only the closed field vocabulary.
ALTER TABLE "workspace_audit_events" ADD CONSTRAINT "workspace_audit_events_changed_fields_check" CHECK (
  "changed_fields" <@ ARRAY['name', 'description', 'repositories', 'grants', 'state', 'preference', 'instance']::TEXT[]
);

-- An audit event names its target's owner organization exactly: NULL for a
-- Personal definition, the owner for an organization definition. The
-- composite FK cannot require this on its own (MATCH SIMPLE skips NULLs).
CREATE OR REPLACE FUNCTION workspace_audit_events_enforce_owner()
RETURNS TRIGGER AS $$
DECLARE
  target_owner_organization_id INTEGER;
BEGIN
  SELECT "owner_organization_id" INTO target_owner_organization_id
    FROM "tracked_workspaces" WHERE "id" = NEW."tracked_workspace_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace_audit_events target % does not exist', NEW."tracked_workspace_id"
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW."organization_id" IS DISTINCT FROM target_owner_organization_id THEN
    RAISE EXCEPTION 'workspace_audit_events organization attribution must match the target owner'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'workspace_audit_events_owner_attribution_check';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "workspace_audit_events_enforce_owner" ON "workspace_audit_events";
CREATE TRIGGER "workspace_audit_events_enforce_owner"
  BEFORE INSERT OR UPDATE ON "workspace_audit_events"
  FOR EACH ROW EXECUTE FUNCTION workspace_audit_events_enforce_owner();
