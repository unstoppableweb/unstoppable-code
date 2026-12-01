-- Creates no organizations itself. Lazy creation is enabled by default and starts
-- with the servers deployed alongside this migration; the latch can pause it.
ALTER TABLE organizations ADD COLUMN personal_owner_user_id INTEGER;
CREATE UNIQUE INDEX organizations_personal_owner_user_id_key ON organizations(personal_owner_user_id);
ALTER TABLE organizations ADD CONSTRAINT organizations_personal_owner_user_id_fkey
  FOREIGN KEY (personal_owner_user_id) REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE TABLE personal_organization_rollout (
  id SERIAL PRIMARY KEY CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO personal_organization_rollout (id, enabled) VALUES (1, true);

-- Serialize membership mutations with marker changes, including both sides of a move.
CREATE FUNCTION lock_personal_organization_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM id FROM organizations WHERE id = NEW.organization_id FOR UPDATE;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM id FROM organizations WHERE id = OLD.organization_id FOR UPDATE;
  ELSE
    PERFORM id FROM organizations WHERE id IN (OLD.organization_id, NEW.organization_id) ORDER BY id FOR UPDATE;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF EXISTS (SELECT 1 FROM organizations WHERE id = NEW.organization_id AND personal_owner_user_id IS NOT NULL
    AND (personal_owner_user_id <> NEW.user_id OR NEW.role <> 'OWNER' OR NEW.name_override IS NOT NULL
         OR NEW.image_override IS NOT NULL OR NEW.memory_excluded)) THEN
    RAISE EXCEPTION 'Invalid personal organization member' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER personal_membership_lock BEFORE INSERT OR UPDATE OR DELETE ON organization_users
  FOR EACH ROW EXECUTE FUNCTION lock_personal_organization_membership();

CREATE FUNCTION validate_personal_organization(org_id INTEGER) RETURNS void LANGUAGE plpgsql AS $$
DECLARE owner_id INTEGER;
BEGIN
  SELECT personal_owner_user_id INTO owner_id FROM organizations WHERE id = org_id FOR UPDATE;
  IF owner_id IS NULL THEN RETURN; END IF; -- Whole-org/user cascades and promotion.
  IF EXISTS (SELECT 1 FROM organizations WHERE id = org_id AND deleted_at IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM users WHERE id = owner_id AND NOT is_anonymous AND NOT is_service_account)
    OR (SELECT count(*) FROM organization_users WHERE organization_id = org_id) <> 1
    OR NOT EXISTS (SELECT 1 FROM organization_users WHERE organization_id = org_id AND user_id = owner_id
                   AND role = 'OWNER' AND name_override IS NULL AND image_override IS NULL AND NOT memory_excluded)
  THEN RAISE EXCEPTION 'Invalid personal organization membership' USING ERRCODE = '23514'; END IF;
END $$;
CREATE FUNCTION check_personal_organization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'organizations' THEN
    PERFORM validate_personal_organization(NEW.id);
  ELSE
    IF TG_OP <> 'INSERT' THEN PERFORM validate_personal_organization(OLD.organization_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM validate_personal_organization(NEW.organization_id); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER personal_organization_owner_check AFTER INSERT OR UPDATE ON organizations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_personal_organization();
CREATE CONSTRAINT TRIGGER personal_organization_membership_check AFTER INSERT OR UPDATE OR DELETE ON organization_users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_personal_organization();

-- Defense in depth: all Organization FKs except supported resources and the sole
-- membership reject personal ownership. This includes EVERY restricting FK, not
-- just the currently reachable API writers. Parent row locks fence promotion.
CREATE FUNCTION reject_personal_organization_dependency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org_id INTEGER; owner_id INTEGER;
BEGIN
  org_id := (to_jsonb(NEW)->>TG_ARGV[0])::INTEGER;
  IF org_id IS NULL THEN RETURN NEW; END IF;
  SELECT personal_owner_user_id INTO owner_id FROM organizations WHERE id = org_id FOR UPDATE;
  IF owner_id IS NOT NULL THEN
    RAISE EXCEPTION 'Personal organization does not support %', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DO $$
DECLARE fk RECORD;
BEGIN
  FOR fk IN
    SELECT DISTINCT c.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'organizations'::regclass
      AND c.conrelid::regclass::text NOT IN ('organization_users', 'pipelines', 'custom_skills', 'custom_agents',
        'automations', 'skill_collections', 'shared_plugins', 'plugin_marketplaces', 'workspace_template_shares')
  LOOP
    EXECUTE format('CREATE TRIGGER personal_dependency_%I BEFORE INSERT OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION reject_personal_organization_dependency(%L)', fk.col, fk.tbl, fk.col);
  END LOOP;
END $$;

CREATE FUNCTION protect_personal_organization_state() RETURNS trigger LANGUAGE plpgsql AS $$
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
      AND c.conrelid::regclass::text NOT IN ('organization_users', 'pipelines', 'custom_skills', 'custom_agents',
        'automations', 'skill_collections', 'shared_plugins', 'plugin_marketplaces', 'workspace_template_shares')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1)', fk.tbl, fk.col) INTO found_dependency USING NEW.id;
    IF found_dependency THEN RAISE EXCEPTION 'Unsupported personal organization dependency: %', fk.tbl USING ERRCODE = '23514'; END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER personal_organization_state BEFORE INSERT OR UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION protect_personal_organization_state();

-- Eligibility changes must not strand a personal organization on an excluded user.
CREATE FUNCTION check_personal_organization_user() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org_id INTEGER;
BEGIN
  FOR org_id IN SELECT id FROM organizations WHERE personal_owner_user_id = NEW.id LOOP
    PERFORM validate_personal_organization(org_id);
  END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER personal_organization_user_check AFTER UPDATE OF is_anonymous, is_service_account ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_personal_organization_user();
