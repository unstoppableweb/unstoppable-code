-- Global (workflow) Agent Ledger scopes (CAN-4545), step 2 of 2: the pinned
-- owner of a global scope, and the organization audience of global scopes.
--
-- Additive: one enum, two nullable columns on `ledger_scopes`, one table, and
-- constraints every existing row already satisfies (no existing scope is
-- GLOBAL, and its new owner columns are null).
--
-- `ledger_global_scope_audiences` is intentionally excluded from
-- `datastream_publication`, like the other Ledger mirror tables. Its rows are
-- live authorization state (which organization can read a global scope right
-- now, under a lease that lapses when it is not reconfirmed), and analytics
-- must not keep a copy after access ends. No manual publication migration or
-- Datastream configuration change is needed.

-- CreateEnum
CREATE TYPE "LedgerGlobalOwnerKind" AS ENUM ('PERSONAL', 'ORGANIZATION');

-- AlterTable
ALTER TABLE "ledger_scopes" ADD COLUMN     "global_owner_kind" "LedgerGlobalOwnerKind",
ADD COLUMN     "global_owner_organization_id" UUID;

-- A GLOBAL scope always has its owner, and names an organization exactly when
-- an organization owns it; no other scope has an owner. The organization ID
-- has no foreign key: deleting the organization never makes the scope
-- Personal. Hand-authored: Prisma does not model CHECK constraints.
ALTER TABLE "ledger_scopes" ADD CONSTRAINT "ledger_scopes_global_owner_check" CHECK (
    CASE
        WHEN "kind" = 'GLOBAL' THEN
            "global_owner_kind" IS NOT NULL
            AND ("global_owner_kind" = 'ORGANIZATION') = ("global_owner_organization_id" IS NOT NULL)
        ELSE
            "global_owner_kind" IS NULL
            AND "global_owner_organization_id" IS NULL
    END
);

-- CreateTable
CREATE TABLE "ledger_global_scope_audiences" (
    "id" SERIAL NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "scope_kind" "LedgerScopeKind" NOT NULL DEFAULT 'GLOBAL',
    "organization_id" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_global_scope_audiences_pkey" PRIMARY KEY ("id"),
    -- A global audience names a global scope and nothing else: the composite
    -- foreign key below carries the scope's kind, and this pins it.
    -- Hand-authored: Prisma does not model CHECK constraints.
    CONSTRAINT "ledger_global_scope_audiences_scope_kind_check" CHECK ("scope_kind" = 'GLOBAL')
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_scopes_id_kind_key" ON "ledger_scopes"("id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_global_scope_audiences_scope_id_key" ON "ledger_global_scope_audiences"("scope_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_global_scope_audiences_scope_id_scope_kind_key" ON "ledger_global_scope_audiences"("scope_id", "scope_kind");

-- CreateIndex
CREATE INDEX "ledger_global_scope_audiences_organization_id_expires_at_idx" ON "ledger_global_scope_audiences"("organization_id", "expires_at");

-- AddForeignKey
ALTER TABLE "ledger_global_scope_audiences" ADD CONSTRAINT "ledger_global_scope_audiences_scope_fkey" FOREIGN KEY ("scope_id", "scope_kind") REFERENCES "ledger_scopes"("id", "kind") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ledger_global_scope_audiences" ADD CONSTRAINT "ledger_global_scope_audiences_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Defense in depth, as `20261005120000_add_personal_organizations` gave every
-- Organization foreign key it found (`ledger_scope_audiences` included): a
-- global audience never names a Personal organization. Registration already
-- grants only a visible (non-Personal) organization. Hand-authored: Prisma
-- does not model triggers.
CREATE TRIGGER personal_dependency_organization_id BEFORE INSERT OR UPDATE ON "ledger_global_scope_audiences"
  FOR EACH ROW EXECUTE FUNCTION reject_personal_organization_dependency('organization_id');
