CREATE TABLE "release_notes" (
  "id" SERIAL NOT NULL,
  "version" VARCHAR(64) NOT NULL,
  "major" BIGINT NOT NULL,
  "minor" BIGINT NOT NULL,
  "patch" BIGINT NOT NULL,
  "approved_content" TEXT,
  "approved_sha" VARCHAR(40),
  "shipped_sha" VARCHAR(40),
  "released_at" DATE,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "release_notes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "release_notes_version_key" ON "release_notes"("version");
CREATE INDEX "release_notes_major_minor_patch_idx" ON "release_notes"("major", "minor", "patch");
CREATE TABLE "release_note_revisions" (
  "id" SERIAL NOT NULL,
  "release_note_id" INTEGER NOT NULL,
  "revision" INTEGER NOT NULL,
  "operation" VARCHAR(16) NOT NULL,
  "workflow_run" VARCHAR(64) NOT NULL,
  "snapshot" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "release_note_revisions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "release_note_revisions_release_note_id_revision_key" ON "release_note_revisions"("release_note_id", "revision");
ALTER TABLE "release_note_revisions" ADD CONSTRAINT "release_note_revisions_release_note_id_fkey" FOREIGN KEY ("release_note_id") REFERENCES "release_notes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
