-- CAN-6215 (cloud pipelines CP-27): cloud Environments at user, organization
-- and project scope, a person's Linear API key for cloud runs, and the audit
-- of which run incarnation read which secret. Operational tables only: they
-- hold envelope ciphertext or secret names and identity fingerprints, and are
-- intentionally not published to Datastream.

-- CreateEnum
CREATE TYPE "CloudEnvironmentScopeKind" AS ENUM ('USER', 'ORGANIZATION', 'PROJECT');

-- CreateEnum
CREATE TYPE "CloudIntegrationCredentialKind" AS ENUM ('LINEAR_API_TOKEN');

-- CreateEnum
CREATE TYPE "WebCoreExecutionSecretSource" AS ENUM ('ENVIRONMENT', 'LINEAR');

-- CreateTable
CREATE TABLE "cloud_environments" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope_kind" "CloudEnvironmentScopeKind" NOT NULL,
    "scope_key" VARCHAR(128) NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "cloud_workspace_id" INTEGER,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "variables_enc" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL,
    "variable_count" INTEGER NOT NULL,
    "secret_count" INTEGER NOT NULL,
    "updated_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_integration_credentials" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "kind" "CloudIntegrationCredentialKind" NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "key_version" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_integration_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "web_core_execution_secret_reads" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "credential_id" UUID NOT NULL,
    "grant_id" UUID NOT NULL,
    "audience_operation" VARCHAR(128) NOT NULL,
    "audience_key" VARCHAR(512) NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "fingerprint" VARCHAR(71) NOT NULL,
    "source" "WebCoreExecutionSecretSource" NOT NULL,
    "scope_key" VARCHAR(128),
    "read_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_execution_secret_reads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_environments_external_id_key" ON "cloud_environments"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_environments_scope_key_key" ON "cloud_environments"("scope_key");

-- CreateIndex
CREATE INDEX "cloud_environments_user_id_idx" ON "cloud_environments"("user_id");

-- CreateIndex
CREATE INDEX "cloud_environments_organization_id_idx" ON "cloud_environments"("organization_id");

-- CreateIndex
CREATE INDEX "cloud_environments_cloud_workspace_id_idx" ON "cloud_environments"("cloud_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_integration_credentials_external_id_key" ON "cloud_integration_credentials"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_integration_credentials_user_id_kind_key" ON "cloud_integration_credentials"("user_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_execution_secret_reads_external_id_key" ON "web_core_execution_secret_reads"("external_id");

-- CreateIndex
CREATE INDEX "web_core_execution_secret_reads_delegation_id_lease_epoch_idx" ON "web_core_execution_secret_reads"("delegation_id", "lease_epoch");

-- AddForeignKey
ALTER TABLE "cloud_environments" ADD CONSTRAINT "cloud_environments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_environments" ADD CONSTRAINT "cloud_environments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_environments" ADD CONSTRAINT "cloud_environments_cloud_workspace_id_fkey" FOREIGN KEY ("cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_integration_credentials" ADD CONSTRAINT "cloud_integration_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "web_core_execution_secret_reads" ADD CONSTRAINT "web_core_execution_secret_reads_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: Prisma cannot express these.

-- Exactly the owner column of the scope kind is set.
ALTER TABLE "cloud_environments"
  ADD CONSTRAINT "cloud_environments_scope_owner" CHECK (
    ("scope_kind" = 'USER' AND "user_id" IS NOT NULL AND "organization_id" IS NULL AND "cloud_workspace_id" IS NULL)
    OR ("scope_kind" = 'ORGANIZATION' AND "organization_id" IS NOT NULL AND "user_id" IS NULL AND "cloud_workspace_id" IS NULL)
    OR ("scope_kind" = 'PROJECT' AND "cloud_workspace_id" IS NOT NULL AND "user_id" IS NULL AND "organization_id" IS NULL)
  ),
  ADD CONSTRAINT "cloud_environments_revision_nonnegative" CHECK ("revision" >= 0);

-- An audit row keeps an identity fingerprint, never a value.
ALTER TABLE "web_core_execution_secret_reads"
  ADD CONSTRAINT "web_core_execution_secret_reads_fingerprint_shape"
  CHECK ("fingerprint" ~ '^sha256:[0-9a-f]{64}$');
