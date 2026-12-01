-- CAN-7214: the relay device ID a desktop install last minted a relay token
-- as, so the web catalog can join a checkout's install ID to relay presence.
-- Additive: one new table; nothing existing changes.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `device_relay_installs` is operational state with no warehouse consumer.
-- It is not a member of `datastream_publication`, so no manual-migrations or
-- infrastructure Datastream change is required.

-- CreateTable
CREATE TABLE "device_relay_installs" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "install_id" UUID NOT NULL,
    "relay_device_id" VARCHAR(22) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_relay_installs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "device_relay_installs_external_id_key" ON "device_relay_installs"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "device_relay_installs_user_install_uq" ON "device_relay_installs"("user_id", "install_id");

-- AddForeignKey
ALTER TABLE "device_relay_installs" ADD CONSTRAINT "device_relay_installs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
