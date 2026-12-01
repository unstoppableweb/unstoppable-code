-- CreateTable
CREATE TABLE "organization_brandings" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organization_id" INTEGER NOT NULL,
    "logo_url" TEXT,

    CONSTRAINT "organization_brandings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_brandings_external_id_key" ON "organization_brandings"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_brandings_organization_id_key" ON "organization_brandings"("organization_id");

-- AddForeignKey
ALTER TABLE "organization_brandings" ADD CONSTRAINT "organization_brandings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
