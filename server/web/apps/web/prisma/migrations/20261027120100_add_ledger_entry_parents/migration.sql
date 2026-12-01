-- These tables are intentionally excluded from `datastream_publication`. They
-- hold entry text and live authorization state (which organization can read a
-- scope right now), and analytics must not keep a copy after access ends. No
-- manual publication migration or Datastream configuration change is needed.

-- AlterTable
ALTER TABLE "ledger_entries" ADD COLUMN "parent_entry_external_id" UUID;

-- CreateTable
CREATE TABLE "ledger_entry_roots" (
    "id" BIGSERIAL NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "entry_id" INTEGER NOT NULL,
    "root_entry_external_id" UUID NOT NULL,
    "from_version_id" BIGINT NOT NULL,
    "to_version_id" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entry_roots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ledger_entries_scope_id_parent_entry_external_id_idx" ON "ledger_entries"("scope_id", "parent_entry_external_id");

-- CreateIndex
CREATE INDEX "ledger_entry_roots_scope_root_from_version_idx" ON "ledger_entry_roots"("scope_id", "root_entry_external_id", "from_version_id");

-- CreateIndex
CREATE INDEX "ledger_entry_roots_entry_id_idx" ON "ledger_entry_roots"("entry_id");

-- AddForeignKey
ALTER TABLE "ledger_entry_roots" ADD CONSTRAINT "ledger_entry_roots_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "ledger_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry_roots" ADD CONSTRAINT "ledger_entry_roots_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "ledger_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill a self-root interval for each existing entry, beginning at its
-- earliest accepted version. The NOT NULL constraint rejects any entry that
-- violates the existing entry-has-version invariant.
INSERT INTO "ledger_entry_roots" (
    "scope_id",
    "entry_id",
    "root_entry_external_id",
    "from_version_id"
)
SELECT
    "ledger_entries"."scope_id",
    "ledger_entries"."id",
    "ledger_entries"."external_id",
    (
        SELECT MIN("ledger_entry_versions"."id")
        FROM "ledger_entry_versions"
        WHERE "ledger_entry_versions"."entry_id" = "ledger_entries"."id"
          AND "ledger_entry_versions"."scope_id" = "ledger_entries"."scope_id"
    )
FROM "ledger_entries";
