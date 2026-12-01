-- Retained through destination deletion and operation cleanup; only account
-- deletion removes these actor-scoped tombstones. Not in Datastream publication.
CREATE TABLE "shared_multi_repo_creation_receipts" (
  "id" SERIAL PRIMARY KEY,
  "actor_user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "request_digest" CHAR(64) NOT NULL,
  "organization_external_id" UUID NOT NULL,
  "project_external_id" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("actor_user_id", "idempotency_key")
);

ALTER TABLE "workspace_operations" ADD COLUMN "definition_revision" INTEGER;

-- Protect shared combination names from every writer, including private-member
-- creation and renames. Existing historical duplicates are left untouched.
CREATE FUNCTION guard_shared_multi_repo_name() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE normalized_name text;
BEGIN
  IF NEW.owner_organization_id IS NULL OR NEW.state = 'DELETED' OR NEW.purpose <> 'PROJECT' THEN RETURN NEW; END IF;
  normalized_name := lower(normalize(btrim(NEW.name), NFC));
  PERFORM pg_advisory_xact_lock(NEW.owner_organization_id, hashtext(normalized_name));
  IF EXISTS (
    SELECT 1 FROM tracked_workspaces other
    WHERE other.owner_organization_id = NEW.owner_organization_id
      AND other.id <> NEW.id AND other.state <> 'DELETED' AND other.purpose = 'PROJECT'
      AND lower(normalize(btrim(other.name), NFC)) = normalized_name
      AND ((NEW.topology = 'MULTI_REPO' AND NEW.visibility = 'ORGANIZATION' AND NEW.source = 'MANUAL')
        OR (other.topology = 'MULTI_REPO' AND other.visibility = 'ORGANIZATION' AND other.source = 'MANUAL'))
  ) THEN RAISE EXCEPTION 'Shared project name conflict' USING ERRCODE = '23505'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tracked_workspace_shared_multi_repo_name_guard
BEFORE INSERT OR UPDATE OF name, state, owner_organization_id, visibility, topology, source
ON tracked_workspaces FOR EACH ROW EXECUTE FUNCTION guard_shared_multi_repo_name();
