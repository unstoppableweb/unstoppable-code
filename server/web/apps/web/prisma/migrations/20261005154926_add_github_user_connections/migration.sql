-- Token-free "GitHub for cloud" connection storage (REG-3020). The user's
-- GitHub credential stays only in Better Auth `accounts`; neither table holds a
-- token or ciphertext. Both tables are operational consent/fence state and
-- intentionally remain outside datastream_publication and external Datastream
-- configuration. No existing published table's columns change (the User
-- back-relation is Prisma-only), so no manual publication migration is required.

-- CreateEnum
CREATE TYPE "GitHubUserConnectionStatus" AS ENUM ('DISCONNECTED', 'NEEDS_REAUTH', 'ACTIVE');

-- CreateEnum
CREATE TYPE "GitHubUserInstallationTargetStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'REMOVED');

-- CreateEnum
CREATE TYPE "GitHubInstallationAccountType" AS ENUM ('USER', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "GitHubInstallationRepositorySelection" AS ENUM ('ALL', 'SELECTED');

-- CreateTable
CREATE TABLE "github_user_connections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" INTEGER NOT NULL,
    "status" "GitHubUserConnectionStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "github_account_id" VARCHAR(32),
    "github_login" VARCHAR(255),
    "permissions_version" INTEGER NOT NULL DEFAULT 0,
    "verified_at" TIMESTAMP(3),
    "reauth_reason" VARCHAR(255),
    "generation" INTEGER NOT NULL DEFAULT 0,
    "verified_generation" INTEGER,
    "pending_install_nonce_hash" VARCHAR(128),
    "pending_install_expires_at" TIMESTAMP(3),

    CONSTRAINT "github_user_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_user_installation_targets" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connection_id" INTEGER NOT NULL,
    "installation_id" VARCHAR(32) NOT NULL,
    "account_id" VARCHAR(32) NOT NULL,
    "account_login" VARCHAR(255) NOT NULL,
    "account_type" "GitHubInstallationAccountType" NOT NULL,
    "repository_selection" "GitHubInstallationRepositorySelection" NOT NULL,
    "status" "GitHubUserInstallationTargetStatus" NOT NULL,
    "permissions_approved" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMP(3) NOT NULL,
    "verification_generation" INTEGER NOT NULL,
    "core_project_source_id" UUID,
    "adopted_at" TIMESTAMP(3),
    "adopt_error_code" VARCHAR(64),

    CONSTRAINT "github_user_installation_targets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_user_connections_external_id_key" ON "github_user_connections"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_user_connections_user_id_key" ON "github_user_connections"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_user_installation_targets_external_id_key" ON "github_user_installation_targets"("external_id");

-- CreateIndex
CREATE INDEX "github_user_installation_targets_installation_id_idx" ON "github_user_installation_targets"("installation_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_user_installation_targets_connection_installation_key" ON "github_user_installation_targets"("connection_id", "installation_id");

-- AddForeignKey
ALTER TABLE "github_user_connections" ADD CONSTRAINT "github_user_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_user_installation_targets" ADD CONSTRAINT "github_user_installation_targets_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "github_user_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
