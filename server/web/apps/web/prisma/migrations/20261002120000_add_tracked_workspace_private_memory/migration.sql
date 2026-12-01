ALTER TABLE "tracked_workspaces" ADD COLUMN "private_memory" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "transcript_turns" ADD COLUMN "memory_excluded" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "workspace_audit_events"
  DROP CONSTRAINT "workspace_audit_events_changed_fields_check";
ALTER TABLE "workspace_audit_events"
  ADD CONSTRAINT "workspace_audit_events_changed_fields_check" CHECK (
    "changed_fields" <@ ARRAY['name', 'description', 'repositories', 'grants', 'visibility', 'state', 'preference', 'instance', 'privateMemory']::TEXT[]
  );
