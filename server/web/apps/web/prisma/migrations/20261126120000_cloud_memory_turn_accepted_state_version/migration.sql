BEGIN;

-- Core assigns acceptedStateVersion under its session row lock, so it orders
-- owner sends of one session by acceptance, whatever order their receipts are
-- written in. Earlier receipts carry no such order and keep NULL; the
-- admission fence refuses a session that still holds one.
ALTER TABLE cloud_memory_turn_admissions ADD COLUMN core_accepted_state_version BIGINT;
-- NOT VALID leaves existing rows NULL. Every new or updated row needs a
-- positive version, so a writer without one cannot add an unordered receipt.
ALTER TABLE cloud_memory_turn_admissions
  ADD CONSTRAINT cloud_memory_turn_admissions_accepted_state_version_check
  CHECK (core_accepted_state_version IS NOT NULL AND core_accepted_state_version > 0) NOT VALID;
CREATE UNIQUE INDEX cloud_memory_turn_admissions_version_key
  ON cloud_memory_turn_admissions(cloud_chat_id, core_session_id, core_accepted_state_version);

CREATE OR REPLACE FUNCTION enforce_cloud_memory_turn_provenance() RETURNS trigger AS $$
BEGIN
  IF NEW.cloud_chat_id IS DISTINCT FROM OLD.cloud_chat_id OR
     NEW.core_session_id IS DISTINCT FROM OLD.core_session_id OR
     NEW.client_request_id IS DISTINCT FROM OLD.client_request_id OR
     NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id OR
     NEW.core_turn_id IS DISTINCT FROM OLD.core_turn_id OR
     NEW.core_turn_revision IS DISTINCT FROM OLD.core_turn_revision OR
     NEW.core_message_id IS DISTINCT FROM OLD.core_message_id OR
     NEW.core_accepted_state_version IS DISTINCT FROM OLD.core_accepted_state_version THEN
    RAISE EXCEPTION 'Cloud memory request provenance is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMIT;
