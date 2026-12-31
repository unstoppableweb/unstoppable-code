export type WorktreePipelineStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure'
  | 'paused';

export interface ResolvePipelineStatusInput {
  worktreeKey: string;
  pipelineRunningWorktreeKeys: ReadonlySet<string>;
  pipelineUnseenWorktreeKeys: ReadonlySet<string>;
  pipelineUnseenFailedWorktreeKeys: ReadonlySet<string>;
  pipelinePausedWorktreeKeys: ReadonlySet<string>;
}

export function resolvePipelineStatus({
  worktreeKey,
  pipelineRunningWorktreeKeys,
  pipelineUnseenWorktreeKeys,
  pipelineUnseenFailedWorktreeKeys,
  pipelinePausedWorktreeKeys,
}: ResolvePipelineStatusInput): WorktreePipelineStatus | undefined {
  if (pipelineRunningWorktreeKeys.has(worktreeKey)) {
    return 'running';
  }
  if (pipelineUnseenFailedWorktreeKeys.has(worktreeKey)) {
    return 'unseen-failure';
  }
  if (pipelinePausedWorktreeKeys.has(worktreeKey)) {
    return 'paused';
  }
  if (pipelineUnseenWorktreeKeys.has(worktreeKey)) {
    return 'unseen';
  }
  return undefined;
}
