-- CAN-10551: curated Bot templates. Operational catalog configuration,
-- deliberately outside datastream_publication.
CREATE TABLE "curated_bot_templates" (
  "id" SERIAL PRIMARY KEY,
  "key" VARCHAR(64) NOT NULL,
  "content" JSONB NOT NULL,
  "name" VARCHAR(40) NOT NULL,
  "description" VARCHAR(200) NOT NULL,
  "content_hash" VARCHAR(64) NOT NULL,
  "content_version" INTEGER NOT NULL DEFAULT 1,
  "popular" BOOLEAN NOT NULL DEFAULT false,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "active" BOOLEAN NOT NULL DEFAULT false,
  "internal_notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_bot_templates_bounds" CHECK (
    "revision" > 0
    AND "content_version" > 0
    AND "sort_order" BETWEEN -1000000 AND 1000000
    AND octet_length("content"::text) <= 32768
    AND "content_hash" ~ '^[a-f0-9]{64}$'
  )
);

CREATE UNIQUE INDEX "curated_bot_templates_key_key" ON "curated_bot_templates"("key");
CREATE INDEX "curated_bot_templates_popular_sort_order_key_idx" ON "curated_bot_templates"("popular" DESC, "sort_order", "key");

CREATE TABLE "curated_bot_template_brands" (
  "id" SERIAL PRIMARY KEY,
  "curated_bot_template_id" INTEGER NOT NULL,
  "brand_id" INTEGER NOT NULL,
  "active" BOOLEAN,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_bot_template_brands_curated_bot_template_id_fkey"
    FOREIGN KEY ("curated_bot_template_id") REFERENCES "curated_bot_templates"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "curated_bot_template_brands_brand_id_fkey"
    FOREIGN KEY ("brand_id") REFERENCES "brands"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_bot_template_brands_curated_bot_template_id_brand_id_key"
ON "curated_bot_template_brands"("curated_bot_template_id", "brand_id");
CREATE INDEX "curated_bot_template_brands_brand_id_idx" ON "curated_bot_template_brands"("brand_id");
