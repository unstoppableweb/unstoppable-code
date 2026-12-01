CREATE TABLE "curated_automations" (
  "id" SERIAL PRIMARY KEY,
  "key" VARCHAR(64) NOT NULL,
  "raw_automation" JSONB NOT NULL,
  "name" VARCHAR(200) NOT NULL,
  "short_description" VARCHAR(256) NOT NULL,
  "icon" VARCHAR(128) NOT NULL DEFAULT '',
  "trigger_kind" VARCHAR(32) NOT NULL,
  "cron_expression" VARCHAR(256) NOT NULL,
  "action_type" VARCHAR(64) NOT NULL,
  "pipeline_source" VARCHAR(32),
  "referenced_curated_pipeline_id" INTEGER,
  "plugin_count" INTEGER NOT NULL,
  "content_hash" VARCHAR(64) NOT NULL,
  "content_size_bytes" INTEGER NOT NULL,
  "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "popular" BOOLEAN NOT NULL DEFAULT false,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "active" BOOLEAN NOT NULL DEFAULT false,
  "author_name" VARCHAR(96),
  "author_url" VARCHAR(512),
  "docs_url" VARCHAR(512),
  "source" VARCHAR(64),
  "source_id" VARCHAR(160),
  "internal_notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_automations_source_pair" CHECK (("source" IS NULL) = ("source_id" IS NULL)),
  CONSTRAINT "curated_automations_metadata_bounds" CHECK (
    "revision" > 0
    AND "plugin_count" BETWEEN 0 AND 10000
    AND "content_size_bytes" BETWEEN 1 AND 262144
    AND octet_length("raw_automation"::text) <= 262144
    AND "content_hash" ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT "curated_automations_cron_only" CHECK (
    "trigger_kind" = 'cron' AND length(btrim("cron_expression")) > 0
  ),
  CONSTRAINT "curated_automations_known_action" CHECK (
    "action_type" IN ('app_advisor_prompt', 'standalone_prompt', 'worktree_prompt', 'worktree_pipeline')
  ),
  CONSTRAINT "curated_automations_pipeline_reference" CHECK (
    ("action_type" <> 'worktree_pipeline' AND "pipeline_source" IS NULL AND "referenced_curated_pipeline_id" IS NULL)
    OR
    ("action_type" = 'worktree_pipeline' AND "pipeline_source" IN ('bundled', 'inline', 'curated')
      AND (("pipeline_source" = 'curated') = ("referenced_curated_pipeline_id" IS NOT NULL)))
  ),
  CONSTRAINT "curated_automations_referenced_curated_pipeline_id_fkey"
    FOREIGN KEY ("referenced_curated_pipeline_id") REFERENCES "curated_pipelines"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_automations_key_key" ON "curated_automations"("key");
CREATE UNIQUE INDEX "curated_automations_source_source_id_key" ON "curated_automations"("source", "source_id");
CREATE INDEX "curated_automations_popular_sort_order_key_idx" ON "curated_automations"("popular" DESC, "sort_order", "key");
CREATE INDEX "curated_automations_action_type_idx" ON "curated_automations"("action_type");
CREATE INDEX "curated_automations_categories_idx" ON "curated_automations" USING GIN("categories");
CREATE INDEX "curated_automations_referenced_curated_pipeline_id_idx" ON "curated_automations"("referenced_curated_pipeline_id");

CREATE TABLE "curated_automation_brands" (
  "id" SERIAL PRIMARY KEY,
  "curated_automation_id" INTEGER NOT NULL,
  "brand_id" INTEGER NOT NULL,
  "active" BOOLEAN,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_automation_brands_curated_automation_id_fkey"
    FOREIGN KEY ("curated_automation_id") REFERENCES "curated_automations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "curated_automation_brands_brand_id_fkey"
    FOREIGN KEY ("brand_id") REFERENCES "brands"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_automation_brands_curated_automation_id_brand_id_key"
ON "curated_automation_brands"("curated_automation_id", "brand_id");
CREATE INDEX "curated_automation_brands_brand_id_idx" ON "curated_automation_brands"("brand_id");

-- Operational package links are deliberately outside datastream_publication.
CREATE TABLE "curated_automation_package_links" (
  "curated_automation_id" INTEGER PRIMARY KEY,
  "package_id" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "curated_automation_package_links_curated_automation_id_fkey"
    FOREIGN KEY ("curated_automation_id") REFERENCES "curated_automations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "curated_automation_package_links_package_id_fkey"
    FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "curated_automation_package_links_package_id_idx"
ON "curated_automation_package_links"("package_id");
