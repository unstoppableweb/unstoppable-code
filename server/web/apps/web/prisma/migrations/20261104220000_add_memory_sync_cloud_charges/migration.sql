-- Cloud memory consolidation charges (CAN-5187), per
-- docs/planning/2026-10-27-cloud-memory-sync/README.md section 18.1.
--
-- Additive only: one new table, `memory_sync_cloud_charges`. Each row is a
-- Cloud consolidation run's model cost owed to the AI credit ledger, keyed by
-- the ledger debit's idempotency key (`memory-sync:<run UUID>`, minted once
-- per run), with the lease grant (ID and epoch) the run held. The run
-- writes it in its commit transaction, or before it releases its lease when
-- nothing commits, and marks it settled once the ledger debit lands; the
-- consolidation pass retries unsettled rows, so a ledger outage or a worker
-- crash between the commit and the debit no longer loses the charge.
--
-- The table is intentionally excluded from `datastream_publication`, like
-- every other `memory_sync_` table: it is operational billing retry state,
-- and the ledger row it settles into is the record of the spend. No manual
-- publication migration or Datastream configuration change is needed.

-- CreateTable
CREATE TABLE "memory_sync_cloud_charges" (
    "id" SERIAL NOT NULL,
    "usage_request_id" VARCHAR(64) NOT NULL,
    "lease_id" UUID NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "memory_scope_id" INTEGER,
    "owner_user_id" INTEGER,
    "owner_organization_id" INTEGER,
    "actor_user_id" INTEGER,
    "cost_usd" DECIMAL(18,8) NOT NULL,
    "model_id" VARCHAR(256) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL,
    "last_error" VARCHAR(1024),
    "settled_at" TIMESTAMP(3),
    "dead_lettered_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_sync_cloud_charges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "memory_sync_cloud_charges_usage_request_id_key" ON "memory_sync_cloud_charges"("usage_request_id");

-- CreateIndex
CREATE INDEX "memory_sync_cloud_charges_settled_at_dead_lettered_at_next__idx" ON "memory_sync_cloud_charges"("settled_at", "dead_lettered_at", "next_attempt_at");

-- CreateIndex
CREATE INDEX "memory_sync_cloud_charges_memory_scope_id_idx" ON "memory_sync_cloud_charges"("memory_scope_id");

-- AddForeignKey
ALTER TABLE "memory_sync_cloud_charges" ADD CONSTRAINT "memory_sync_cloud_charges_memory_scope_id_fkey" FOREIGN KEY ("memory_scope_id") REFERENCES "memory_sync_scopes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row invariants the settlement relies on. Hand-authored: Prisma does not
-- model CHECK constraints.

-- A charge has exactly one payer, owes a positive cost, an actor only
-- attributes an organization's charge, a lease epoch starts at 1, and a
-- settled charge is never dead-lettered.
ALTER TABLE "memory_sync_cloud_charges" ADD CONSTRAINT "memory_sync_cloud_charges_payer_check" CHECK (
    ("owner_user_id" IS NULL) <> ("owner_organization_id" IS NULL)
    AND ("actor_user_id" IS NULL OR "owner_organization_id" IS NOT NULL)
    AND "cost_usd" > 0
    AND "lease_epoch" > 0
    AND "attempts" >= 0
    AND ("settled_at" IS NULL OR "dead_lettered_at" IS NULL)
);
