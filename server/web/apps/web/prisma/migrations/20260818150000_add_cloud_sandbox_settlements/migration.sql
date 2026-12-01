CREATE TABLE "cloud_sandbox_settlements" (
    "id" SERIAL NOT NULL,
    "account_id" INTEGER NOT NULL,
    "core_sandbox_id" UUID NOT NULL,
    "billing_generation_id" UUID NOT NULL,
    "settled_active_cpu_usage_ms" BIGINT NOT NULL DEFAULT 0,
    "settled_running_duration_ms" BIGINT NOT NULL DEFAULT 0,
    "settled_network_ingress_bytes" BIGINT NOT NULL DEFAULT 0,
    "settled_network_egress_bytes" BIGINT NOT NULL DEFAULT 0,
    "settled_cost_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "settled_credits" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "pending_charge_id" UUID,
    "pending_charge_credits" DECIMAL(12,6),
    "pending_charge_metadata" JSONB,
    "cost_unavailable_at" TIMESTAMP(3),
    "last_regression_at" TIMESTAMP(3),
    "last_settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_sandbox_settlements_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_sandbox_settlements_core_sandbox_id_billing_generation_id_key"
ON "cloud_sandbox_settlements"("core_sandbox_id", "billing_generation_id");

CREATE INDEX "cloud_sandbox_settlements_account_id_idx"
ON "cloud_sandbox_settlements"("account_id");

ALTER TABLE "cloud_sandbox_settlements"
ADD CONSTRAINT "cloud_sandbox_settlements_account_id_fkey"
FOREIGN KEY ("account_id") REFERENCES "cloud_accounts"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Force existing accounts through the one-time template adopt/PATCH path so
-- snapshot retention converges lazily on their next sandbox mint.
UPDATE "cloud_accounts"
SET "core_sandbox_template_id" = ''
WHERE "core_sandbox_template_id" != '';
