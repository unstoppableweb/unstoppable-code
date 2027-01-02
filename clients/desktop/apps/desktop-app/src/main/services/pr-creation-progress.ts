import type {
  RemoteControlPrCreationProgress,
  RemoteControlPrCreationStep,
  RemoteControlPullRequestState,
  PrCreationProgressEvent,
} from '@canopy/desktop-shared/types';
import { clearPrMergeProgressFeed } from './pr-merge-progress';

const progressByKey = new Map<string, RemoteControlPrCreationProgress>();

function progressKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

export function beginPrCreationProgress(
  projectId: string,
  worktreeId: string,
): void {
  clearPrMergeProgressFeed(projectId, worktreeId);
  progressByKey.set(progressKey(projectId, worktreeId), {
    steps: [],
    currentPhase: 'gathering_changes',
  });
}

export function cancelPrCreationProgress(
  projectId: string,
  worktreeId: string,
): void {
  progressByKey.delete(progressKey(projectId, worktreeId));
}

export function recordPrCreationProgress(event: PrCreationProgressEvent): void {
  const key = progressKey(event.projectId, event.worktreeId);
  const existing = progressByKey.get(key);
  const step: RemoteControlPrCreationStep = { phase: event.phase };
  if (event.repoName !== undefined) step.repoName = event.repoName;
  if (event.error !== undefined) step.error = event.error;
  const steps = [...(existing?.steps ?? []), step];
  const isPerRepoTerminal =
    (event.phase === 'done' || event.phase === 'error') && !!event.repoName;
  const isSkipped = event.phase === 'skipped';
  const hasPerRepoError = steps.some(
    (s) => s.phase === 'error' && s.repoName != null,
  );
  const isGlobalDone =
    event.phase === 'done' && !event.repoName && hasPerRepoError;
  const currentPhase =
    isPerRepoTerminal || isSkipped
      ? (existing?.currentPhase ?? event.phase)
      : isGlobalDone
        ? 'error'
        : event.phase;
  progressByKey.set(key, { steps, currentPhase });
}

export function getPrCreationProgress(
  projectId: string,
  worktreeId: string,
): RemoteControlPrCreationProgress | undefined {
  return progressByKey.get(progressKey(projectId, worktreeId));
}

export function clearStalePrCreationProgress(
  projectId: string,
  worktreeId: string,
  state: Pick<RemoteControlPullRequestState, 'repos'>,
): boolean {
  const key = progressKey(projectId, worktreeId);
  const progress = progressByKey.get(key);
  if (progress === undefined) return false;
  if (progress.currentPhase === 'done') {
    const completedRepoNames = progress.steps.flatMap((step) =>
      step.phase === 'done' && step.repoName != null ? [step.repoName] : [],
    );
    if (completedRepoNames.length > 0) {
      const repos = state.repos;
      const matchingPrsArrived =
        repos != null &&
        completedRepoNames.every((repoName) =>
          repos.some(
            (repo) =>
              repo.repoName === repoName &&
              (repo.status?.state === 'open' || repo.status?.state === 'draft'),
          ),
        );
      if (!matchingPrsArrived) return false;
    }
    progressByKey.delete(key);
    return true;
  }
  if (progress.currentPhase !== 'error') return false;
  const repos = state.repos;
  if (!repos || repos.length === 0) return false;
  const everyRepoHasPr = repos.every((repo) => repo.status != null);
  if (everyRepoHasPr) {
    progressByKey.delete(key);
    return true;
  }
  return false;
}

export function clearRemoteControlPrTracking(
  projectId: string,
  worktreeId: string,
): void {
  progressByKey.delete(progressKey(projectId, worktreeId));
}
