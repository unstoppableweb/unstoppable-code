-- The web onboarding steps an account finished or skipped (the first-visit
-- "Connect your providers" card writes `connect-providers-v1`). Additive: one
-- column with a default; old code never reads or writes it.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `user_onboarding_profiles` is not a member of `datastream_publication`, so
-- no manual-migrations or infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "user_onboarding_profiles" ADD COLUMN     "web_onboarding_completed" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
