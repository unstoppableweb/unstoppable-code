-- CAN-8231: artifact posters and site page counts. A poster is a sidecar of
-- its revision, stored and encrypted like the content; its upload is a
-- second upload row that points at the content upload it belongs to.

-- AlterTable
ALTER TABLE "shared_artifact_revisions" ADD COLUMN     "page_count" INTEGER,
ADD COLUMN     "poster_byte_length" INTEGER,
ADD COLUMN     "poster_encrypted_data_key" TEXT,
ADD COLUMN     "poster_encryption_key_version" VARCHAR(32),
ADD COLUMN     "poster_hash" VARCHAR(64),
ADD COLUMN     "poster_media_type" VARCHAR(32),
ADD COLUMN     "poster_object_key" VARCHAR(512);

-- AlterTable
ALTER TABLE "shared_artifact_uploads" ADD COLUMN     "poster_for_upload_id" INTEGER,
ADD COLUMN     "site_page_count" INTEGER;

-- CreateIndex
CREATE INDEX "shared_artifact_revisions_poster_object_key_idx" ON "shared_artifact_revisions"("poster_object_key");

-- CreateIndex
CREATE UNIQUE INDEX "shared_artifact_uploads_poster_for_upload_id_key" ON "shared_artifact_uploads"("poster_for_upload_id");

-- AddForeignKey
ALTER TABLE "shared_artifact_uploads" ADD CONSTRAINT "shared_artifact_uploads_poster_for_upload_id_fkey" FOREIGN KEY ("poster_for_upload_id") REFERENCES "shared_artifact_uploads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A revision's poster columns are all set or all null, so a stored poster
-- always has the key, wrapped key and length the content route needs.
ALTER TABLE "shared_artifact_revisions" ADD CONSTRAINT "shared_artifact_revisions_poster_check" CHECK (
  (
    "poster_object_key" IS NULL AND "poster_encrypted_data_key" IS NULL
    AND "poster_encryption_key_version" IS NULL AND "poster_hash" IS NULL
    AND "poster_byte_length" IS NULL AND "poster_media_type" IS NULL
  ) OR (
    "poster_object_key" IS NOT NULL AND "poster_encrypted_data_key" IS NOT NULL
    AND "poster_encryption_key_version" IS NOT NULL AND "poster_hash" IS NOT NULL
    AND "poster_byte_length" IS NOT NULL AND "poster_byte_length" > 0
    AND "poster_media_type" IS NOT NULL
  )
);

-- A retired or cascaded revision queues its poster beside its content. A
-- poster upload is an upload row, so the upload branch already queues an
-- uncommitted one, and a committed one shares its key with its revision.
CREATE OR REPLACE FUNCTION "enqueue_shared_artifact_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
  artifact_key VARCHAR(512);
  poster_key VARCHAR(512);
BEGIN
  IF TG_TABLE_NAME = 'shared_artifact_revisions' THEN
    artifact_key := OLD."object_key";
    poster_key := OLD."poster_object_key";
  ELSIF OLD."status" <> 'COMMITTED' THEN
    artifact_key := OLD."object_key";
  END IF;

  IF artifact_key IS NOT NULL THEN
    INSERT INTO "shared_artifact_object_deletions" ("object_key")
    VALUES (artifact_key)
    ON CONFLICT ("object_key") DO NOTHING;
  END IF;
  IF poster_key IS NOT NULL THEN
    INSERT INTO "shared_artifact_object_deletions" ("object_key")
    VALUES (poster_key)
    ON CONFLICT ("object_key") DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
