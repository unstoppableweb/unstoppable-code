-- CreateTable
CREATE TABLE "cloud_chat_feed_scopes" (
    "id" SERIAL NOT NULL,
    "cloud_chat_id" INTEGER NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chat_feed_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_chat_feed_batches" (
    "id" BIGSERIAL NOT NULL,
    "scope_id" INTEGER NOT NULL,
    "revision" BIGINT NOT NULL,
    "chat_external_id" UUID NOT NULL,
    "changed" TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_chat_feed_batches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_chat_feed_scopes_cloud_chat_id_key" ON "cloud_chat_feed_scopes"("cloud_chat_id");

-- CreateIndex
CREATE INDEX "cloud_chat_feed_batches_created_at_idx" ON "cloud_chat_feed_batches"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_chat_feed_batches_scope_id_revision_key" ON "cloud_chat_feed_batches"("scope_id", "revision");

-- AddForeignKey
ALTER TABLE "cloud_chat_feed_scopes" ADD CONSTRAINT "cloud_chat_feed_scopes_cloud_chat_id_fkey" FOREIGN KEY ("cloud_chat_id") REFERENCES "cloud_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_chat_feed_batches" ADD CONSTRAINT "cloud_chat_feed_batches_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "cloud_chat_feed_scopes"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One batch per committed change to a chat's tab-visible columns (CAN-5476):
-- the task's revision moves by one and the scope's listeners are notified.
-- The scope is the task's root chat; the protocol change is built when served.
CREATE FUNCTION "cloud_chat_feed_append"(
  "root_external_id" UUID,
  "chat_external_id" UUID,
  "changed" TEXT[]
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
  INSERT INTO "cloud_chat_feed_batches" ("scope_id", "revision", "chat_external_id", "changed")
  VALUES ("scope"."id", "scope"."revision", "chat_external_id", "changed");
  PERFORM pg_notify('cloud_chat_feed', "root_external_id"::TEXT);
END;
$$;

CREATE FUNCTION "cloud_chat_feed_record"() RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  "changed" TEXT[] := '{}';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."provisioning_state" <> 'READY' THEN
      RETURN NULL;
    END IF;
    "changed" := ARRAY['provisioning_state'];
  ELSE
    -- A chat that is not and was not ready was never a visible tab.
    IF OLD."provisioning_state" <> 'READY' AND NEW."provisioning_state" <> 'READY' THEN
      RETURN NULL;
    END IF;
    IF OLD."provisioning_state" IS DISTINCT FROM NEW."provisioning_state" THEN
      "changed" := "changed" || 'provisioning_state'::TEXT;
    END IF;
    IF OLD."title" IS DISTINCT FROM NEW."title" THEN
      "changed" := "changed" || 'title'::TEXT;
    END IF;
    IF OLD."model_definition_id" IS DISTINCT FROM NEW."model_definition_id" THEN
      "changed" := "changed" || 'model_definition_id'::TEXT;
    END IF;
    IF OLD."archived_at" IS DISTINCT FROM NEW."archived_at" THEN
      "changed" := "changed" || 'archived_at'::TEXT;
    END IF;
    IF OLD."purged_at" IS DISTINCT FROM NEW."purged_at" THEN
      "changed" := "changed" || 'purged_at'::TEXT;
    END IF;
    IF OLD."core_agent_session_id" IS DISTINCT FROM NEW."core_agent_session_id" THEN
      "changed" := "changed" || 'core_agent_session_id'::TEXT;
    END IF;
    IF OLD."task_chat_external_id" IS DISTINCT FROM NEW."task_chat_external_id" THEN
      "changed" := "changed" || 'task_chat_external_id'::TEXT;
      -- The chat left its old task (a tab promoted when the root closed).
      PERFORM "cloud_chat_feed_append"(
        COALESCE(OLD."task_chat_external_id", OLD."external_id"),
        NEW."external_id",
        "changed"
      );
    END IF;
    IF cardinality("changed") = 0 THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM "cloud_chat_feed_append"(
    COALESCE(NEW."task_chat_external_id", NEW."external_id"),
    NEW."external_id",
    "changed"
  );
  RETURN NULL;
END;
$$;

-- Deferred to commit: the scope row is locked only once the writer holds
-- every chat row it will touch, so concurrent chat writes cannot deadlock on
-- it, and listeners are notified of committed batches only.
CREATE CONSTRAINT TRIGGER "cloud_chat_feed_record"
AFTER INSERT OR UPDATE OF
  "provisioning_state",
  "title",
  "model_definition_id",
  "archived_at",
  "purged_at",
  "core_agent_session_id",
  "task_chat_external_id"
ON "cloud_chats"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION "cloud_chat_feed_record"();
