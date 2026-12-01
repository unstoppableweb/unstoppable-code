-- Preserve one retry without exposing an unsynchronized original through the
-- legacy pending column. Old senders cannot see retry_capability_bundle_digest;
-- the marker and derivation also classify rows written by earlier pods.
ALTER TABLE "cloud_chats"
ADD COLUMN "pending_capability_bundle_retry" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "retry_capability_bundle_digest" VARCHAR(64),
ADD COLUMN "capability_retry_writer_epoch" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "cloud_chats"
ADD CONSTRAINT "cloud_chats_capability_retry_writer_epoch_nonnegative"
CHECK ("capability_retry_writer_epoch" >= 0),
ADD CONSTRAINT "cloud_chats_retry_digest_requires_marker"
CHECK (
  "retry_capability_bundle_digest" IS NULL
  OR "pending_capability_bundle_retry"
);

-- A degraded/original pair is derivable from immutable bundle payloads: sync
-- only removes file trees and appends blob-sync warnings. Keeping this at the
-- database boundary makes rolling deploys safe when an old pod updates the
-- digest/version columns without knowing about the retry marker.
CREATE FUNCTION "is_cloud_chat_capability_retry_pair"(
  "active_digest" VARCHAR(64),
  "pending_digest" VARCHAR(64)
) RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
  SELECT COALESCE((
    SELECT
      ("active"."payload" - 'fileTrees' - 'warnings') =
        ("pending"."payload" - 'fileTrees' - 'warnings')
      AND COALESCE(jsonb_array_length("active"."payload" -> 'fileTrees'), 0) <
        COALESCE(jsonb_array_length("pending"."payload" -> 'fileTrees'), 0)
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(
          COALESCE("active"."payload" -> 'warnings', '[]'::JSONB)
        ) AS "warning"("text")
        WHERE "warning"."text" LIKE 'file tree "%" blob sync failed; skipped'
           OR "warning"."text" LIKE
             'file tree "%" has unavailable capability blobs; skipped'
      )
    FROM "capability_bundles" AS "active"
    JOIN "capability_bundles" AS "pending"
      ON "pending"."digest" = "pending_digest"
    WHERE "active"."digest" = "active_digest"
  ), false);
$$;

CREATE FUNCTION "derive_cloud_chat_capability_retry"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Current writers advance this epoch on every capability-state transition,
    -- including explicit false-to-false retry intent. Old writers do not know
    -- the column and therefore leave it unchanged, allowing derivation below.
    IF NEW."capability_retry_writer_epoch" IS DISTINCT FROM
       OLD."capability_retry_writer_epoch" THEN
      RETURN NEW;
    END IF;

    -- New pods explicitly change the marker when retry intent changes.
    IF NEW."pending_capability_bundle_retry" IS DISTINCT FROM
       OLD."pending_capability_bundle_retry" THEN
      RETURN NEW;
    END IF;

    -- An old pod replacing/clearing the retained original is performing an
    -- ordinary stage, revert, or successful promotion. Do not classify a new
    -- pending digest as a retry merely because the active bundle is degraded.
    IF OLD."pending_capability_bundle_retry"
       AND NEW."pending_capability_bundle_digest" IS DISTINCT FROM
           OLD."pending_capability_bundle_digest" THEN
      NEW."pending_capability_bundle_retry" := false;
      NEW."retry_capability_bundle_digest" := NULL;
      RETURN NEW;
    END IF;
  END IF;

  NEW."pending_capability_bundle_retry" :=
    "is_cloud_chat_capability_retry_pair"(
      NEW."active_capability_bundle_digest",
      NEW."pending_capability_bundle_digest"
    );
  RETURN NEW;
END;
$$;

CREATE TRIGGER "cloud_chats_capability_retry_derive"
BEFORE INSERT OR UPDATE OF
  "active_capability_bundle_digest",
  "pending_capability_bundle_digest",
  "pending_capability_bundle_retry",
  "capability_retry_writer_epoch"
ON "cloud_chats"
FOR EACH ROW
EXECUTE FUNCTION "derive_cloud_chat_capability_retry"();

-- Backfill any degraded/original pairs written before this migration landed.
UPDATE "cloud_chats" AS "chat"
SET "pending_capability_bundle_retry" =
  "is_cloud_chat_capability_retry_pair"(
    "chat"."active_capability_bundle_digest",
    "chat"."pending_capability_bundle_digest"
  )
WHERE "chat"."active_capability_bundle_digest" IS NOT NULL
  AND "chat"."pending_capability_bundle_digest" IS NOT NULL;
