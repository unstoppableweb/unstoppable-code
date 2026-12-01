BEGIN;

-- Match organizationConnectionLockKey in the MCP connections service.
-- Lock before changing project rows so an in-flight share either finishes
-- before cleanup or rechecks the connection after it has been deleted.
DO $$
DECLARE
  retiring RECORD;
BEGIN
  FOR retiring IN
    SELECT "owner_organization_id", "server_key", "config_id"
    FROM "mcp_connections"
    WHERE "owner_type" = 'ORGANIZATION' AND "server_key" = 'slack'
    ORDER BY "id"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(
      format('mcp-connection-org:[%s,%s,%s]',
        retiring.owner_organization_id,
        to_json(retiring.server_key)::text,
        to_json(retiring.config_id)::text
      ), 0
    ));
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.without_retired_connector_refs(refs JSONB, retired_ids TEXT[])
RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(refs) = 'array' THEN (
    SELECT COALESCE(jsonb_agg(ref ORDER BY ordinal), '[]'::jsonb)
    FROM jsonb_array_elements(refs) WITH ORDINALITY AS refs(ref, ordinal)
    WHERE (ref->>'id' = ANY(retired_ids)) IS NOT TRUE
  ) ELSE refs END;
$$;

DO $$
DECLARE
  retired RECORD;
BEGIN
  FOR retired IN
    SELECT "owner_organization_id", array_agg("external_id"::text) AS ids
    FROM "mcp_connections"
    WHERE "owner_type" = 'ORGANIZATION' AND "server_key" = 'slack'
    GROUP BY "owner_organization_id"
  LOOP
    -- Move the revisions even when a setting had no Slack ref. An editor
    -- may have validated a new ref against the pre-migration connection.
    INSERT INTO "organization_capability_defaults" ("external_id", "organization_id", "revision")
    VALUES (gen_random_uuid(), retired.owner_organization_id, 1)
    ON CONFLICT ("organization_id") DO UPDATE
    SET "connector_items" = pg_temp.without_retired_connector_refs(
          "organization_capability_defaults"."connector_items", retired.ids
        ),
        "revision" = "organization_capability_defaults"."revision" + 1,
        "updated_at" = CURRENT_TIMESTAMP;

    UPDATE "tracked_workspaces"
    SET "capability_setup" = CASE
          WHEN jsonb_typeof("capability_setup"->'connectors') = 'object' THEN
            jsonb_set("capability_setup", '{connectors}',
              ("capability_setup"->'connectors') || jsonb_build_object(
                'added', pg_temp.without_retired_connector_refs("capability_setup"#>'{connectors,added}', retired.ids),
                'removed', pg_temp.without_retired_connector_refs("capability_setup"#>'{connectors,removed}', retired.ids),
                'limits', CASE
                  WHEN jsonb_typeof("capability_setup"#>'{connectors,limits}') = 'object'
                  THEN ("capability_setup"#>'{connectors,limits}') - retired.ids
                  ELSE "capability_setup"#>'{connectors,limits}'
                END
              )
            )
          ELSE "capability_setup"
        END,
        "capability_setup_revision" = "capability_setup_revision" + 1,
        "updated_at" = CURRENT_TIMESTAMP
    WHERE "owner_type" = 'ORGANIZATION'
      AND "owner_organization_id" = retired.owner_organization_id;
  END LOOP;
END $$;

DELETE FROM "web_core_idempotency_records"
WHERE "operation" IN (
    'core.integration.sharedConnection.connect',
    'core.integration.sharedConnection.reconnect'
  )
  AND "outcome"->>'authorizationUrl' LIKE 'https://slack.com/oauth/v2/authorize?%';

ALTER TABLE "web_core_idempotency_records"
  VALIDATE CONSTRAINT "web_core_idempotency_no_org_slack_sign_in";

-- Pending flows cascade. Usage and notices retain their snapshots via SET NULL.
DELETE FROM "mcp_connections"
WHERE "owner_type" = 'ORGANIZATION' AND "server_key" = 'slack';

ALTER TABLE "mcp_connections"
  VALIDATE CONSTRAINT "mcp_connections_slack_personal_only";

COMMIT;
