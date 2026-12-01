-- CAN-6881 (cloud pipelines CP-52): an administrator's override of the
-- limits one account's cloud runs get: the AI Credits one run may be charged,
-- the sandbox hours one run may use, and its run sandbox size limits. A new
-- operational table only; it is not published to Datastream.

CREATE TABLE "cloud_run_owner_limits" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "owner_kind" VARCHAR(16) NOT NULL,
    "owner_id" VARCHAR(512) NOT NULL,
    "spend_cap_credits" DECIMAL(12,6),
    "sandbox_hours_cap" DECIMAL(8,2),
    "default_vcpus" INTEGER,
    "max_vcpus" INTEGER,
    "reason" VARCHAR(500) NOT NULL,
    "updated_by" VARCHAR(512) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_run_owner_limits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_run_owner_limits_external_id_key" ON "cloud_run_owner_limits"("external_id");

CREATE UNIQUE INDEX "cloud_run_owner_limits_owner_key" ON "cloud_run_owner_limits"("owner_kind", "owner_id");
