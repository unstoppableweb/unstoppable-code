-- Raise the default invite limit
ALTER TABLE "users" ALTER COLUMN "invite_limit" SET DEFAULT 50;

-- Backfill users still on the previous default while preserving overrides
UPDATE "users" SET "invite_limit" = 50 WHERE "invite_limit" = 3;
