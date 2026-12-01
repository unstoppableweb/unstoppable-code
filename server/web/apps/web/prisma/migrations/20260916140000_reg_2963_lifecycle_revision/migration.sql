-- These internal cloud tables are not in the web datastream publication.
-- A revision fences restore/rearchive even when timestamps are identical.
ALTER TABLE cloud_workspaces ADD COLUMN lifecycle_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cloud_chats ADD COLUMN lifecycle_revision INTEGER NOT NULL DEFAULT 0;
