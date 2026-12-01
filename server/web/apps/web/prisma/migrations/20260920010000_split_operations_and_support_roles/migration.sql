-- Add independent answers; retain OPERATIONS_SUPPORT for existing profiles,
-- older clients, and catalog targeting. No existing answers are removed.
-- Apply before deploying the API that accepts the new role IDs.
-- Datastream: as with the Marketing/Sales split, curated_plugins and
-- curated_plugin_events publish whole tables; user_onboarding_profiles is
-- not published. Enum labels do not change publication membership or column
-- selection. Verify destination enum mappings accept the additional strings.
ALTER TYPE "ProfileRole" ADD VALUE 'OPERATIONS';
ALTER TYPE "ProfileRole" ADD VALUE 'SUPPORT';
