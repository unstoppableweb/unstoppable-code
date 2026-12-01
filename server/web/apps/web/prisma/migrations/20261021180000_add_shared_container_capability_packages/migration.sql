CREATE TABLE "shared_container_revision_package_links" (
    "revision_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_revision_package_links_pkey" PRIMARY KEY ("revision_id"),
    CONSTRAINT "shared_container_revision_package_links_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "shared_container_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "shared_container_revision_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "shared_container_revision_package_links_package_id_idx" ON "shared_container_revision_package_links"("package_id");

ALTER TABLE "shared_container_staging_sessions"
    ADD COLUMN "package_id" INTEGER,
    ADD COLUMN "package_attachment_identity" VARCHAR(256),
    ADD CONSTRAINT "shared_container_staging_sessions_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "shared_container_staging_sessions_package_id_idx" ON "shared_container_staging_sessions"("package_id");
