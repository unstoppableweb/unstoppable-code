-- CreateTable
CREATE TABLE "billing_business_bootstraps" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_business_bootstraps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_business_bootstraps_external_id_key" ON "billing_business_bootstraps"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_business_bootstraps_user_id_key" ON "billing_business_bootstraps"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_business_bootstraps_organization_id_key" ON "billing_business_bootstraps"("organization_id");

-- AddForeignKey
ALTER TABLE "billing_business_bootstraps" ADD CONSTRAINT "billing_business_bootstraps_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_business_bootstraps" ADD CONSTRAINT "billing_business_bootstraps_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
