-- CreateEnum
CREATE TYPE "OrganizationGitHubConnectionStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- AlterTable
ALTER TABLE "worktree_pull_requests" ADD COLUMN "authoritative_fetched_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "organization_github_connections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER NOT NULL,
    "installation_id" INTEGER NOT NULL,
    "account_login" VARCHAR(256),
    "status" "OrganizationGitHubConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "connected_by_user_id" INTEGER NOT NULL,

    CONSTRAINT "organization_github_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_github_connections_external_id_key" ON "organization_github_connections"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_github_connections_organization_id_key" ON "organization_github_connections"("organization_id");

-- AddForeignKey
ALTER TABLE "organization_github_connections" ADD CONSTRAINT "organization_github_connections_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_github_connections" ADD CONSTRAINT "organization_github_connections_connected_by_user_id_fkey" FOREIGN KEY ("connected_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
