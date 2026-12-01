-- Deduplicate pull requests by creator, URL, and frozen owner scope.
--
-- Datastream review, 2026-09-11: worktree_pull_requests is a whole-table
-- publication in apps/web/manual-migrations/
-- init_add_datastream_publication_and_replication_support/migration.sql (no
-- explicit column list), so this additive column needs no manual publication
-- migration.
--
-- owner_scope_key is DATABASE-GENERATED (STORED) from the three owner id
-- columns, for two reasons:
--   * Rolling deploys: pre-migration web pods keep inserting without the column
--     and stay valid; there is no NOT NULL window and no backfill race.
--   * Postgres 14 treats NULLs as distinct in a unique index, so the nullable
--     owner ids cannot participate directly; COALESCE(...) of integers is
--     IMMUTABLE and therefore allowed in a generated column. The enum
--     owner_type is NOT folded into the key (enum::text is only STABLE, which
--     Postgres rejects here); it joins the unique index as its own column.
-- The application mirrors the expression in
-- apps/web/src/lib/telemetry/pull-request-owner-scope.ts and never writes the
-- column.

ALTER TABLE "worktree_pull_requests"
ADD COLUMN "owner_scope_key" VARCHAR(64) GENERATED ALWAYS AS (
  COALESCE("owner_user_id", 0)::text || ':' ||
  COALESCE("owner_organization_team_id", 0)::text || ':' ||
  COALESCE("owner_organization_id", 0)::text
) STORED;

-- Repair BEFORE deleting: the oldest row of each identity group survives, but
-- most of them carry a legacy repo_id (the worktree name) while a newer
-- duplicate carries the canonical repo from the URL. Copy repo_id/repo_name
-- from the newest canonical duplicate onto the survivor while that duplicate
-- still exists.
--
-- No temp table: Prisma's migration runner does not guarantee one session for
-- the whole script, so session state can vanish between statements.
--
-- Storage-key safety: every in-group duplicate lives on a DIFFERENT worktree_id
-- (that is what makes it a duplicate rather than a (worktree, repo, pr) hit), so
-- updating the survivor's repo_id cannot collide inside the group. The NOT
-- EXISTS guard covers the only remaining case, a row outside the group.
--
-- If the guard fires, the survivor keeps its legacy repo_id and is still
-- deduplicated and findable by URL; the ingest path (`upsertPullRequest`)
-- repairs identity only when the target storage key is free, so such a row
-- never fails an ingest. Measured on staging 2026-09-11: 0 of the 828
-- survivors needing repair are blocked by this guard.
UPDATE "worktree_pull_requests" AS kept
SET "repo_id" = repair."repo_id",
    "repo_name" = repair."repo_name"
FROM (
  SELECT DISTINCT ON (survivor."id")
         survivor."id" AS "kept_id",
         canonical."repo_id",
         canonical."repo_name"
  FROM "worktree_pull_requests" AS survivor
  JOIN "worktree_pull_requests" AS canonical
    ON canonical."created_by_user_id" = survivor."created_by_user_id"
   AND canonical."pr_url" = survivor."pr_url"
   AND canonical."owner_type" = survivor."owner_type"
   AND canonical."owner_scope_key" = survivor."owner_scope_key"
   AND canonical."id" <> survivor."id"
   AND canonical."repo_id" = split_part(survivor."pr_url", '/', 5)
  WHERE survivor."repo_id" <> split_part(survivor."pr_url", '/', 5)
    AND survivor."id" = (
      SELECT MIN(grouped."id")
      FROM "worktree_pull_requests" AS grouped
      WHERE grouped."created_by_user_id" = survivor."created_by_user_id"
        AND grouped."pr_url" = survivor."pr_url"
        AND grouped."owner_type" = survivor."owner_type"
        AND grouped."owner_scope_key" = survivor."owner_scope_key"
    )
  ORDER BY survivor."id", canonical."id" DESC
) AS repair
WHERE kept."id" = repair."kept_id"
  AND NOT EXISTS (
    SELECT 1
    FROM "worktree_pull_requests" AS collision
    WHERE collision."id" <> kept."id"
      AND collision."worktree_id" = kept."worktree_id"
      AND collision."repo_id" = repair."repo_id"
      AND collision."pr_number" = kept."pr_number"
  );

-- Delete every row that is not the oldest of its
-- (creator, URL, owner type, owner ids) group.
DELETE FROM "worktree_pull_requests" AS w
USING "worktree_pull_requests" AS keep
WHERE keep."created_by_user_id" = w."created_by_user_id"
  AND keep."pr_url" = w."pr_url"
  AND keep."owner_type" = w."owner_type"
  AND keep."owner_scope_key" = w."owner_scope_key"
  AND keep."id" < w."id";

CREATE UNIQUE INDEX "wt_pr_creator_url_scope_key"
ON "worktree_pull_requests"("created_by_user_id", "pr_url", "owner_type", "owner_scope_key");
