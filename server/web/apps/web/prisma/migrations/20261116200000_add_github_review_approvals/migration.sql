-- Packaged code reviews post as the GitHub App, with optional App approval.
-- `github_review_approval_policies` holds one approval policy per owner (an
-- organization or a person; exactly one is set) and
-- `github_review_publications` one row per review the App published or tried
-- to, keyed by requester and the SHA-256 of the idempotency key. Both are
-- operational state, not published to Datastream. Creates tables and enums
-- only.

-- CreateEnum
CREATE TYPE "GitHubReviewApprovalRepoScope" AS ENUM ('ALL', 'SELECTED');

-- CreateEnum
CREATE TYPE "GitHubReviewPublicationState" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "GitHubReviewPublicationEvent" AS ENUM ('COMMENT', 'APPROVE');

-- CreateTable
CREATE TABLE "github_review_approval_policies" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER,
    "user_id" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "min_score" INTEGER NOT NULL DEFAULT 8,
    "repo_scope" "GitHubReviewApprovalRepoScope" NOT NULL DEFAULT 'ALL',
    "repositories" JSONB NOT NULL DEFAULT '[]',
    "bound_github_account" VARCHAR(64) NOT NULL,
    "updated_by_user_id" INTEGER NOT NULL,

    CONSTRAINT "github_review_approval_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_review_publications" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requested_by_user_id" INTEGER NOT NULL,
    "idempotency_key_hash" CHAR(64) NOT NULL,
    "state" "GitHubReviewPublicationState" NOT NULL,
    "organization_id" INTEGER,
    "user_id" INTEGER,
    "installation_id" VARCHAR(32) NOT NULL,
    "repo_id" VARCHAR(32) NOT NULL,
    "repo_owner" VARCHAR(100) NOT NULL,
    "repo_name" VARCHAR(100) NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "review_id" VARCHAR(32),
    "review_url" VARCHAR(2048),
    "event" "GitHubReviewPublicationEvent",
    "reviewed_head" VARCHAR(64),
    "approval_reason" VARCHAR(64),
    "execution_ref" VARCHAR(512),
    "dismissed_at" TIMESTAMP(3),
    "result" JSONB,

    CONSTRAINT "github_review_publications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_review_approval_policies_external_id_key" ON "github_review_approval_policies"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_review_approval_policies_organization_id_key" ON "github_review_approval_policies"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_review_approval_policies_user_id_key" ON "github_review_approval_policies"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_review_publications_external_id_key" ON "github_review_publications"("external_id");

-- CreateIndex
CREATE INDEX "github_review_publications_installation_id_repo_id_pr_numbe_idx" ON "github_review_publications"("installation_id", "repo_id", "pr_number");

-- CreateIndex
CREATE INDEX "github_review_publications_execution_ref_idx" ON "github_review_publications"("execution_ref");

-- CreateIndex
CREATE UNIQUE INDEX "github_review_publications_requester_key_key" ON "github_review_publications"("requested_by_user_id", "idempotency_key_hash");

-- AddForeignKey
ALTER TABLE "github_review_approval_policies" ADD CONSTRAINT "github_review_approval_policies_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_review_approval_policies" ADD CONSTRAINT "github_review_approval_policies_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_review_publications" ADD CONSTRAINT "github_review_publications_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_review_publications" ADD CONSTRAINT "github_review_publications_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_review_publications" ADD CONSTRAINT "github_review_publications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- AddCheckConstraint
ALTER TABLE "github_review_approval_policies" ADD CONSTRAINT "github_review_approval_policies_one_owner_check" CHECK (("organization_id" IS NULL) <> ("user_id" IS NULL));
