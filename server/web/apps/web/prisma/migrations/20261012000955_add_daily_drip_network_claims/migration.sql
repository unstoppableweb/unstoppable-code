-- Operational anti-abuse claims; intentionally excluded from Datastream.
-- Retained for 30 days by the credit-expiry sweep. User deletion keeps slots.
-- Apply before application code. Generated with prisma migrate dev; unrelated
-- drift (unsupported indexes/generated columns and legacy defaults) excluded.

CREATE TABLE "daily_drip_network_claims" (
    "id" SERIAL NOT NULL,
    "pt_day" DATE NOT NULL,
    "network_key" VARCHAR(64) NOT NULL,
    "slot" SMALLINT NOT NULL,
    "user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_drip_network_claims_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "daily_drip_network_claims_created_at_idx" ON "daily_drip_network_claims"("created_at");

CREATE UNIQUE INDEX "daily_drip_network_claims_pt_day_network_key_slot_key" ON "daily_drip_network_claims"("pt_day", "network_key", "slot");

CREATE UNIQUE INDEX "daily_drip_network_claims_pt_day_network_key_user_id_key" ON "daily_drip_network_claims"("pt_day", "network_key", "user_id");

ALTER TABLE "daily_drip_network_claims" ADD CONSTRAINT "daily_drip_network_claims_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
