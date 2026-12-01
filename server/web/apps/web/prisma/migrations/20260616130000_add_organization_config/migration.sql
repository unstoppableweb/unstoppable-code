-- CreateTable
CREATE TABLE "organization_configs" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER NOT NULL,
    "usage_stats_min_role" "OrganizationRole" NOT NULL DEFAULT 'ADMIN',

    CONSTRAINT "organization_configs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_configs_external_id_key" ON "organization_configs"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_configs_organization_id_key" ON "organization_configs"("organization_id");

-- AddForeignKey
ALTER TABLE "organization_configs" ADD CONSTRAINT "organization_configs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
