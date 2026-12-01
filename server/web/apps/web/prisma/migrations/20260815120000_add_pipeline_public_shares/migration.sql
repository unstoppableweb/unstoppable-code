CREATE TABLE "pipeline_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "pipeline_id" INTEGER NOT NULL,
    "pinned_raw_pipeline" TEXT NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(256) NOT NULL,
    "pinned_description" TEXT NOT NULL DEFAULT '',
    "published_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pipeline_public_shares_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "pipeline_public_shares_external_id_key" ON "pipeline_public_shares"("external_id");
CREATE UNIQUE INDEX "pipeline_public_shares_pipeline_id_key" ON "pipeline_public_shares"("pipeline_id");
CREATE INDEX "pipeline_public_shares_published_by_user_id_idx" ON "pipeline_public_shares"("published_by_user_id");

ALTER TABLE "pipeline_public_shares" ADD CONSTRAINT "pipeline_public_shares_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_public_shares" ADD CONSTRAINT "pipeline_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
