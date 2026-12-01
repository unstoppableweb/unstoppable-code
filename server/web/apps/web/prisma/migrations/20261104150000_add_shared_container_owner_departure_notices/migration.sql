-- CreateEnum
CREATE TYPE "SharedContainerOwnerDepartureReason" AS ENUM ('LEFT', 'REMOVED');

-- CreateTable
CREATE TABLE "shared_container_owner_departure_notices" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "container_external_id" UUID NOT NULL,
    "container_type" "SharedContainerType" NOT NULL,
    "cloud_chat_external_id" UUID,
    "title" VARCHAR(256) NOT NULL,
    "owner_name" VARCHAR(256) NOT NULL,
    "reason" "SharedContainerOwnerDepartureReason" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_container_owner_departure_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_container_owner_departure_notices_external_id_key" ON "shared_container_owner_departure_notices"("external_id");

-- CreateIndex
CREATE INDEX "shared_container_owner_departure_notices_recipient_user_id__idx" ON "shared_container_owner_departure_notices"("recipient_user_id", "created_at");

-- CreateIndex
CREATE INDEX "shared_container_owner_departure_notices_created_at_idx" ON "shared_container_owner_departure_notices"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_container_owner_departure_notices_container_external_key" ON "shared_container_owner_departure_notices"("container_external_id", "recipient_user_id");

-- AddForeignKey
ALTER TABLE "shared_container_owner_departure_notices" ADD CONSTRAINT "shared_container_owner_departure_notices_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_container_owner_departure_notices" ADD CONSTRAINT "shared_container_owner_departure_notices_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
