-- Canonical dedupe key for plugin marketplace sources. The per-user unique
-- constraint makes registration an atomic find-or-create: two concurrent
-- registrations of the same canonical source cannot both insert.
-- 2560 leaves headroom above the parser's 2048-character source cap plus the
-- longest canonical prefix ('github:'), so a maximum-length valid source can
-- never overflow the column at registration or backfill time.
ALTER TABLE "plugin_marketplaces" ADD COLUMN "source_key" VARCHAR(2560);

-- Backfill existing USER rows from their stored source spec so pre-existing
-- registrations participate in the constraint. SYSTEM/team/org rows keep a
-- NULL key (owner_user_id is NULL there, so the constraint never binds).
UPDATE "plugin_marketplaces" p
SET "source_key" = k."key"
FROM (
  SELECT "id", CASE
    WHEN "source_spec"->>'type' = 'github' THEN
      'github:' || lower("source_spec"->>'owner') || '/' || lower("source_spec"->>'repo')
        || COALESCE('@' || ("source_spec"->>'ref'), '')
    WHEN "source_spec"->>'type' = 'url' THEN 'url:' || ("source_spec"->>'url')
    ELSE NULL
  END AS "key"
  FROM "plugin_marketplaces"
) k
-- The length guard keeps any pathological stored URL (canonicalization can
-- percent-encode past the column width) unkeyed instead of aborting the
-- migration; unkeyed rows simply do not participate in the constraint.
WHERE p."id" = k."id"
  AND p."owner_user_id" IS NOT NULL
  AND p."source_key" IS NULL
  AND k."key" IS NOT NULL
  AND length(k."key") <= 2560;

-- Pre-existing duplicates (created before the constraint) keep only the
-- newest row keyed; older ones stay reachable but unkeyed so the index
-- creation cannot fail.
UPDATE "plugin_marketplaces" p
SET "source_key" = NULL
WHERE p."source_key" IS NOT NULL
  AND p."owner_user_id" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "plugin_marketplaces" q
    WHERE q."owner_user_id" = p."owner_user_id"
      AND q."source_key" = p."source_key"
      AND q."id" > p."id"
  );

CREATE UNIQUE INDEX "plugin_marketplaces_owner_user_id_source_key_key"
  ON "plugin_marketplaces"("owner_user_id", "source_key");
