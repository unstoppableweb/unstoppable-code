CREATE TABLE "portal_auth_code_deliveries" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "attempt_external_id" UUID NOT NULL,
    "encrypted_code" TEXT NOT NULL,
    "key_version" VARCHAR(32) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "portal_auth_code_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "portal_auth_code_deliveries_external_id_key"
ON "portal_auth_code_deliveries"("external_id");

CREATE INDEX "portal_auth_code_deliveries_expires_at_idx"
ON "portal_auth_code_deliveries"("expires_at");
