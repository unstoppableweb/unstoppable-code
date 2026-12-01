-- CreateEnum
CREATE TYPE "WebCoreLeaseEnd" AS ENUM ('RELEASED', 'EVICTED');

-- CreateTable
CREATE TABLE "web_core_connections" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "brand_id" VARCHAR(64) NOT NULL,
    "protocol_version" INTEGER,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "session_id" INTEGER NOT NULL,

    CONSTRAINT "web_core_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "web_core_client_leases" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "client_instance_id" VARCHAR(512) NOT NULL,
    "label" VARCHAR(256) NOT NULL,
    "interactive" BOOLEAN NOT NULL,
    "foreground" BOOLEAN NOT NULL,
    "renew_after_ms" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "end_reason" "WebCoreLeaseEnd",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connection_id" INTEGER NOT NULL,

    CONSTRAINT "web_core_client_leases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "web_core_lease_acquires" (
    "id" SERIAL NOT NULL,
    "brand_id" VARCHAR(64) NOT NULL,
    "client_instance_id" VARCHAR(512) NOT NULL,
    "idempotency_key" VARCHAR(512) NOT NULL,
    "acquire_fingerprint" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "session_id" INTEGER NOT NULL,
    "lease_id" INTEGER,

    CONSTRAINT "web_core_lease_acquires_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_connections_external_id_key" ON "web_core_connections"("external_id");

-- CreateIndex
CREATE INDEX "web_core_connections_session_id_idx" ON "web_core_connections"("session_id");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_client_leases_external_id_key" ON "web_core_client_leases"("external_id");

-- CreateIndex
CREATE INDEX "web_core_client_leases_connection_id_idx" ON "web_core_client_leases"("connection_id");

-- CreateIndex
CREATE INDEX "web_core_lease_acquires_lease_id_idx" ON "web_core_lease_acquires"("lease_id");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_lease_acquires_scope_key" ON "web_core_lease_acquires"("session_id", "brand_id", "client_instance_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "web_core_connections" ADD CONSTRAINT "web_core_connections_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "web_core_client_leases" ADD CONSTRAINT "web_core_client_leases_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "web_core_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "web_core_lease_acquires" ADD CONSTRAINT "web_core_lease_acquires_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "web_core_lease_acquires" ADD CONSTRAINT "web_core_lease_acquires_lease_id_fkey" FOREIGN KEY ("lease_id") REFERENCES "web_core_client_leases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

