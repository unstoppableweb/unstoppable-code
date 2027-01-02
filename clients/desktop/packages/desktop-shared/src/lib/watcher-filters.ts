import type {
  AppAdvisorWatcherDestination,
  AppAdvisorWatcherSummary,
} from '@canopy/desktop-shared/types';

export function isVisibleWatcher({
  status,
  waiting,
}: Pick<AppAdvisorWatcherSummary, 'status' | 'waiting'>): boolean {
  return (
    waiting === true || status === 'active' || status === 'delivery_failed'
  );
}

export function visibleWatchers(
  watchers: AppAdvisorWatcherSummary[],
): AppAdvisorWatcherSummary[] {
  return watchers.filter(isVisibleWatcher);
}

export interface PipelineExecutionMatch {
  projectId?: string;
  worktreeId?: string;
  executionId?: string;
  pipelineId?: string;
}

export function watchersForPipelineExecution(
  watchers: AppAdvisorWatcherSummary[],
  execution: PipelineExecutionMatch,
): AppAdvisorWatcherSummary[] {
  return visibleWatchers(watchers).filter((watcher) => {
    if (watcher.trigger !== 'worktree_pipeline_completion') return false;
    if (watcher.target.kind !== 'worktree_pipeline') return false;

    if (execution.projectId !== undefined) {
      if (watcher.target.projectId !== execution.projectId) return false;
    }
    if (execution.worktreeId !== undefined) {
      if (watcher.target.worktreeId !== execution.worktreeId) return false;
    }

    if (watcher.target.executionId !== undefined) {
      return (
        execution.executionId !== undefined &&
        execution.executionId === watcher.target.executionId
      );
    }
    if (watcher.target.pipelineId !== undefined) {
      if (execution.pipelineId === undefined) return true;
      return execution.pipelineId === watcher.target.pipelineId;
    }
    return true;
  });
}

export interface HookWatcherMatch {
  projectId: string;
  worktreeId: string;
  triggerName?: string;
  hookKey?: string;
  scope?: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
}

export function watchersForHook(
  watchers: AppAdvisorWatcherSummary[],
  hook: HookWatcherMatch,
): AppAdvisorWatcherSummary[] {
  return visibleWatchers(watchers).filter((watcher) => {
    if (watcher.trigger !== 'worktree_hook_triggered') return false;
    if (watcher.target.kind !== 'worktree_hook') return false;
    if (watcher.target.projectId !== hook.projectId) return false;
    if (watcher.target.worktreeId !== hook.worktreeId) return false;
    if (
      hook.triggerName !== undefined &&
      watcher.target.triggerName !== hook.triggerName
    ) {
      return false;
    }
    if (watcher.target.hookKey !== undefined) {
      return (
        hook.hookKey !== undefined && watcher.target.hookKey === hook.hookKey
      );
    }
    if (watcher.target.scope !== undefined) {
      if (hook.scope === undefined || watcher.target.scope !== hook.scope) {
        return false;
      }
    }
    if (watcher.target.repoId !== undefined) {
      return hook.repoId !== undefined && watcher.target.repoId === hook.repoId;
    }
    return true;
  });
}

export function watchersForSubscriberDestination(
  watchers: AppAdvisorWatcherSummary[],
  destination: AppAdvisorWatcherDestination,
): AppAdvisorWatcherSummary[] {
  return visibleWatchers(watchers).filter(
    (watcher) =>
      watcher.destination.projectId === destination.projectId &&
      watcher.destination.worktreeId === destination.worktreeId &&
      watcher.destination.chatId === destination.chatId,
  );
}
