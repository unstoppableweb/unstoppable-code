-- Notes remain operational data, excluded from the Datastream publication.
ALTER TABLE "release_notes"
  ADD COLUMN "draft_content" TEXT,
  ADD COLUMN "draft_sha" VARCHAR(40),
  ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "deleted_at" TIMESTAMP(3);
ALTER TABLE "release_note_revisions" ADD COLUMN "actor" VARCHAR(128);
UPDATE "release_notes" SET "draft_content" = "approved_content", "draft_sha" = "approved_sha";
