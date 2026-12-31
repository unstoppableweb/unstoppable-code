export type CodeGraphQueueScope = 'worktree' | 'workspace-shadow';

export type CodeGraphQueueEntryStatus = 'queued' | 'running';

export interface CodeGraphQueueEntry {
  id: string;
  scope: CodeGraphQueueScope;
  workspaceIds: string[];
  workspaceLabel?: string;
  worktreeId?: string;
  repositoryId?: string;
  label?: string;
  trigger: string;
  queuedAt: number;
  startedAt: number | null;
  status: CodeGraphQueueEntryStatus;
  reorderable: boolean;
}

export interface CodeGraphGenerationQueueSnapshot {
  revision: number;
  entries: CodeGraphQueueEntry[];
}

export interface CodeGraphReorderGenerationQueueRequest {
  revision: number;
  orderedQueuedEntryIds: string[];
}

export interface CodeGraphBuildQueueError {
  ok: false;
  code: 'invalid-request' | 'conflict';
  message: string;
  snapshot?: CodeGraphGenerationQueueSnapshot;
}
