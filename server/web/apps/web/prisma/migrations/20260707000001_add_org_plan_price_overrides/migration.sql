-- CreateTable
CREATE TABLE "organization_plan_price_overrides" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "plan_key" VARCHAR(96) NOT NULL,
    "monthly_price_usd" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_plan_price_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_plan_price_overrides_external_id_key" ON "organization_plan_price_overrides"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_plan_price_overrides_organization_id_plan_key_key" ON "organization_plan_price_overrides"("organization_id", "plan_key");

-- AddForeignKey
ALTER TABLE "organization_plan_price_overrides" ADD CONSTRAINT "organization_plan_price_overrides_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
