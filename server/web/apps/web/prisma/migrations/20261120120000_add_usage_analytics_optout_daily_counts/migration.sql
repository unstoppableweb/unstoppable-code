-- CAN-6069: how many installs ping with Usage analytics off, per UTC day,
-- reason (personal | org) and release channel. Aggregate counter only: no
-- identifier column of any kind (`id` is a surrogate row key). Additive: one new table.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `usage_analytics_optout_daily_counts` is read by the team with SQL and has
-- no warehouse consumer. It is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "usage_analytics_optout_daily_counts" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "reason" VARCHAR(16) NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_analytics_optout_daily_counts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "usage_analytics_optout_daily_counts_day_reason_channel_key" ON "usage_analytics_optout_daily_counts"("day", "reason", "channel");
