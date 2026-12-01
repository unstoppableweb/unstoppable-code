-- AlterTable
ALTER TABLE "cloud_chat_feed_batches" ADD COLUMN     "interaction_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];


-- A batch may now carry the Core questions it raised or settled (CAN-5709).
-- As in 20261102180000_add_cloud_chat_feed_fold: a five-argument append and a
-- seven-argument fold with no defaults, so no older call becomes ambiguous,
-- and the older signatures are replaced in place to delegate, so a running
-- older build keeps writing through them during and after the rollout.
CREATE FUNCTION "cloud_chat_feed_append"(
  "root_external_id" UUID,
  "chat_external_id" UUID,
  "changed" TEXT[],
  "core_message_ids" TEXT[],
  "interaction_ids" TEXT[]
) RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  "root_id" INTEGER;
  "scope" RECORD;
BEGIN
  SELECT "id" INTO "root_id" FROM "cloud_chats" WHERE "external_id" = "root_external_id";
  -- The root is gone with its scope (a cascaded delete); nothing to follow.
  IF "root_id" IS NULL THEN
    RETURN;
  END IF;
  UPDATE "cloud_chat_feed_scopes"
  SET "revision" = "revision" + 1, "updated_at" = CURRENT_TIMESTAMP
  WHERE "cloud_chat_id" = "root_id"
  RETURNING "id", "revision" INTO "scope";
  IF NOT FOUND THEN
    -- The task's first change. Lock the root before the scope's unique key,
    -- as the insert's foreign key would only after it: a writer holding the
    -- root (a session rebind) then creates the scope first instead of
    -- deadlocking on this transaction's uncommitted key.
    PERFORM 1 FROM "cloud_chats" WHERE "id" = "root_id" FOR KEY SHARE;
    IF NOT FOUND THEN
      RETURN;
    END IF;
    INSERT INTO "cloud_chat_feed_scopes" ("cloud_chat_id", "revision")
    VALUES ("root_id", 1)
    ON CONFLICT ("cloud_chat_id") DO UPDATE
      SET "revision" = "cloud_chat_feed_scopes"."revision" + 1,
          "updated_at" = CURRENT_TIMESTAMP
    RETURNING "id", "revision" INTO "scope";
  END IF;
  INSERT INTO "cloud_chat_feed_batches" ("scope_id", "revision", "chat_external_id", "changed", "core_message_ids", "interaction_ids")
  VALUES ("scope"."id", "scope"."revision", "chat_external_id", "changed", "core_message_ids", "interaction_ids");
  PERFORM pg_notify('cloud_chat_feed', "root_external_id"::TEXT);
END;
$$;

CREATE OR REPLACE FUNCTION "cloud_chat_feed_append"(
  "root_external_id" UUID,
  "chat_external_id" UUID,
  "changed" TEXT[],
  "core_message_ids" TEXT[]
) RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM "cloud_chat_feed_append"("root_external_id", "chat_external_id", "changed", "core_message_ids", '{}'::TEXT[]);
END;
$$;

-- As the six-argument fold, appending the batch's questions too.
CREATE FUNCTION "cloud_chat_feed_fold"(
  "chat_external_id" UUID,
  "session_id" TEXT,
  "after_from" BIGINT,
  "after_to" BIGINT,
  "changed" TEXT[],
  "message_ids" TEXT[],
  "interaction_ids" TEXT[]
) RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  "chat" RECORD;
BEGIN
  SELECT "id", COALESCE("task_chat_external_id", "external_id") AS "root"
  INTO "chat"
  FROM "cloud_chats" WHERE "external_id" = "chat_external_id";
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;
  IF "after_from" IS NULL THEN
    INSERT INTO "cloud_chat_feed_watermarks" ("cloud_chat_id", "core_session_id", "core_event_after")
    VALUES ("chat"."id", "session_id", "after_to")
    ON CONFLICT ("cloud_chat_id") DO UPDATE
      SET "core_session_id" = EXCLUDED."core_session_id",
          "core_event_after" = EXCLUDED."core_event_after",
          "updated_at" = CURRENT_TIMESTAMP
      WHERE "cloud_chat_feed_watermarks"."core_session_id" <> EXCLUDED."core_session_id";
  ELSE
    UPDATE "cloud_chat_feed_watermarks"
    SET "core_event_after" = "after_to", "updated_at" = CURRENT_TIMESTAMP
    WHERE "cloud_chat_id" = "chat"."id"
      AND "core_session_id" = "session_id"
      AND "core_event_after" = "after_from";
  END IF;
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;
  IF "changed" IS NOT NULL THEN
    PERFORM "cloud_chat_feed_append"("chat"."root", "chat_external_id", "changed", COALESCE("message_ids", '{}'::TEXT[]), COALESCE("interaction_ids", '{}'::TEXT[]));
  END IF;
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION "cloud_chat_feed_fold"(
  "chat_external_id" UUID,
  "session_id" TEXT,
  "after_from" BIGINT,
  "after_to" BIGINT,
  "changed" TEXT[],
  "message_ids" TEXT[]
) RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN "cloud_chat_feed_fold"("chat_external_id", "session_id", "after_from", "after_to", "changed", "message_ids", '{}'::TEXT[]);
END;
$$;
