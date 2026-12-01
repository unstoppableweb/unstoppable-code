CREATE TABLE "curated_pipelines" (
  "id" SERIAL PRIMARY KEY, "key" VARCHAR(64) NOT NULL,
  "raw_pipeline" TEXT NOT NULL, "name" VARCHAR(256) NOT NULL,
  "short_description" VARCHAR(256) NOT NULL, "icon" VARCHAR(128) NOT NULL DEFAULT '',
  "version" VARCHAR(64) NOT NULL DEFAULT '', "trigger_types" "PipelineTriggerType"[] NOT NULL,
  "scopes" TEXT[] NOT NULL, "job_count" INTEGER NOT NULL, "step_count" INTEGER NOT NULL,
  "content_hash" VARCHAR(64) NOT NULL, "content_size_bytes" INTEGER NOT NULL,
  "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[], "popular" BOOLEAN NOT NULL DEFAULT false,
  "sort_order" INTEGER NOT NULL DEFAULT 0, "revision" INTEGER NOT NULL DEFAULT 1,
  "active" BOOLEAN NOT NULL DEFAULT false, "author_name" VARCHAR(96), "author_url" VARCHAR(512),
  "docs_url" VARCHAR(512), "source" VARCHAR(64), "source_id" VARCHAR(160), "internal_notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_pipelines_source_pair" CHECK (("source" IS NULL) = ("source_id" IS NULL)),
  CONSTRAINT "curated_pipelines_metadata_bounds" CHECK (
    revision > 0 AND job_count BETWEEN 1 AND 1000 AND step_count BETWEEN 1 AND 10000
    AND content_size_bytes BETWEEN 1 AND 1048576 AND octet_length(raw_pipeline) = content_size_bytes
    AND content_hash ~ '^[a-f0-9]{64}$' AND cardinality(scopes) BETWEEN 1 AND 3
    AND scopes <@ ARRAY['global','directory','worktree']::TEXT[]
    AND cardinality(trigger_types) BETWEEN 1 AND 3)
);
CREATE UNIQUE INDEX "curated_pipelines_key_key" ON "curated_pipelines"("key");
CREATE UNIQUE INDEX "curated_pipelines_source_source_id_key" ON "curated_pipelines"("source", "source_id");
CREATE INDEX "curated_pipelines_popular_sort_order_key_idx" ON "curated_pipelines"("popular" DESC, "sort_order", "key");
CREATE INDEX "curated_pipelines_trigger_types_idx" ON "curated_pipelines" USING GIN("trigger_types");
CREATE INDEX "curated_pipelines_scopes_idx" ON "curated_pipelines" USING GIN("scopes");
CREATE INDEX "curated_pipelines_categories_idx" ON "curated_pipelines" USING GIN("categories");
CREATE TABLE "curated_pipeline_brands" (
  "id" SERIAL PRIMARY KEY, "curated_pipeline_id" INTEGER NOT NULL, "brand_id" INTEGER NOT NULL,
  "active" BOOLEAN, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_pipeline_brands_curated_pipeline_id_fkey" FOREIGN KEY ("curated_pipeline_id") REFERENCES "curated_pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "curated_pipeline_brands_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "curated_pipeline_brands_curated_pipeline_id_brand_id_key" ON "curated_pipeline_brands"("curated_pipeline_id", "brand_id");
CREATE INDEX "curated_pipeline_brands_brand_id_idx" ON "curated_pipeline_brands"("brand_id");
