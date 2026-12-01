CREATE TABLE "desktop_install_claims" (
    "id" SERIAL NOT NULL,
    "client_device_id" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desktop_install_claims_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "desktop_install_claims_client_device_id_key"
ON "desktop_install_claims"("client_device_id");

-- Devices that existed before install reporting shipped are not new installs.
-- Seed them as claimed so their next guest-session refresh does not emit a
-- delayed and misleading announcement.
INSERT INTO "desktop_install_claims" ("client_device_id", "created_at")
SELECT "client_device_id", "created_at"
FROM "guest_devices"
ON CONFLICT ("client_device_id") DO NOTHING;
