-- Add repository (Task 5): the combine journal (the move receipt), the
-- worktree's barrier and effective spec, and each worktree repository's own
-- retained layout. Operational state: none of these tables is in the
-- Datastream publication.

-- CreateEnum
CREATE TYPE "CloudWorktreeCombinePhase" AS ENUM ('CLAIMED', 'DESTINATION_READY', 'FENCED', 'MATERIALIZING', 'VERIFIED', 'PUBLISHED', 'FINALIZED', 'CANCELLING', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CloudWorktreeCombineDecision" AS ENUM ('COMMIT', 'CANCEL');

-- AlterTable
ALTER TABLE "cloud_worktree_repositories" ADD COLUMN     "mount_path" VARCHAR(255),
ADD COLUMN     "ordinal" INTEGER;

-- Backfill: every existing worktree keeps the layout its project rows give it
-- today, so readers of the worktree's own columns see no change.
UPDATE "cloud_worktree_repositories" AS wr
SET "mount_path" = r."subdirectory_name", "ordinal" = r."ordinal"
FROM "cloud_workspace_repositories" AS r
WHERE r."id" = wr."cloud_workspace_repository_id";

-- AlterTable
ALTER TABLE "cloud_worktrees" ADD COLUMN     "active_combine_id" INTEGER,
ADD COLUMN     "effective_spec" JSONB,
ADD COLUMN     "effective_spec_hash" VARCHAR(64);

-- CreateTable
CREATE TABLE "cloud_worktree_combines" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "account_id" INTEGER NOT NULL,
    "worktree_id" INTEGER NOT NULL,
    "source_workspace_id" INTEGER,
    "source_workspace_external_id" UUID NOT NULL,
    "destination_workspace_id" INTEGER,
    "destination_workspace_external_id" UUID,
    "created_destination" BOOLEAN NOT NULL DEFAULT false,
    "destination_compatibility_key" VARCHAR(64),
    "request_fingerprint" VARCHAR(64) NOT NULL,
    "validated_request" JSONB NOT NULL,
    "expected_revision" INTEGER NOT NULL,
    "fenced_lifecycle_revision" INTEGER NOT NULL,
    "plan" JSONB,
    "plan_hash" VARCHAR(64),
    "phase" "CloudWorktreeCombinePhase" NOT NULL DEFAULT 'CLAIMED',
    "decision" "CloudWorktreeCombineDecision",
    "decided_at" TIMESTAMP(3),
    "commit_secret" VARCHAR(43),
    "cancel_secret" VARCHAR(43),
    "commit_digest" VARCHAR(43) NOT NULL,
    "cancel_digest" VARCHAR(43) NOT NULL,
    "core_operation_id" UUID,
    "core_claim_dispatched_at" TIMESTAMP(3),
    "progress" JSONB,
    "moved_chat_external_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "error_code" VARCHAR(64),
    "next_attempt_at" TIMESTAMP(3),
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMP(3),
    "authorization_generation" INTEGER,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "committed_at" TIMESTAMP(3),
    "finalized_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_worktree_combines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktree_combines_external_id_key" ON "cloud_worktree_combines"("external_id");

-- CreateIndex
CREATE INDEX "cloud_worktree_combines_account_id_idx" ON "cloud_worktree_combines"("account_id");

-- CreateIndex
CREATE INDEX "cloud_worktree_combines_worktree_id_created_at_idx" ON "cloud_worktree_combines"("worktree_id", "created_at");

-- CreateIndex
CREATE INDEX "cloud_worktree_combines_source_workspace_id_idx" ON "cloud_worktree_combines"("source_workspace_id");

-- CreateIndex
CREATE INDEX "cloud_worktree_combines_destination_workspace_id_idx" ON "cloud_worktree_combines"("destination_workspace_id");

-- CreateIndex
CREATE INDEX "cloud_worktree_combines_phase_next_attempt_at_idx" ON "cloud_worktree_combines"("phase", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_worktrees_active_combine_id_key" ON "cloud_worktrees"("active_combine_id");

-- AddForeignKey
ALTER TABLE "cloud_worktrees" ADD CONSTRAINT "cloud_worktrees_active_combine_id_fkey" FOREIGN KEY ("active_combine_id") REFERENCES "cloud_worktree_combines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "cloud_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "cloud_worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_source_workspace_id_fkey" FOREIGN KEY ("source_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_destination_workspace_id_fkey" FOREIGN KEY ("destination_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-authored (Prisma cannot express them): the decision protocol's
-- invariants. Each phase has its decision; a decided row has its time; a
-- published row names its destination; a COMMIT never keeps the cancel secret
-- and a CANCEL never keeps the commit secret, so the losing preimage cannot be
-- sent to Core.
ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_decision_check" CHECK (
  (
    "decision" IS NULL
    AND "phase" IN ('CLAIMED', 'DESTINATION_READY', 'FENCED', 'MATERIALIZING', 'VERIFIED')
  )
  OR (
    "decision" = 'COMMIT'
    AND "phase" IN ('PUBLISHED', 'FINALIZED')
    AND "cancel_secret" IS NULL
    AND "destination_workspace_external_id" IS NOT NULL
  )
  OR (
    "decision" = 'CANCEL'
    AND "phase" IN ('CANCELLING', 'CANCELLED')
    AND "commit_secret" IS NULL
  )
);

ALTER TABLE "cloud_worktree_combines" ADD CONSTRAINT "cloud_worktree_combines_decided_at_check" CHECK (
  "decision" IS NULL OR "decided_at" IS NOT NULL
);

-- Once set, the decision never changes, whatever the statement.
CREATE FUNCTION "cloud_worktree_combines_decision_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."decision" IS NOT NULL AND NEW."decision" IS DISTINCT FROM OLD."decision" THEN
    RAISE EXCEPTION 'cloud worktree combine decision is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "cloud_worktree_combines_decision_immutable"
BEFORE UPDATE ON "cloud_worktree_combines"
FOR EACH ROW EXECUTE FUNCTION "cloud_worktree_combines_decision_immutable"();
