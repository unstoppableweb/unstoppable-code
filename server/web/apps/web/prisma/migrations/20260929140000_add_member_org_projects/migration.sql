-- CAN-3453: private organization projects created and administered by members.
-- Existing definitions remain organization-visible through the constant default.
-- The tracked-workspace catalog is not part of datastream_publication, so this
-- schema change requires no publication migration.

ALTER TYPE "TrackedWorkspaceSource" ADD VALUE 'MEMBER';

CREATE TYPE "TrackedWorkspaceVisibility" AS ENUM ('ORGANIZATION', 'PRIVATE');

ALTER TABLE "tracked_workspaces"
  ADD COLUMN "visibility" "TrackedWorkspaceVisibility" NOT NULL DEFAULT 'ORGANIZATION';

ALTER TYPE "WorkspaceAuditEventType" ADD VALUE 'VISIBILITY_CHANGED';

ALTER TABLE "workspace_audit_events"
  DROP CONSTRAINT "workspace_audit_events_changed_fields_check";
ALTER TABLE "workspace_audit_events"
  ADD CONSTRAINT "workspace_audit_events_changed_fields_check" CHECK (
    "changed_fields" <@ ARRAY['name', 'description', 'repositories', 'grants', 'visibility', 'state', 'preference', 'instance']::TEXT[]
  );
