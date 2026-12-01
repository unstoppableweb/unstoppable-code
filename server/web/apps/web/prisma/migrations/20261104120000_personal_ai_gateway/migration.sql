ALTER TABLE organization_configs ADD COLUMN model_gateway_display_name VARCHAR(64);

-- Permit only this dependency. Keep the shared rejection function and all other triggers.
DROP TRIGGER personal_dependency_organization_id ON organization_configs;

CREATE OR REPLACE FUNCTION protect_personal_organization_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE fk RECORD; found_dependency BOOLEAN;
BEGIN
  -- Clearing the marker is reserved for the future promotion transaction.
  IF NEW.personal_owner_user_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.name <> 'Personal' OR NEW.deleted_at IS NOT NULL OR NEW.trial_ends_at IS DISTINCT FROM NEW.created_at
    OR (OLD.personal_owner_user_id IS NOT NULL AND NEW.personal_owner_user_id <> OLD.personal_owner_user_id)
  THEN RAISE EXCEPTION 'Invalid personal organization state' USING ERRCODE = '23514'; END IF;
  -- Marker assignment cannot turn an existing team with unsupported children personal.
  FOR fk IN
    SELECT DISTINCT c.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'organizations'::regclass
      AND c.conrelid::regclass::text NOT IN ('organization_configs', 'organization_users', 'pipelines', 'custom_skills', 'custom_agents',
        'automations', 'skill_collections', 'shared_plugins', 'plugin_marketplaces', 'workspace_template_shares')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1)', fk.tbl, fk.col) INTO found_dependency USING NEW.id;
    IF found_dependency THEN RAISE EXCEPTION 'Unsupported personal organization dependency: %', fk.tbl USING ERRCODE = '23514'; END IF;
  END LOOP;
  RETURN NEW;
END $$;
