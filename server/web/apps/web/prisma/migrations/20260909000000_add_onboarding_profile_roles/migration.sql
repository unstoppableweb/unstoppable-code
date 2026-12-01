-- AlterTable
ALTER TABLE "user_onboarding_profiles" ADD COLUMN     "profile_roles" "ProfileRole"[] NOT NULL DEFAULT ARRAY[]::"ProfileRole"[];

-- Preserve targeting for accounts that answered before multi-role capture.
UPDATE "user_onboarding_profiles"
SET "profile_roles" = ARRAY["profile_role"]
WHERE "profile_role" IS NOT NULL;

-- user_onboarding_profiles is intentionally absent from datastream_publication
-- (checked the init, add, and removal declarations). No publication or external
-- Datastream change is required; install-event analytics retain the primary role.
