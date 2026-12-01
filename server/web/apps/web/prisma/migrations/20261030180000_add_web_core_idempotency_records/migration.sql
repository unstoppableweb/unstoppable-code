-- CreateTable
CREATE TABLE "web_core_idempotency_records" (
    "id" SERIAL NOT NULL,
    "principal" VARCHAR(512) NOT NULL,
    "operation" VARCHAR(256) NOT NULL,
    "key" VARCHAR(512) NOT NULL,
    "params_digest" VARCHAR(64) NOT NULL,
    "outcome" JSONB NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "web_core_idempotency_records_expires_at_idx" ON "web_core_idempotency_records"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_idempotency_records_principal_operation_key_key" ON "web_core_idempotency_records"("principal", "operation", "key");
