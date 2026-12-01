-- Automation capability-package links are operational private-source transport data.
-- They match the pipeline package link tables and are intentionally not published to datastream_publication.

CREATE TABLE "automation_package_links" (
    "automation_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "automation_package_links_pkey" PRIMARY KEY ("automation_id")
);

CREATE TABLE "automation_public_share_package_links" (
    "public_share_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "automation_public_share_package_links_pkey" PRIMARY KEY ("public_share_id")
);

CREATE INDEX "automation_package_links_package_id_idx" ON "automation_package_links"("package_id");
CREATE INDEX "automation_public_share_package_links_package_id_idx" ON "automation_public_share_package_links"("package_id");

ALTER TABLE "automation_package_links" ADD CONSTRAINT "automation_package_links_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automation_package_links" ADD CONSTRAINT "automation_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "automation_public_share_package_links" ADD CONSTRAINT "automation_public_share_package_links_public_share_id_fkey" FOREIGN KEY ("public_share_id") REFERENCES "automation_public_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automation_public_share_package_links" ADD CONSTRAINT "automation_public_share_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
