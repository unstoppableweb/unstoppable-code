-- CAN-8393: new desktop installs per UTC day, counted from
-- desktop_install_claims by the desktop-install-daily-counts job. Totals
-- only: no device identifier (`id` is a surrogate row key). Additive: one new
-- table.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `desktop_install_daily_counts` is published whole-table by the manual
-- migration 20261130_add_desktop_install_daily_counts_to_datastream_publication,
-- which runs after this one. `desktop_install_claims` stays unpublished.

-- CreateTable
CREATE TABLE "desktop_install_daily_counts" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "installs" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desktop_install_daily_counts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "desktop_install_daily_counts_day_key" ON "desktop_install_daily_counts"("day");
