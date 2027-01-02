export interface WorktreeDiscarded {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly warnings: readonly string[];
  readonly expectedCreatedAt?: string;
  readonly retainedArchive?: true;
  readonly removedTemporaryWorkspaceId?: string;
}
