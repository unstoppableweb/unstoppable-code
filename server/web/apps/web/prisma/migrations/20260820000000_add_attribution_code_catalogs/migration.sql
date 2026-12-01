-- Datastream: attribution catalogs and page-visit catalog IDs are intentionally
-- not added to datastream_publication in this change. See
-- docs/web-datastream-publication-changes.md for the deferred publication work.

-- CreateTable
CREATE TABLE "attribution_source_codes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(128) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attribution_source_codes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attribution_source_codes_code_lowercase_check" CHECK ("code" = lower("code"))
);

-- CreateTable
CREATE TABLE "attribution_campaign_codes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(128) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attribution_campaign_codes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attribution_campaign_codes_code_lowercase_check" CHECK ("code" = lower("code"))
);

-- AlterTable
ALTER TABLE "page_visit_attribution_events"
ADD COLUMN "attribution_source_code_id" INTEGER,
ADD COLUMN "attribution_campaign_code_id" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "attribution_source_codes_external_id_key" ON "attribution_source_codes"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "attribution_source_codes_code_key" ON "attribution_source_codes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "attribution_campaign_codes_external_id_key" ON "attribution_campaign_codes"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "attribution_campaign_codes_code_key" ON "attribution_campaign_codes"("code");

-- CreateIndex
CREATE INDEX "page_visit_attribution_events_attribution_source_code_id_idx" ON "page_visit_attribution_events"("attribution_source_code_id");

-- CreateIndex
CREATE INDEX "page_visit_attribution_events_attribution_campaign_code_id_idx" ON "page_visit_attribution_events"("attribution_campaign_code_id");

-- CreateIndex
CREATE INDEX "page_visit_attr_brand_source_id_campaign_id_visited_idx" ON "page_visit_attribution_events"("brand_id", "attribution_source_code_id", "attribution_campaign_code_id", "visited_at");

-- AddForeignKey
ALTER TABLE "page_visit_attribution_events" ADD CONSTRAINT "page_visit_attribution_events_attribution_source_code_id_fkey" FOREIGN KEY ("attribution_source_code_id") REFERENCES "attribution_source_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_visit_attribution_events" ADD CONSTRAINT "page_visit_attribution_events_attribution_campaign_code_id_fkey" FOREIGN KEY ("attribution_campaign_code_id") REFERENCES "attribution_campaign_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
