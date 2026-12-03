-- CAN-8394: every download click and mobile first launch that
-- /api/download/track accepts, per UTC day, brand, kind, platform and source.
-- Aggregate counter only: no IP, cookie, user or visit column (`id` is a
-- surrogate row key). Additive: one new enum and one new table.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md): published
-- whole-table for BigQuery by
-- manual-migrations/20261130_add_download_daily_counts_to_datastream_publication,
-- applied after this migration, with the paired infrastructure stream change.

-- CreateEnum
CREATE TYPE "DownloadDailyCountKind" AS ENUM ('DOWNLOAD_CLICK', 'MOBILE_INSTALL');

-- CreateTable
CREATE TABLE "download_daily_counts" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "brand_id" VARCHAR(64) NOT NULL,
    "kind" "DownloadDailyCountKind" NOT NULL,
    "platform" VARCHAR(32) NOT NULL,
    "source" VARCHAR(32) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "download_daily_counts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "download_daily_counts_day_brand_id_kind_platform_source_key" ON "download_daily_counts"("day", "brand_id", "kind", "platform", "source");
