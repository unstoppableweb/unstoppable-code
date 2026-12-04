-- CAN-7468: revoked device relay tokens. One row per account and device
-- revokes every relay token for that device minted at or before
-- `revoked_at`; the device relay pulls the rows and closes matching open
-- connections. Revocation requests keep their idempotency keys for 24 h.
-- Additive: two new tables; nothing existing changes.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `device_relay_revocations` and `device_relay_revocation_requests` are
-- operational state with no warehouse consumer. Neither is a member of
-- `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- CreateTable
CREATE TABLE "device_relay_revocations" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "device_id" VARCHAR(22) NOT NULL,
    "revoked_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_relay_revocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_relay_revocation_requests" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_relay_revocation_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "device_relay_revocations_revoked_idx" ON "device_relay_revocations"("revoked_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_relay_revocations_user_device_uq" ON "device_relay_revocations"("user_id", "device_id");

-- CreateIndex
CREATE INDEX "device_relay_revocation_requests_created_idx" ON "device_relay_revocation_requests"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_relay_revocation_requests_user_key_uq" ON "device_relay_revocation_requests"("user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "device_relay_revocations" ADD CONSTRAINT "device_relay_revocations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_relay_revocation_requests" ADD CONSTRAINT "device_relay_revocation_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

