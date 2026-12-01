-- AlterEnum
-- Added in its own migration: a new enum value cannot be referenced in the same
-- transaction it is created in, so the column/data changes that use 'DECLINED'
-- live in the following migration.
ALTER TYPE "UserInviteStatus" ADD VALUE 'DECLINED';
