-- CAN-5809: members' cloud AI gateway keys. Operational secret state, deliberately
-- absent from datastream_publication. The FK targets organization_users, not
-- organizations, so Personal-organization dependency protection is unaffected
-- and leaving, removal, tombstone purge and user deletion all drop the key.
-- CreateTable
CREATE TABLE "cloud_ai_gateway_keys" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "api_key_enc" TEXT,
    "key_version" VARCHAR(16),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "base_url" TEXT,
    "last_rejected_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_ai_gateway_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cloud_ai_gateway_keys_user_id_idx" ON "cloud_ai_gateway_keys"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_ai_gateway_keys_organization_id_user_id_key" ON "cloud_ai_gateway_keys"("organization_id", "user_id");

-- AddForeignKey
ALTER TABLE "cloud_ai_gateway_keys" ADD CONSTRAINT "cloud_ai_gateway_keys_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

