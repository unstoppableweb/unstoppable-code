-- CAN-6766: the web core reports each cloud chat's sandbox state.
--
-- Additive and nullable: a null state reads as unknown, so rows written
-- before this migration and old pods that never write it stay correct.
CREATE TYPE "CloudChatSandboxState" AS ENUM ('ASLEEP', 'WAKING', 'READY', 'UNKNOWN');

ALTER TABLE "cloud_chats"
  ADD COLUMN "sandbox_state" "CloudChatSandboxState",
  ADD COLUMN "sandbox_state_at" TIMESTAMP(3);

-- The chat feed records sandbox_state changes, so a state written on one
-- instance reaches every instance's chat event stream. The function is the
-- 20261102120000_add_cloud_chat_feed one plus the sandbox_state check.
CREATE OR REPLACE FUNCTION "cloud_chat_feed_record"() RETURNS TRIGGER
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
    IF OLD."sandbox_state" IS DISTINCT FROM NEW."sandbox_state" THEN
      "changed" := "changed" || 'sandbox_state'::TEXT;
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

DROP TRIGGER "cloud_chat_feed_record" ON "cloud_chats";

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
  "task_chat_external_id",
  "sandbox_state"
ON "cloud_chats"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION "cloud_chat_feed_record"();
