ALTER TABLE "skill_collections"
  ADD COLUMN "saved_from_collection_id" INTEGER,
  ADD COLUMN "saved_from_content_hash" VARCHAR(64),
  ADD COLUMN "saved_from_package_digest" VARCHAR(64) NOT NULL DEFAULT '';

CREATE UNIQUE INDEX "skill_collections_saved_copy_identity_key"
  ON "skill_collections"("owner_user_id", "saved_from_collection_id", "saved_from_content_hash", "saved_from_package_digest");
CREATE INDEX "skill_collections_saved_from_collection_id_idx"
  ON "skill_collections"("saved_from_collection_id");
ALTER TABLE "skill_collections"
  ADD CONSTRAINT "skill_collections_saved_from_collection_id_fkey"
  FOREIGN KEY ("saved_from_collection_id") REFERENCES "skill_collections"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "skill_collection_public_shares" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL,
  "pinned_raw_collection" TEXT NOT NULL,
  "pinned_content_hash" VARCHAR(64) NOT NULL,
  "pinned_name" VARCHAR(256) NOT NULL,
  "pinned_description" TEXT NOT NULL DEFAULT '',
  "pinned_skill_count" INTEGER NOT NULL DEFAULT 0,
  "pinned_plugin_count" INTEGER NOT NULL DEFAULT 0,
  "pinned_custom_skill_count" INTEGER NOT NULL DEFAULT 0,
  "pinned_custom_skills" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "view_count" INTEGER NOT NULL DEFAULT 0,
  "install_count" INTEGER NOT NULL DEFAULT 0,
  "collection_id" INTEGER NOT NULL,
  "published_by_user_id" INTEGER,
  CONSTRAINT "skill_collection_public_shares_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "skill_collection_public_shares_external_id_key"
  ON "skill_collection_public_shares"("external_id");
CREATE UNIQUE INDEX "skill_collection_public_shares_collection_id_key"
  ON "skill_collection_public_shares"("collection_id");
CREATE INDEX "skill_collection_public_shares_published_by_user_id_idx"
  ON "skill_collection_public_shares"("published_by_user_id");
CREATE INDEX "skill_collection_public_shares_popularity_idx"
  ON "skill_collection_public_shares"("view_count", "updated_at", "external_id");

ALTER TABLE "skill_collection_public_shares"
  ADD CONSTRAINT "skill_collection_public_shares_collection_id_fkey"
  FOREIGN KEY ("collection_id") REFERENCES "skill_collections"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collection_public_shares"
  ADD CONSTRAINT "skill_collection_public_shares_published_by_user_id_fkey"
  FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "skill_collection_public_share_package_links" (
  "public_share_id" INTEGER NOT NULL,
  "package_id" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "skill_collection_public_share_package_links_pkey" PRIMARY KEY ("public_share_id")
);

CREATE INDEX "skill_collection_public_share_package_links_package_id_idx"
  ON "skill_collection_public_share_package_links"("package_id");
ALTER TABLE "skill_collection_public_share_package_links"
  ADD CONSTRAINT "skill_collection_public_share_package_links_public_share_id_fkey"
  FOREIGN KEY ("public_share_id") REFERENCES "skill_collection_public_shares"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_collection_public_share_package_links"
  ADD CONSTRAINT "skill_collection_public_share_package_links_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "pipeline_packages"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
