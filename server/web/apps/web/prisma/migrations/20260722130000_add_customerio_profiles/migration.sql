-- CAN-1584: Customer.io profile sync state. One row per user profile pushed to
-- Customer.io by the marketing profile sweep. Deliberately no FK to "users":
-- rows must survive user hard-deletes so the sweep can observe the orphaned row
-- and propagate the profile delete (keyed by user_external_id) to Customer.io
-- before removing it.

-- CreateTable
CREATE TABLE "customerio_profiles" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "user_external_id" UUID NOT NULL,
    "attributes_hash" VARCHAR(64) NOT NULL,
    "last_synced_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customerio_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customerio_profiles_user_id_key" ON "customerio_profiles"("user_id");
