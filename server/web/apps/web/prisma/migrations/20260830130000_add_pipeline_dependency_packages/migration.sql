-- Pipeline dependency packages are operational private-source transport data.
-- These tables are intentionally not published to datastream_publication.

ALTER TABLE "pipelines" ADD COLUMN "saved_from_package_digest" VARCHAR(64) NOT NULL DEFAULT '';
DROP INDEX "pipelines_saved_copy_identity_key";
CREATE UNIQUE INDEX "pipelines_saved_copy_identity_key" ON "pipelines"("owner_user_id", "saved_from_pipeline_id", "saved_from_content_hash", "saved_from_package_digest");

CREATE TABLE "pipeline_packages" (
    "id" SERIAL NOT NULL,
    "digest" VARCHAR(64) NOT NULL,
    "version" INTEGER NOT NULL,
    "pipeline_content_hash" VARCHAR(64) NOT NULL,
    "manifest" JSONB NOT NULL,
    "created_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pipeline_packages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "pipeline_packages_digest_format" CHECK ("digest" ~ '^pp:v1:[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "pipeline_packages_content_hash_format" CHECK ("pipeline_content_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "pipeline_packages_version_v1" CHECK ("version" = 1)
);

CREATE TABLE "pipeline_package_blobs" (
    "package_id" INTEGER NOT NULL,
    "blob_id" INTEGER NOT NULL,
    CONSTRAINT "pipeline_package_blobs_pkey" PRIMARY KEY ("package_id", "blob_id")
);

CREATE TABLE "pipeline_package_pipeline_links" (
    "pipeline_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pipeline_package_pipeline_links_pkey" PRIMARY KEY ("pipeline_id")
);

CREATE TABLE "pipeline_package_public_share_links" (
    "public_share_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pipeline_package_public_share_links_pkey" PRIMARY KEY ("public_share_id")
);

CREATE TABLE "pipeline_package_uploads" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_user_id" INTEGER NOT NULL,
    "expected_digest" VARCHAR(64) NOT NULL,
    "manifest" JSONB NOT NULL,
    "state" VARCHAR(16) NOT NULL,
    "committed_package_id" INTEGER,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pipeline_package_uploads_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "pipeline_package_uploads_digest_format" CHECK ("expected_digest" ~ '^pp:v1:[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "pipeline_package_uploads_state" CHECK ("state" IN ('PREPARED', 'COMMITTED', 'EXPIRED'))
);

CREATE UNIQUE INDEX "pipeline_packages_digest_key" ON "pipeline_packages"("digest");
CREATE INDEX "pipeline_packages_created_by_user_id_created_at_idx" ON "pipeline_packages"("created_by_user_id", "created_at");
CREATE INDEX "pipeline_package_blobs_blob_id_idx" ON "pipeline_package_blobs"("blob_id");
CREATE INDEX "pipeline_package_pipeline_links_package_id_idx" ON "pipeline_package_pipeline_links"("package_id");
CREATE INDEX "pipeline_package_public_share_links_package_id_idx" ON "pipeline_package_public_share_links"("package_id");
CREATE UNIQUE INDEX "pipeline_package_uploads_external_id_key" ON "pipeline_package_uploads"("external_id");
CREATE INDEX "pipeline_package_uploads_owner_user_id_state_expires_at_idx" ON "pipeline_package_uploads"("owner_user_id", "state", "expires_at");
CREATE INDEX "pipeline_package_uploads_state_expires_at_idx" ON "pipeline_package_uploads"("state", "expires_at");

ALTER TABLE "pipeline_packages" ADD CONSTRAINT "pipeline_packages_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_blobs" ADD CONSTRAINT "pipeline_package_blobs_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_blobs" ADD CONSTRAINT "pipeline_package_blobs_blob_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "capability_blobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_pipeline_links" ADD CONSTRAINT "pipeline_package_pipeline_links_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_pipeline_links" ADD CONSTRAINT "pipeline_package_pipeline_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_public_share_links" ADD CONSTRAINT "pipeline_package_public_share_links_public_share_id_fkey" FOREIGN KEY ("public_share_id") REFERENCES "pipeline_public_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_public_share_links" ADD CONSTRAINT "pipeline_package_public_share_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_uploads" ADD CONSTRAINT "pipeline_package_uploads_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_package_uploads" ADD CONSTRAINT "pipeline_package_uploads_committed_package_id_fkey" FOREIGN KEY ("committed_package_id") REFERENCES "pipeline_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
