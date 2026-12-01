-- Fan-out's `fanoutGroups()` enumerates the distinct anchors in use with a
-- UNION over `digest_preferences` on every `runDigestFanout` invocation, and
-- the cron re-POSTs while `hasMore` is true (up to 100 iterations per run).
-- Filtered only on a boolean, that was a sequential scan plus a hash aggregate
-- every time. These composite indexes give the planner an index-only path.
--
-- Composite rather than partial (`WHERE weekly`) because Prisma cannot express
-- a predicate on `@@index`, and carrying permanent schema drift is not worth
-- the marginal selectivity gain on a table this narrow.
--
-- Datastream: `digest_preferences` joins `datastream_publication` as a WHOLE
-- TABLE (see manual-migrations/20260821_add_digests_to_datastream_publication),
-- not an explicit column list, and an index changes neither publication
-- membership nor replicated columns. No publication migration is required.
--
-- Not CONCURRENTLY: the digests feature has been flag-gated off since CAN-2442,
-- so this table is small and the brief ACCESS SHARE-blocking build is not worth
-- the non-transactional migration semantics CONCURRENTLY would require.
CREATE INDEX "digest_preferences_weekly_weekly_anchor_day_idx"
  ON "digest_preferences"("weekly", "weekly_anchor_day");

CREATE INDEX "digest_preferences_monthly_monthly_anchor_day_idx"
  ON "digest_preferences"("monthly", "monthly_anchor_day");
