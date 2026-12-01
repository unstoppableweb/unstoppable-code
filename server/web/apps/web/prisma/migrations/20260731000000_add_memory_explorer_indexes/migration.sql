-- CreateIndex
-- The memory explorer's fact list, graph link scan, and keyset pagination all
-- order/filter by created_at within one organization; the only org-leading
-- index (organization_id, expired_at, invalid_at) cannot serve that order, so
-- those reads sorted the whole org's facts on every page.
--
-- Datastream: an added index changes no published column, so the
-- `datastream_publication` column list and the destination schema are
-- unaffected.
CREATE INDEX "memory_facts_organization_id_created_at_idx" ON "memory_facts"("organization_id", "created_at");

-- CreateIndex
-- Supersession chains walk invalidated_by_id backward (find the facts a given
-- fact invalidated); without this index each recursive step scanned the table.
CREATE INDEX "memory_facts_invalidated_by_id_idx" ON "memory_facts"("invalidated_by_id");

-- CreateIndex
-- The memory explorer ops view lists an organization's ingest jobs ordered by
-- created_at desc, id desc; existing indexes lead with status or worktree_id.
CREATE INDEX "memory_ingest_jobs_organization_id_created_at_idx" ON "memory_ingest_jobs"("organization_id", "created_at");
