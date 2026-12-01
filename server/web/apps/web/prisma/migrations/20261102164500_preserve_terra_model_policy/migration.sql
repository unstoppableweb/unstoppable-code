-- Native and hosted Terra are one governed model. Keep both IDs on every
-- policy write so pre-pin clients and older server pods enforce later blocks.
-- Settings project one editable identity; member enforcement keeps both IDs.
BEGIN;

CREATE OR REPLACE FUNCTION organization_configs_sync_terra_policy_ids()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    (array_position(OLD.reviewed_model_ids, 'gpt-6.1-terra') IS NOT NULL
      AND array_position(NEW.reviewed_model_ids, 'gpt-6.1-terra') IS NULL)
    OR (array_position(OLD.reviewed_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL
      AND array_position(NEW.reviewed_model_ids, 'openai/gpt-6.1-terra') IS NULL)
  ) THEN
    NEW.reviewed_model_ids := array_remove(array_remove(
      NEW.reviewed_model_ids, 'gpt-6.1-terra'), 'openai/gpt-6.1-terra');
  ELSIF array_position(NEW.reviewed_model_ids, 'gpt-6.1-terra') IS NOT NULL
    OR array_position(NEW.reviewed_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL THEN
    IF array_position(NEW.reviewed_model_ids, 'gpt-6.1-terra') IS NULL THEN
      NEW.reviewed_model_ids := array_append(NEW.reviewed_model_ids, 'gpt-6.1-terra');
    END IF;
    IF array_position(NEW.reviewed_model_ids, 'openai/gpt-6.1-terra') IS NULL THEN
      NEW.reviewed_model_ids := array_append(NEW.reviewed_model_ids, 'openai/gpt-6.1-terra');
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND (
    (array_position(OLD.blocked_model_ids, 'gpt-6.1-terra') IS NOT NULL
      AND array_position(NEW.blocked_model_ids, 'gpt-6.1-terra') IS NULL)
    OR (array_position(OLD.blocked_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL
      AND array_position(NEW.blocked_model_ids, 'openai/gpt-6.1-terra') IS NULL)
  ) THEN
    NEW.blocked_model_ids := array_remove(array_remove(
      NEW.blocked_model_ids, 'gpt-6.1-terra'), 'openai/gpt-6.1-terra');
  ELSIF array_position(NEW.blocked_model_ids, 'gpt-6.1-terra') IS NOT NULL
    OR array_position(NEW.blocked_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL THEN
    IF array_position(NEW.blocked_model_ids, 'gpt-6.1-terra') IS NULL THEN
      NEW.blocked_model_ids := array_append(NEW.blocked_model_ids, 'gpt-6.1-terra');
    END IF;
    IF array_position(NEW.blocked_model_ids, 'openai/gpt-6.1-terra') IS NULL THEN
      NEW.blocked_model_ids := array_append(NEW.blocked_model_ids, 'openai/gpt-6.1-terra');
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.reviewed_model_ids IS DISTINCT FROM OLD.reviewed_model_ids
      OR NEW.blocked_model_ids IS DISTINCT FROM OLD.blocked_model_ids THEN
      NEW.updated_at := GREATEST(NEW.updated_at, clock_timestamp());
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS organization_configs_sync_terra_policy_ids ON organization_configs;
CREATE TRIGGER organization_configs_sync_terra_policy_ids
BEFORE INSERT OR UPDATE OF reviewed_model_ids, blocked_model_ids ON organization_configs
FOR EACH ROW EXECUTE FUNCTION organization_configs_sync_terra_policy_ids();

-- Backfill only mismatched alias pairs. Unreviewed/unrelated policies and
-- enforcement switches remain unchanged; legacy IDs are never removed.
UPDATE organization_configs
SET reviewed_model_ids = reviewed_model_ids, blocked_model_ids = blocked_model_ids
WHERE
  (array_position(reviewed_model_ids, 'gpt-6.1-terra') IS NOT NULL)
    <> (array_position(reviewed_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL)
  OR (array_position(blocked_model_ids, 'gpt-6.1-terra') IS NOT NULL)
    <> (array_position(blocked_model_ids, 'openai/gpt-6.1-terra') IS NOT NULL);

COMMIT;
