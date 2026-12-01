-- Worktree deletes cascade to replica aliases; index the foreign key so the
-- cascade doesn't scan the whole table.
CREATE INDEX "notification_space_replica_aliases_worktree_id_idx" ON "notification_space_replica_aliases"("worktree_id");
