-- Operational package links are intentionally excluded from
-- datastream_publication: they carry package pinning state and have no
-- analytics consumer.
CREATE TABLE "workspace_template_share_skill_package_links" (
    "share_id" INTEGER NOT NULL,
    "client_key" VARCHAR(256) NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "workspace_template_share_skill_package_links_pkey" PRIMARY KEY ("share_id", "client_key")
);

CREATE INDEX "workspace_template_share_skill_package_links_package_id_idx"
ON "workspace_template_share_skill_package_links"("package_id");

ALTER TABLE "workspace_template_share_skill_package_links"
ADD CONSTRAINT "workspace_template_share_skill_package_links_share_id_fkey"
FOREIGN KEY ("share_id") REFERENCES "workspace_template_shares"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "workspace_template_share_skill_package_links"
ADD CONSTRAINT "workspace_template_share_skill_package_links_package_id_fkey"
FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "curated_pipeline_package_links" (
    "curated_pipeline_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "curated_pipeline_package_links_pkey" PRIMARY KEY ("curated_pipeline_id")
);

CREATE INDEX "curated_pipeline_package_links_package_id_idx"
ON "curated_pipeline_package_links"("package_id");

ALTER TABLE "curated_pipeline_package_links"
ADD CONSTRAINT "curated_pipeline_package_links_curated_pipeline_id_fkey"
FOREIGN KEY ("curated_pipeline_id") REFERENCES "curated_pipelines"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "curated_pipeline_package_links"
ADD CONSTRAINT "curated_pipeline_package_links_package_id_fkey"
FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
