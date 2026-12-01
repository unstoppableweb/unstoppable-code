-- New users default to DEVELOPER. VIEWER is retained in the UserRole enum for
-- future use but is no longer assigned automatically.
ALTER TABLE "users" ALTER COLUMN "role" SET DEFAULT 'DEVELOPER';

-- Promote all existing VIEWER users to DEVELOPER.
UPDATE "users" SET "role" = 'DEVELOPER' WHERE "role" = 'VIEWER';
