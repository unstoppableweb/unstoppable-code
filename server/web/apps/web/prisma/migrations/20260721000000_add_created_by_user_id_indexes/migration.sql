-- ---------------------------------------------------------------------------
-- Index the `created_by_user_id` FK on the ingest tables probed by
-- `hasIngestActivity` (src/lib/telemetry/telemetry-rollup.ts), which gates the
-- dashboard Overview panel and Download card.
--
-- That helper runs on every load of `/` for every signed-in user and probes
-- `worktree`, `transcript_turns`, `pipeline_runs`, and `plans` by
-- `created_by_user_id`. Only `worktrees` had a supporting index (via
-- `@@unique([createdByUserId, clientLocalId])`); Postgres does not auto-index
-- FK columns, so the other three probes fell through to sequential scans for
-- any user without a worktree row (the never-installed audience this feature
-- targets) — the largest of them being `transcript_turns`. These indexes make
-- every probe an indexed `LIMIT 1` lookup.
--
-- Built with plain `CREATE INDEX` (not `CONCURRENTLY`), matching every other
-- index-adding migration in this repo: `prisma migrate deploy` wraps each
-- migration in a transaction and `CREATE INDEX CONCURRENTLY` cannot run inside
-- one. The build takes a lock that blocks writes to each table for its
-- duration; that window is negligible here because the telemetry-ingest tables
-- are young (ingest shipped ~1 month ago) and still small. If these tables grow
-- large enough that the build lock stalls ingest, re-introduce these indexes via
-- a dedicated non-transactional `CONCURRENTLY` migration.
-- ---------------------------------------------------------------------------

-- CreateIndex
CREATE INDEX "transcript_turns_created_by_user_id_idx" ON "transcript_turns"("created_by_user_id");

-- CreateIndex
CREATE INDEX "plans_created_by_user_id_idx" ON "plans"("created_by_user_id");

-- CreateIndex
CREATE INDEX "pipeline_runs_created_by_user_id_idx" ON "pipeline_runs"("created_by_user_id");
