ALTER TABLE "memory_sync_settings" ADD COLUMN "cloud_agent_use_allowed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "cloud_chats" ADD COLUMN "memory_used_at" TIMESTAMP(3);

-- The exposure fence cannot be cleared. Delivery must set it before sending
-- bytes, under the same chat-row lock the sharing transaction takes.
CREATE FUNCTION enforce_cloud_chat_memory_exposure() RETURNS trigger AS $$
BEGIN
  IF OLD.memory_used_at IS NOT NULL AND NEW.memory_used_at IS DISTINCT FROM OLD.memory_used_at THEN
    RAISE EXCEPTION 'Cloud chat memory exposure cannot be cleared';
  END IF;
  IF OLD.memory_used_at IS NULL AND NEW.memory_used_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM shared_containers WHERE cloud_chat_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Shared cloud chats cannot receive private memory';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER cloud_chat_memory_exposure_guard
BEFORE UPDATE OF memory_used_at ON cloud_chats
FOR EACH ROW EXECUTE FUNCTION enforce_cloud_chat_memory_exposure();
