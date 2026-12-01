-- Repository-backed cloud projects (REG-3021). Additive only: existing
-- cloud_workspaces rows default to execution_kind COWORK and template revision
-- 0, every other new workspace column is nullable, and no row is rewritten.
-- cloud_workspace_repositories and cloud_repository_creation_attempts are
-- operational provisioning/lease state with no credential column; like the
-- other cloud_* tables (cloud_workspaces included) they intentionally remain
-- outside datastream_publication and the external Datastream configuration, so
-- no manual publication migration is required.

-- CreateEnum
CREATE TYPE "CloudWorkspaceExecutionKind" AS ENUM ('COWORK', 'REPOSITORY');

-- CreateEnum
CREATE TYPE "CloudWorkspaceRepositoryProvisioningState" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "CloudRepositoryCreationPhase" AS ENUM ('ADMITTED', 'CREATE_DISPATCHED', 'IDENTITY_RESOLVED', 'WORKSPACE_CREATED', 'COMPLETE', 'CREATE_UNCERTAIN');

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN     "core_sandbox_template_id" UUID,
ADD COLUMN     "execution_kind" "CloudWorkspaceExecutionKind" NOT NULL DEFAULT 'COWORK',
ADD COLUMN     "manifest_commit_sha" VARCHAR(64),
ADD COLUMN     "manifest_hash" VARCHAR(64),
ADD COLUMN     "repository_manifest_snapshot" JSONB,
ADD COLUMN     "repository_provisioning_error_code" VARCHAR(64),
ADD COLUMN     "repository_provisioning_state" "CloudWorkspaceRepositoryProvisioningState",
ADD COLUMN     "sandbox_template_revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "cloud_workspace_repositories" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "cloud_workspace_id" INTEGER NOT NULL,
    "provider" "TrackedWorkspaceRepositoryProvider" NOT NULL,
    "host" VARCHAR(255) NOT NULL,
    "owner_login" VARCHAR(255) NOT NULL,
    "repo_name" VARCHAR(255) NOT NULL,
    "provider_repo_id" VARCHAR(64) NOT NULL,
    "default_branch" VARCHAR(255) NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "verification_state" "TrackedWorkspaceRepositoryVerification" NOT NULL,
    "verified_at" TIMESTAMP(3) NOT NULL,
    "description" VARCHAR(1024),
    "visibility" "TrackedWorkspaceRepositoryVisibility",
    "provider_updated_at" TIMESTAMP(3),
    "installation_id" VARCHAR(32) NOT NULL,
    "core_project_source_id" UUID NOT NULL,
    "subdirectory_name" VARCHAR(255) NOT NULL,
    "core_project_id" UUID,
    "core_mount_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_workspace_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_repository_creation_attempts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "request_fingerprint" VARCHAR(64) NOT NULL,
    "validated_request" JSONB NOT NULL,
    "github_account_id" VARCHAR(64) NOT NULL,
    "phase" "CloudRepositoryCreationPhase" NOT NULL DEFAULT 'ADMITTED',
    "provider_repo_id" VARCHAR(64),
    "resolved_identity" JSONB,
    "cloud_workspace_id" INTEGER,
    "error_code" VARCHAR(64),
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMP(3),
    "authorization_generation" INTEGER,
    "dispatch_lease_token" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_repository_creation_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspace_repositories_external_id_key" ON "cloud_workspace_repositories"("external_id");

-- CreateIndex
CREATE INDEX "cloud_workspace_repositories_host_provider_repo_id_idx" ON "cloud_workspace_repositories"("host", "provider_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspace_repositories_workspace_path_key" ON "cloud_workspace_repositories"("cloud_workspace_id", "subdirectory_name");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspace_repositories_workspace_repo_key" ON "cloud_workspace_repositories"("cloud_workspace_id", "host", "provider_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspace_repositories_workspace_ordinal_key" ON "cloud_workspace_repositories"("cloud_workspace_id", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_repository_creation_attempts_external_id_key" ON "cloud_repository_creation_attempts"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_repository_creation_attempts_cloud_workspace_id_key" ON "cloud_repository_creation_attempts"("cloud_workspace_id");

-- CreateIndex
CREATE INDEX "cloud_repository_creation_attempts_user_id_idx" ON "cloud_repository_creation_attempts"("user_id");

-- AddForeignKey
ALTER TABLE "cloud_workspace_repositories" ADD CONSTRAINT "cloud_workspace_repositories_cloud_workspace_id_fkey" FOREIGN KEY ("cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_repository_creation_attempts" ADD CONSTRAINT "cloud_repository_creation_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_repository_creation_attempts" ADD CONSTRAINT "cloud_repository_creation_attempts_cloud_workspace_id_fkey" FOREIGN KEY ("cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;
