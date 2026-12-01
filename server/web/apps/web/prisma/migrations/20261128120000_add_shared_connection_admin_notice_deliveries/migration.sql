-- CAN-8123: under a synchronous email transport (SMTP, console) the shared
-- connection admin notice sweep sends one message per admin and records each
-- admin served here, so a retried notice skips them. Additive: an empty table
-- on hosted, where the Pub/Sub transport neither reads nor writes it.
-- Operational only; not published to Datastream.

-- CreateTable
CREATE TABLE "shared_connection_admin_notice_deliveries" (
    "id" SERIAL NOT NULL,
    "notice_id" INTEGER NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "delivered_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_connection_admin_notice_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "shared_connection_admin_notice_deliveries_recipient_user_id_idx" ON "shared_connection_admin_notice_deliveries"("recipient_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_connection_admin_notice_deliveries_notice_id_recipie_key" ON "shared_connection_admin_notice_deliveries"("notice_id", "recipient_user_id");

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notice_deliveries" ADD CONSTRAINT "shared_connection_admin_notice_deliveries_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "shared_connection_admin_notices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_connection_admin_notice_deliveries" ADD CONSTRAINT "shared_connection_admin_notice_deliveries_recipient_user_i_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
