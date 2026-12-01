-- CAN-7262: per-device inventory sync status a desktop reports while it holds
-- uploads back with its sync switch on (Allow incoming off), so the web can
-- say that computer's synced lists may be out of date. Additive: one new
-- table; nothing existing changes.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `desktop_inventory_devices` is operational state with no warehouse consumer.
-- It is not a member of `datastream_publication` (nor is
-- `desktop_inventory_documents`), so no manual-migrations or infrastructure
-- Datastream change is required.

-- CreateTable
CREATE TABLE "desktop_inventory_devices" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "client_device_id" VARCHAR(256) NOT NULL,
    "uploads_paused_at" TIMESTAMP(3),
    "paused_reason" VARCHAR(32),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" INTEGER NOT NULL,

    CONSTRAINT "desktop_inventory_devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "desktop_inventory_devices_external_id_key" ON "desktop_inventory_devices"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "desktop_inventory_devices_identity_key" ON "desktop_inventory_devices"("user_id", "client_device_id");

-- AddForeignKey
ALTER TABLE "desktop_inventory_devices" ADD CONSTRAINT "desktop_inventory_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
