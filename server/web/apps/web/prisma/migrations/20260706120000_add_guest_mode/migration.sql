-- AlterEnum
ALTER TYPE "UserApiKeySource" ADD VALUE 'GUEST';

-- AlterTable
ALTER TABLE "users"
  ADD COLUMN "is_anonymous" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "desktop_oauth_codes"
  ADD COLUMN "guest_user_id" INTEGER;

-- CreateTable
CREATE TABLE "guest_devices" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "client_device_id" VARCHAR(256) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,

  CONSTRAINT "guest_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guest_link_tickets" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "ticket_hash" VARCHAR(64) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "user_id" INTEGER NOT NULL,

  CONSTRAINT "guest_link_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "guest_devices_external_id_key"
  ON "guest_devices"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_devices_client_device_id_key"
  ON "guest_devices"("client_device_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_devices_user_id_key"
  ON "guest_devices"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_link_tickets_external_id_key"
  ON "guest_link_tickets"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_link_tickets_ticket_hash_key"
  ON "guest_link_tickets"("ticket_hash");

-- CreateIndex
CREATE INDEX "guest_link_tickets_user_id_expires_at_idx"
  ON "guest_link_tickets"("user_id", "expires_at");

-- CreateIndex
CREATE INDEX "guest_link_tickets_expires_at_idx"
  ON "guest_link_tickets"("expires_at");

-- AddForeignKey
ALTER TABLE "desktop_oauth_codes"
  ADD CONSTRAINT "desktop_oauth_codes_guest_user_id_fkey"
  FOREIGN KEY ("guest_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_devices"
  ADD CONSTRAINT "guest_devices_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_link_tickets"
  ADD CONSTRAINT "guest_link_tickets_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
