-- AlterTable
ALTER TABLE "cloud_chat_feed_batches" ADD COLUMN     "core_message_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "cloud_chat_feed_watermarks" (
    "id" SERIAL NOT NULL,
    "cloud_chat_id" INTEGER NOT NULL,
    "core_session_id" TEXT NOT NULL,
    "core_event_after" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chat_feed_watermarks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_chat_feed_watermarks_cloud_chat_id_key" ON "cloud_chat_feed_watermarks"("cloud_chat_id");

-- AddForeignKey
ALTER TABLE "cloud_chat_feed_watermarks" ADD CONSTRAINT "cloud_chat_feed_watermarks_cloud_chat_id_fkey" FOREIGN KEY ("cloud_chat_id") REFERENCES "cloud_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A batch may now carry the Core messages it upserted (CAN-5476 part 3).
-- A four-argument overload with no default, so the trigger's three-argument
-- call never becomes ambiguous; the three-argument function is replaced in
-- place below, so no write ever finds it missing.
CREATE FUNCTION "cloud_chat_feed_append"(
  "root_external_id" UUID,
  "chat_external_id" UUID,
  "changed" TEXT[],
  "core_message_ids" TEXT[]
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
  INSERT INTO "cloud_chat_feed_batches" ("scope_id", "revision", "chat_external_id", "changed", "core_message_ids")
  VALUES ("scope"."id", "scope"."revision", "chat_external_id", "changed", "core_message_ids");
  PERFORM pg_notify('cloud_chat_feed', "root_external_id"::TEXT);
END;
$$;

CREATE OR REPLACE FUNCTION "cloud_chat_feed_append"(
  "root_external_id" UUID,
  "chat_external_id" UUID,
  "changed" TEXT[]
) RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM "cloud_chat_feed_append"("root_external_id", "chat_external_id", "changed", '{}'::TEXT[]);
END;
$$;

-- Moves a chat's Core event watermark from `after_from` to `after_to` and,
-- unless `changed` is null, appends one batch in the chat's task, in one
-- transaction. A null `after_from` starts the watermark, or restarts it in a
-- new Core session. Returns false, recording nothing, when the watermark
-- already moved (another follower folded these events) or the chat is gone.
CREATE FUNCTION "cloud_chat_feed_fold"(
  "chat_external_id" UUID,
  "session_id" TEXT,
  "after_from" BIGINT,
  "after_to" BIGINT,
  "changed" TEXT[],
  "message_ids" TEXT[]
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
    PERFORM "cloud_chat_feed_append"("chat"."root", "chat_external_id", "changed", COALESCE("message_ids", '{}'::TEXT[]));
  END IF;
  RETURN TRUE;
END;
$$;
