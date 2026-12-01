-- CAN-6377 (cloud pipelines CP-44): administrator controls for cloud pipeline
-- runs. One row per account whose admitted-run cap an administrator
-- overrode, and one per brand whose new cloud runs an administrator stopped.
-- Both are operational state and are not published to Datastream.

CREATE TABLE "cloud_run_account_cap_overrides" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "owner_kind" VARCHAR(16) NOT NULL,
    "owner_id" VARCHAR(512) NOT NULL,
    "cap" INTEGER NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "updated_by" VARCHAR(512) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_run_account_cap_overrides_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cloud_run_account_cap_overrides_cap_check" CHECK ("cap" >= 0)
);

CREATE UNIQUE INDEX "cloud_run_account_cap_overrides_external_id_key" ON "cloud_run_account_cap_overrides"("external_id");

CREATE UNIQUE INDEX "cloud_run_account_cap_overrides_owner_key" ON "cloud_run_account_cap_overrides"("owner_kind", "owner_id");

CREATE TABLE "cloud_run_kill_switches" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "brand_id" VARCHAR(64) NOT NULL,
    "engaged" BOOLEAN NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "updated_by" VARCHAR(512) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_run_kill_switches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_run_kill_switches_external_id_key" ON "cloud_run_kill_switches"("external_id");

CREATE UNIQUE INDEX "cloud_run_kill_switches_brand_id_key" ON "cloud_run_kill_switches"("brand_id");
