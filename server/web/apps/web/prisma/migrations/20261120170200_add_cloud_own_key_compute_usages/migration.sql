-- Monthly sandbox compute a 0-credit Personal account used on its own key or
-- gateway, measured at the credits list price, for the own-key compute cap.
-- Additive: one new table; old code never reads it.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `cloud_own_key_compute_usages` is read by the server only and has no
-- warehouse consumer. It is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "cloud_own_key_compute_usages" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "used_cost_usd" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "used_running_ms" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_own_key_compute_usages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_own_key_compute_usages_user_id_period_start_key" ON "cloud_own_key_compute_usages"("user_id", "period_start");

-- AddForeignKey
ALTER TABLE "cloud_own_key_compute_usages" ADD CONSTRAINT "cloud_own_key_compute_usages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
