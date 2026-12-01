BEGIN;

-- No legacy backfill: absent bindings and isolation evidence remain unqualified.
ALTER TABLE cloud_workspaces ADD COLUMN memory_project_binding JSONB;
ALTER TABLE cloud_chats ADD COLUMN memory_isolation_session_id TEXT,
  ADD COLUMN memory_isolation_sandbox_id TEXT,
  ADD COLUMN memory_isolation_provider_session_id TEXT,
  ADD COLUMN memory_isolation_invalidated BOOLEAN NOT NULL DEFAULT TRUE;
-- Existing rows keep TRUE; only new chats can acquire fresh evidence.
ALTER TABLE cloud_chats ALTER COLUMN memory_isolation_invalidated SET DEFAULT FALSE;
CREATE TABLE cloud_memory_turn_admissions (
  id SERIAL PRIMARY KEY,
  cloud_chat_id INTEGER NOT NULL REFERENCES cloud_chats(id) ON DELETE CASCADE,
  core_session_id TEXT NOT NULL,
  client_request_id VARCHAR(512) NOT NULL,
  actor_user_id INTEGER NOT NULL,
  core_turn_id TEXT NOT NULL,
  core_turn_revision INTEGER NOT NULL CHECK (core_turn_revision > 0),
  core_message_id TEXT NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT cloud_memory_turn_admissions_request_key UNIQUE (cloud_chat_id, core_session_id, client_request_id),
  CONSTRAINT cloud_memory_turn_admissions_turn_key UNIQUE (cloud_chat_id, core_session_id, core_turn_id),
  CONSTRAINT cloud_memory_turn_admissions_message_key UNIQUE (cloud_chat_id, core_session_id, core_message_id)
);

CREATE INDEX cloud_chats_bound_core_sandbox_id_idx ON cloud_chats(bound_core_sandbox_id);
CREATE INDEX cloud_workspaces_core_sandbox_id_idx ON cloud_workspaces(core_sandbox_id);

CREATE FUNCTION enforce_cloud_memory_isolation_lifetime() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.memory_isolation_invalidated AND NOT NEW.memory_isolation_invalidated THEN
      RAISE EXCEPTION 'Cloud memory isolation invalidation is permanent' USING ERRCODE = '23514';
    END IF;
    IF NEW.archived_at IS DISTINCT FROM OLD.archived_at OR
       NEW.purged_at IS DISTINCT FROM OLD.purged_at OR
       NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR
       (OLD.core_agent_session_id <> '' AND NEW.core_agent_session_id IS DISTINCT FROM OLD.core_agent_session_id) OR
       (OLD.bound_core_sandbox_id IS NOT NULL AND NEW.bound_core_sandbox_id IS DISTINCT FROM OLD.bound_core_sandbox_id) THEN
      NEW.memory_isolation_invalidated := TRUE;
      NEW.memory_isolation_session_id := NULL;
      NEW.memory_isolation_sandbox_id := NULL;
      NEW.memory_isolation_provider_session_id := NULL;
    END IF;
    IF OLD.memory_isolation_provider_session_id IS NOT NULL AND
       NOT NEW.memory_isolation_invalidated AND
       NEW.memory_isolation_provider_session_id IS DISTINCT FROM OLD.memory_isolation_provider_session_id THEN
      RAISE EXCEPTION 'Original cloud memory generation is immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.memory_isolation_invalidated AND (
    NEW.memory_isolation_session_id IS NOT NULL OR
    NEW.memory_isolation_sandbox_id IS NOT NULL OR
    NEW.memory_isolation_provider_session_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Invalidated cloud memory isolation cannot be qualified' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER cloud_memory_isolation_lifetime_guard
BEFORE INSERT OR UPDATE ON cloud_chats
FOR EACH ROW EXECUTE FUNCTION enforce_cloud_memory_isolation_lifetime();

CREATE FUNCTION enforce_cloud_memory_exclusive_sandbox() RETURNS trigger AS $$
DECLARE
  workspace_sandbox TEXT;
  workspace_kind TEXT;
  target_sandbox TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.memory_used_at IS NOT NULL AND (
      NEW.core_agent_session_id IS DISTINCT FROM OLD.core_agent_session_id OR
      NEW.bound_core_sandbox_id IS DISTINCT FROM OLD.bound_core_sandbox_id OR
      NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    ) THEN
      RAISE EXCEPTION 'Exposed memory requires a new qualified execution' USING ERRCODE = '23514';
    END IF;
    -- Session-only writers already hold this chat row. Attachment was checked
    -- at claim time, so these writes must take neither workspace nor sibling locks.
    IF NEW.workspace_id = OLD.workspace_id AND
       NEW.bound_core_sandbox_id IS NOT DISTINCT FROM OLD.bound_core_sandbox_id AND
       NEW.memory_used_at IS NOT DISTINCT FROM OLD.memory_used_at THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT core_sandbox_id, execution_kind::text INTO workspace_sandbox, workspace_kind
    FROM cloud_workspaces WHERE id = NEW.workspace_id FOR UPDATE;
  target_sandbox := CASE WHEN workspace_kind = 'REPOSITORY'
    THEN NEW.bound_core_sandbox_id ELSE workspace_sandbox END;
  IF NEW.memory_used_at IS NOT NULL AND (
    NEW.memory_isolation_provider_session_id IS NULL OR
    NEW.memory_isolation_session_id IS DISTINCT FROM NEW.core_agent_session_id OR
    NEW.memory_isolation_sandbox_id IS DISTINCT FROM target_sandbox
  ) THEN
    RAISE EXCEPTION 'Private memory isolation is no longer qualified' USING ERRCODE = '23514';
  END IF;
  IF target_sandbox IS NOT NULL AND EXISTS (
    SELECT 1 FROM cloud_chats c
      WHERE c.id <> NEW.id AND c.bound_core_sandbox_id = target_sandbox
        AND (NEW.memory_used_at IS NOT NULL OR c.memory_used_at IS NOT NULL)
    UNION ALL
    SELECT 1 FROM cloud_workspaces w JOIN cloud_chats c ON c.workspace_id = w.id
      WHERE c.id <> NEW.id AND w.execution_kind::text = 'COWORK'
        AND w.core_sandbox_id = target_sandbox
        AND (NEW.memory_used_at IS NOT NULL OR c.memory_used_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Private memory requires an exclusive sandbox' USING ERRCODE = '23514';
  END IF;
  IF target_sandbox IS NOT NULL AND EXISTS (
    SELECT 1 FROM cloud_chats c
      WHERE c.id <> NEW.id AND c.bound_core_sandbox_id = target_sandbox
    UNION ALL
    SELECT 1 FROM cloud_workspaces w JOIN cloud_chats c ON c.workspace_id = w.id
      WHERE c.id <> NEW.id AND w.execution_kind::text = 'COWORK'
        AND w.core_sandbox_id = target_sandbox
  ) THEN
    UPDATE cloud_chats c SET memory_isolation_invalidated = TRUE, memory_isolation_session_id = NULL, memory_isolation_sandbox_id = NULL, memory_isolation_provider_session_id = NULL
      WHERE c.id <> NEW.id AND NOT c.memory_isolation_invalidated AND c.id IN (
        SELECT id FROM cloud_chats WHERE bound_core_sandbox_id = target_sandbox
        UNION ALL
        SELECT sibling.id FROM cloud_workspaces w JOIN cloud_chats sibling ON sibling.workspace_id = w.id
          WHERE w.execution_kind::text = 'COWORK' AND w.core_sandbox_id = target_sandbox
      );
    NEW.memory_isolation_invalidated := TRUE;
    NEW.memory_isolation_session_id := NULL;
    NEW.memory_isolation_sandbox_id := NULL;
    NEW.memory_isolation_provider_session_id := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION invalidate_cloud_memory_shared_context() RETURNS trigger AS $$
BEGIN
  UPDATE cloud_chats SET memory_isolation_invalidated = TRUE, memory_isolation_session_id = NULL, memory_isolation_sandbox_id = NULL, memory_isolation_provider_session_id = NULL
    WHERE id = NEW.cloud_chat_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION invalidate_cloud_memory_workspace_context() RETURNS trigger AS $$
BEGIN
  IF NEW.core_sandbox_id IS DISTINCT FROM OLD.core_sandbox_id OR
     NEW.archived_at IS DISTINCT FROM OLD.archived_at OR
     NEW.owner_organization_id IS DISTINCT FROM OLD.owner_organization_id THEN
    UPDATE cloud_chats c SET memory_isolation_invalidated = memory_isolation_invalidated OR NOT (
      -- The normal create binds its first sandbox before Core mints a session.
      -- This is initialization, unlike archive/restore or replacement of a HOME.
      OLD.core_sandbox_id IS NULL AND NEW.core_sandbox_id IS NOT NULL AND
      NEW.archived_at IS NOT DISTINCT FROM OLD.archived_at AND
      NEW.owner_organization_id IS NOT DISTINCT FROM OLD.owner_organization_id AND
      core_agent_session_id = '' AND core_provisioning_tracked AND
      NOT EXISTS (SELECT 1 FROM cloud_chats sibling WHERE sibling.workspace_id = NEW.id AND sibling.id <> c.id)
    ), memory_isolation_session_id = NULL, memory_isolation_sandbox_id = NULL, memory_isolation_provider_session_id = NULL
      WHERE workspace_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION invalidate_cloud_memory_worktree_context() RETURNS trigger AS $$
BEGIN
  IF NEW.core_sandbox_id IS DISTINCT FROM OLD.core_sandbox_id OR
     NEW.state IS DISTINCT FROM OLD.state OR
     NEW.sandbox_recovery_needed_at IS DISTINCT FROM OLD.sandbox_recovery_needed_at THEN
    UPDATE cloud_chats SET memory_isolation_invalidated = TRUE, memory_isolation_session_id = NULL, memory_isolation_sandbox_id = NULL, memory_isolation_provider_session_id = NULL
      WHERE cloud_worktree_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cloud_memory_exclusive_sandbox_guard
BEFORE INSERT OR UPDATE OF memory_used_at, core_agent_session_id, bound_core_sandbox_id, workspace_id ON cloud_chats
FOR EACH ROW EXECUTE FUNCTION enforce_cloud_memory_exclusive_sandbox();

CREATE TRIGGER cloud_memory_shared_context_guard
AFTER INSERT OR UPDATE OF cloud_chat_id ON shared_containers
FOR EACH ROW EXECUTE FUNCTION invalidate_cloud_memory_shared_context();

CREATE TRIGGER cloud_memory_workspace_context_guard
AFTER UPDATE OF core_sandbox_id, archived_at, owner_organization_id ON cloud_workspaces
FOR EACH ROW EXECUTE FUNCTION invalidate_cloud_memory_workspace_context();

CREATE TRIGGER cloud_memory_worktree_context_guard
AFTER UPDATE OF core_sandbox_id, state, sandbox_recovery_needed_at ON cloud_worktrees
FOR EACH ROW EXECUTE FUNCTION invalidate_cloud_memory_worktree_context();

CREATE FUNCTION enforce_cloud_memory_turn_provenance() RETURNS trigger AS $$
BEGIN
  IF NEW.cloud_chat_id IS DISTINCT FROM OLD.cloud_chat_id OR
     NEW.core_session_id IS DISTINCT FROM OLD.core_session_id OR
     NEW.client_request_id IS DISTINCT FROM OLD.client_request_id OR
     NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id OR
     NEW.core_turn_id IS DISTINCT FROM OLD.core_turn_id OR
     NEW.core_turn_revision IS DISTINCT FROM OLD.core_turn_revision OR
     NEW.core_message_id IS DISTINCT FROM OLD.core_message_id THEN
    RAISE EXCEPTION 'Cloud memory request provenance is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER cloud_memory_turn_provenance_guard
BEFORE UPDATE ON cloud_memory_turn_admissions
FOR EACH ROW EXECUTE FUNCTION enforce_cloud_memory_turn_provenance();

COMMIT;
