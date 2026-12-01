-- Add independent answers; retain MARKETING_SALES for existing profiles,
-- older clients, and catalog targeting. No existing answers are removed.
-- Apply before deploying the API that accepts the new role IDs.
--
-- Datastream assessment: curated_plugins and curated_plugin_events use
-- whole-table publication; user_onboarding_profiles is not published.
-- This adds enum labels only: column types, order, publication membership,
-- and destination representation are unchanged. No publication migration or
-- infrastructure table/column selection change is needed. Before rollout,
-- verify the existing enum mapping accepts the additional string labels;
-- monitor representative new role values after deployment. Roll back clients
-- rather than removing enum labels or rewriting existing user answers.
ALTER TYPE "ProfileRole" ADD VALUE 'MARKETING';
ALTER TYPE "ProfileRole" ADD VALUE 'SALES';
