-- Additive operational state; deliberately excluded from datastream_publication.
ALTER TABLE "agent_remote_identities"
  ADD COLUMN "relay_device_id" VARCHAR(22),
  ADD COLUMN "hosted_paired_at" TIMESTAMPTZ(3);

CREATE TABLE "hosted_remote_controller_devices" (
  "id" SERIAL PRIMARY KEY,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "device_id" VARCHAR(22) NOT NULL,
  "public_key" VARCHAR(43) NOT NULL,
  "sealed_private_key" TEXT NOT NULL,
  "key_version" VARCHAR(16) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "hosted_remote_controller_devices_external_id_key" ON "hosted_remote_controller_devices"("external_id");
CREATE UNIQUE INDEX "hosted_remote_controller_devices_user_id_key" ON "hosted_remote_controller_devices"("user_id");
CREATE UNIQUE INDEX "hosted_remote_controller_devices_device_id_key" ON "hosted_remote_controller_devices"("device_id");

CREATE TABLE "hosted_remote_session_leases" (
  "id" SERIAL PRIMARY KEY,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "slot" INTEGER NOT NULL CHECK ("slot" BETWEEN 0 AND 3),
  "purpose" VARCHAR(7) NOT NULL CHECK ("purpose" IN ('pair', 'control')),
  "relay_device_id" VARCHAR(22) NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "hosted_remote_session_leases_external_id_key" ON "hosted_remote_session_leases"("external_id");
CREATE UNIQUE INDEX "hosted_remote_session_leases_user_id_slot_key" ON "hosted_remote_session_leases"("user_id", "slot");
CREATE INDEX "hosted_remote_session_leases_expires_at_idx" ON "hosted_remote_session_leases"("expires_at");
