ALTER TABLE "digest_preferences"
  ADD COLUMN "weekly_anchor_day" SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN "monthly_anchor_day" SMALLINT NOT NULL DEFAULT 1,
  ADD CONSTRAINT "digest_preferences_weekly_anchor_day_check"
    CHECK ("weekly_anchor_day" BETWEEN 1 AND 7),
  ADD CONSTRAINT "digest_preferences_monthly_anchor_day_check"
    CHECK ("monthly_anchor_day" BETWEEN 1 AND 31);

ALTER TABLE "billing_plans"
  ADD COLUMN "on_demand_digest_limit" INTEGER NOT NULL DEFAULT 3;

UPDATE "billing_plans"
SET "on_demand_digest_limit" = CASE "key"
  WHEN 'free' THEN 3
  WHEN 'individual' THEN 5
  WHEN 'business' THEN 10
  WHEN 'enterprise' THEN 25
  WHEN 'legacy-starter' THEN 3
  WHEN 'legacy-pro' THEN 5
  WHEN 'legacy-ultra' THEN 10
  ELSE "on_demand_digest_limit"
END;

-- Scheduled digests remain idempotent on subject/cadence/period start.
-- ON_DEMAND rows are durable receipts instead: repeated ranges are governed by
-- the service's live-status duplicate check and may be retried after terminal
-- failure or ineligibility.
DROP INDEX "digests_user_id_cadence_period_start_key";
CREATE UNIQUE INDEX "digests_user_id_cadence_period_start_key"
  ON "digests"("user_id", "cadence", "period_start")
  WHERE "cadence" <> 'ON_DEMAND';

DROP INDEX "digests_organization_id_cadence_period_start_key";
CREATE UNIQUE INDEX "digests_organization_id_cadence_period_start_key"
  ON "digests"("organization_id", "cadence", "period_start")
  WHERE "cadence" <> 'ON_DEMAND';

-- Overlap guards for scheduled fan-out after an anchor change.
CREATE INDEX "digests_user_id_cadence_period_end_idx"
  ON "digests"("user_id", "cadence", "period_end");
CREATE INDEX "digests_organization_id_cadence_period_end_idx"
  ON "digests"("organization_id", "cadence", "period_end");

-- Quota counts also give PostgreSQL SSI a tight predicate-lock range for the
-- serializable count-then-insert transaction.
CREATE INDEX "digests_user_id_cadence_created_at_idx"
  ON "digests"("user_id", "cadence", "created_at");
CREATE INDEX "digests_organization_id_cadence_created_at_idx"
  ON "digests"("organization_id", "cadence", "created_at");
