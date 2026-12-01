-- Tasks policies are a new surface generation. Revoke every live grant rather
-- than translating authority from the previous cloud/remote access model.
-- A single statement keeps status, token revocation, and audit events atomic.
DO $$
DECLARE
  connection RECORD;
  migration_now TIMESTAMPTZ := CURRENT_TIMESTAMP;
  audit_details JSONB;
BEGIN
  FOR connection IN
    SELECT c.id, c.revision, c.active_token_family_id,
           u.external_id AS user_external_id, client.client_id
    FROM agent_connections c
    JOIN users u ON u.id = c.user_id
    JOIN oauth_clients client ON client.id = c.oauth_client_id
    WHERE c.server = 'TASKS' AND c.status IN ('ACTIVE', 'PAUSED')
    FOR UPDATE OF c
  LOOP
    UPDATE agent_connections
    SET status = 'REVOKED', revision = connection.revision + 1,
        active_token_family_id = NULL, token_family_idle_expires_at = NULL,
        updated_at = migration_now
    WHERE id = connection.id;

    -- The connection store retains all token rows for 90 days, preserving an
    -- existing revocation timestamp while revoking every still-live token.
    UPDATE agent_connection_tokens
    SET revoked_at = COALESCE(agent_connection_tokens.revoked_at, migration_now),
        retained_until = migration_now + INTERVAL '90 days', updated_at = migration_now
    WHERE agent_connection_id = connection.id;

    audit_details := jsonb_build_object(
      'userId', connection.user_external_id::TEXT,
      'clientId', connection.client_id,
      'outcomeCode', 'ok',
      'reason', 'tasks_surface_replaced'
    );
    INSERT INTO agent_connection_events
      (external_id, agent_connection_id, event_type, revision, details,
       created_at, updated_at)
    VALUES
      (gen_random_uuid(), connection.id, 'STATUS_CHANGED',
       connection.revision + 1, audit_details, migration_now, migration_now);

    -- Match removal through the connection store, including its family event.
    IF connection.active_token_family_id IS NOT NULL THEN
      INSERT INTO agent_connection_events
        (external_id, agent_connection_id, event_type, revision, details,
         created_at, updated_at)
      VALUES
        (gen_random_uuid(), connection.id, 'TOKEN_FAMILY_REVOKED',
         connection.revision + 1, audit_details, migration_now, migration_now);
    END IF;
  END LOOP;
END $$;
