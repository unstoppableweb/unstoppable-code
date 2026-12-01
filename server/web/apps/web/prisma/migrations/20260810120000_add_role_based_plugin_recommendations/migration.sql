-- CreateEnum
CREATE TYPE "ProfileRole" AS ENUM (
  'SOFTWARE_ENGINEER',
  'ENGINEERING_LEADER',
  'PRODUCT_MANAGER',
  'DESIGNER',
  'FOUNDER',
  'DATA_ANALYTICS',
  'MARKETING_SALES',
  'OPERATIONS_SUPPORT',
  'STUDENT',
  'OTHER'
);

-- CreateEnum
CREATE TYPE "RecommendationScope" AS ENUM ('UNIVERSAL', 'ROLES', 'NONE');

-- Datastream: `curated_plugins` is already published in whole-table mode, so
-- its new columns are picked up automatically. `user_onboarding_profiles` is
-- intentionally not published: it is application preference data used for
-- live catalog personalization, not a Datastream analytics source.

-- AlterTable
ALTER TABLE "curated_plugins"
  ADD COLUMN "recommendation_scope" "RecommendationScope" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "roles" "ProfileRole"[] NOT NULL DEFAULT ARRAY[]::"ProfileRole"[];

-- CreateTable
CREATE TABLE "user_onboarding_profiles" (
  "id" SERIAL NOT NULL,
  "user_id" INTEGER NOT NULL,
  "profile_role" "ProfileRole",
  "profile_role_detail" TEXT,
  "attribution_source" TEXT,
  "attribution_source_detail" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "user_onboarding_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_onboarding_profiles_user_id_key"
  ON "user_onboarding_profiles"("user_id");

-- AddForeignKey
ALTER TABLE "user_onboarding_profiles"
  ADD CONSTRAINT "user_onboarding_profiles_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
