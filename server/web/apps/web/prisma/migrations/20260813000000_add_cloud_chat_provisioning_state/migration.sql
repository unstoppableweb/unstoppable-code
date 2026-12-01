-- ---------------------------------------------------------------------------
-- Provisioning saga state and fresh-sandbox reservation for cloud chats
-- (REG-2797, REG-2785).
--
-- `cloud_chats` rows are now INSERTed as PENDING to claim their `external_id`
-- BEFORE any Core resource is provisioned, and settled to READY once Core has
-- minted the agent session. A run that dies after the claim leaves PENDING (or
-- FAILED) behind; `reconcileProvisioningStragglers` adopts or retires those.
--
-- `DEFAULT 'READY'` is what makes this a pure additive migration: every row that
-- already exists was provisioned by the old inline path and is, by definition,
-- settled. No backfill, no reconciliation step for teammates — applying this on
-- a database that is already ahead is a `_prisma_migrations` no-op.
--
-- The workspace-owns-sandbox columns ride in this same migration rather than a
-- new dated one because the cloud_* migrations on this branch are hand-authored
-- and squashed and have not run in a shared environment (PR #2320 pre-merge
-- checklist; re-verified against `develop` at authoring time).
--
-- `cloud_workspaces.sandbox_minted_at` carries two jobs that are really one
-- fact: WHEN this workspace claimed its sandbox mint. It is the compare-and-set
-- token that lets exactly one of several concurrent first chats provision (with
-- a one-minute staleness window, so a claim whose holder died cannot wedge the
-- workspace forever), and it is the clock the per-user sandbox budget windows
-- over. Nullable with no default, so it is purely additive: NULL reads as
-- "never tried to mint", which is true of every workspace that predates it.
--
-- It replaces `cloud_chats.reserved_fresh_sandbox{,_at}`, which had to count a
-- reservation per CHAT because whether a create minted was decided later: a
-- sibling's sandbox only bound once its donor session was READY. A workspace now
-- mints at most once, ever, so the reservation, its winner election, and its
-- release have no subject left and are dropped along with the columns.
--
-- `cloud_accounts.core_sandbox_template_id` is the account's ONE Core sandbox
-- template, the recipe every workspace sandbox is cut from. `NOT NULL DEFAULT
-- ''` matches the two Core ids beside it: blank is the unprovisioned state. It
-- is deliberately NOT part of the account's settled predicate, so accounts that
-- settled before this column existed stay settled and are backfilled lazily by
-- adopt-or-create on their next chat.
--
-- Neither column is indexed. `sandbox_minted_at` is read per user through the
-- `account_id` relation filter, which `cloud_workspaces_account_id_created_at_idx`
-- already serves over a handful of rows; a leading `sandbox_minted_at` index
-- would be global across all users and strictly worse.
-- `core_sandbox_template_id` is only ever projected and CASed on a row already
-- located by `id` or the `user_id` unique index.
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `datastream_publication` uses explicit per-table column lists and none of
-- `cloud_chats`, `cloud_workspaces`, or `cloud_accounts` is a member of it (see
-- the section comment above `model CloudAccount` in schema.prisma). Adding a
-- column to an UNPUBLISHED table changes no publication membership and no
-- column list, so no `apps/web/manual-migrations/` change is required.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "CloudProvisioningState" AS ENUM ('PENDING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "provisioning_state" "CloudProvisioningState" NOT NULL DEFAULT 'READY';

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN     "sandbox_minted_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "cloud_accounts" ADD COLUMN     "core_sandbox_template_id" TEXT NOT NULL DEFAULT '';

-- CreateIndex
-- Partial on purpose. Unsettled rows are a vanishing fraction of the table (they
-- live minutes), so indexing the settled majority would cost writes on every
-- chat to serve a scan that never reads them. Prisma's `@@index` cannot express
-- the predicate, so it is hand-authored here; the declaration in schema.prisma
-- carries the matching name and column list, so `migrate diff` sees no drift.
--
-- The reconciler's only query, VERBATIM as shipped
-- (`reconcileProvisioningStragglers` in `src/lib/cloud/cloud-service.ts`), is:
--
--   WHERE c."provisioning_state" IN ('PENDING', 'FAILED')
--     AND c."archived_at" IS NULL
--     AND c."created_at" < $1
--
-- `IN (…)` with the states spelled as LITERALS, not `<> 'READY'` and not a bound
-- parameter. Postgres proves this implies the predicate below and uses the index;
-- it cannot prove the same for `provisioning_state <> CAST($1::text AS
-- "CloudProvisioningState")`, which is what a Prisma `not`/`in` filter renders,
-- and silently seq-scans instead (50k rows: 3.0 ms vs 0.035 ms). If you change
-- either side, re-EXPLAIN — do not "align" the code to this comment or vice
-- versa without checking the plan.
CREATE INDEX "cloud_chats_provisioning_state_idx" ON "cloud_chats"("provisioning_state")
    WHERE "provisioning_state" <> 'READY';
