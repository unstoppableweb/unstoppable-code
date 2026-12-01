-- PUBLICATION REVIEW: transcript_turns is published with an explicit column
-- list. body_archive_key, body_archived_at, and body_plaintext_bytes are
-- intentionally operational-only and are not added to datastream_publication.
ALTER TABLE "transcript_turns"
  ADD COLUMN "body_archive_key" VARCHAR(512),
  ADD COLUMN "body_archived_at" TIMESTAMP(3),
  ADD COLUMN "body_plaintext_bytes" INTEGER;

CREATE TABLE "transcript_archive_object_deletions" (
  "id" SERIAL NOT NULL,
  "object_key" VARCHAR(512) NOT NULL,
  "status" "SharedContainerObjectDeletionStatus" NOT NULL DEFAULT 'PENDING',
  "eligible_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP + INTERVAL '24 hours',
  "locked_until" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "transient_attempts" INTEGER NOT NULL DEFAULT 0,
  "first_transient_failure_at" TIMESTAMP(3),
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transcript_archive_object_deletions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "transcript_archive_object_deletions_eligible_after_check"
    CHECK ("eligible_after" >= "created_at" + INTERVAL '24 hours')
);

CREATE UNIQUE INDEX "transcript_archive_object_deletions_object_key_key"
  ON "transcript_archive_object_deletions"("object_key");
CREATE INDEX "transcript_archive_object_deletions_status_eligible_after_idx"
  ON "transcript_archive_object_deletions"("status", "eligible_after");

CREATE FUNCTION "enqueue_transcript_archive_object_deletion"() RETURNS TRIGGER AS $$
DECLARE
  archive_key VARCHAR(512);
BEGIN
  IF TG_OP = 'DELETE' THEN
    archive_key := OLD."body_archive_key";
  ELSIF OLD."body_archive_key" IS DISTINCT FROM NEW."body_archive_key" THEN
    archive_key := OLD."body_archive_key";
  END IF;

  IF archive_key IS NOT NULL THEN
    INSERT INTO "transcript_archive_object_deletions" ("object_key")
    VALUES (archive_key)
    ON CONFLICT ("object_key") DO UPDATE SET
      "status" = 'PENDING',
      "eligible_after" = LEAST(
        "transcript_archive_object_deletions"."eligible_after",
        EXCLUDED."eligible_after"
      ),
      "locked_until" = NULL,
      "last_error" = NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "transcript_turn_archive_delete_enqueue"
BEFORE DELETE ON "transcript_turns"
FOR EACH ROW EXECUTE FUNCTION "enqueue_transcript_archive_object_deletion"();

CREATE TRIGGER "transcript_turn_archive_pointer_enqueue"
BEFORE UPDATE OF "body_archive_key" ON "transcript_turns"
FOR EACH ROW EXECUTE FUNCTION "enqueue_transcript_archive_object_deletion"();
