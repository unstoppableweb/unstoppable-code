-- Better Auth 1.7 two-factor lockout state. Additive and nullable, so
-- pre-upgrade servers keep working while the migration is applied.
-- AlterTable
ALTER TABLE "user_two_factors" ADD COLUMN     "failed_verification_count" INTEGER DEFAULT 0,
ADD COLUMN     "locked_until" TIMESTAMP(3);
