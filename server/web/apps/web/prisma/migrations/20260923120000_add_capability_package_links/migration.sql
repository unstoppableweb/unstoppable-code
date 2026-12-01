-- Capability-package links for the remaining shareable subjects: skills,
-- Agents, Collections, and Blueprints (workspace template shares).
--
-- These are operational private-source transport data, exactly like the
-- existing pipeline and automation package link tables, and are intentionally
-- not published to datastream_publication. See the paired dated manual
-- migration 20260923_add_capability_package_links.

CREATE TABLE "custom_skill_package_links" (
    "skill_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_skill_package_links_pkey" PRIMARY KEY ("skill_id")
);

CREATE TABLE "custom_skill_public_share_package_links" (
    "public_share_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_skill_public_share_package_links_pkey" PRIMARY KEY ("public_share_id")
);

CREATE TABLE "custom_agent_package_links" (
    "agent_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_agent_package_links_pkey" PRIMARY KEY ("agent_id")
);

CREATE TABLE "custom_agent_public_share_package_links" (
    "public_share_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_agent_public_share_package_links_pkey" PRIMARY KEY ("public_share_id")
);

CREATE TABLE "skill_collection_package_links" (
    "collection_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "skill_collection_package_links_pkey" PRIMARY KEY ("collection_id")
);

CREATE TABLE "workspace_template_share_package_links" (
    "share_id" INTEGER NOT NULL,
    "package_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "workspace_template_share_package_links_pkey" PRIMARY KEY ("share_id")
);

CREATE INDEX "custom_skill_package_links_package_id_idx" ON "custom_skill_package_links"("package_id");
CREATE INDEX "custom_skill_public_share_package_links_package_id_idx" ON "custom_skill_public_share_package_links"("package_id");
CREATE INDEX "custom_agent_package_links_package_id_idx" ON "custom_agent_package_links"("package_id");
CREATE INDEX "custom_agent_public_share_package_links_package_id_idx" ON "custom_agent_public_share_package_links"("package_id");
CREATE INDEX "skill_collection_package_links_package_id_idx" ON "skill_collection_package_links"("package_id");
CREATE INDEX "workspace_template_share_package_links_package_id_idx" ON "workspace_template_share_package_links"("package_id");

ALTER TABLE "custom_skill_package_links" ADD CONSTRAINT "custom_skill_package_links_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "custom_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skill_package_links" ADD CONSTRAINT "custom_skill_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "custom_skill_public_share_package_links" ADD CONSTRAINT "custom_skill_public_share_package_links_public_share_id_fkey" FOREIGN KEY ("public_share_id") REFERENCES "custom_skill_public_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_skill_public_share_package_links" ADD CONSTRAINT "custom_skill_public_share_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "custom_agent_package_links" ADD CONSTRAINT "custom_agent_package_links_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "custom_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agent_package_links" ADD CONSTRAINT "custom_agent_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "custom_agent_public_share_package_links" ADD CONSTRAINT "custom_agent_public_share_package_links_public_share_id_fkey" FOREIGN KEY ("public_share_id") REFERENCES "custom_agent_public_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agent_public_share_package_links" ADD CONSTRAINT "custom_agent_public_share_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "skill_collection_package_links" ADD CONSTRAINT "skill_collection_package_links_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "skill_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collection_package_links" ADD CONSTRAINT "skill_collection_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "workspace_template_share_package_links" ADD CONSTRAINT "workspace_template_share_package_links_share_id_fkey" FOREIGN KEY ("share_id") REFERENCES "workspace_template_shares"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "workspace_template_share_package_links" ADD CONSTRAINT "workspace_template_share_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
