import type { RemoteControlSessionShellState } from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlMergePrProgress,
  RemoteControlMergePrStep,
} from '@canopy/protocol/remote-control/shell';
import type { MergePrProgressEvent } from '@canopy/desktop-shared/types/github';
import { scheduleDesktopStructureChanged } from './desktop-structure-signal';

type MergeProjection = Pick<
  RemoteControlSessionShellState['worktrees'][number],
  'mergingPr' | 'mergePrPhase'
>;

const progress = new Map<string, MergeProjection>();
const feed = new Map<string, RemoteControlMergePrProgress>();
let lastMergeGeneration = 0;
const key = (workspaceId: string, worktreeId: string): string =>
  JSON.stringify([workspaceId, worktreeId]);

export function beginPrMergeProgress(
  workspaceId: string,
  worktreeId: string,
): void {
  const id = key(workspaceId, worktreeId);
  progress.set(id, {
    mergingPr: true,
    mergePrPhase: 'checking_mergeability',
  });
  lastMergeGeneration = Math.max(Date.now(), lastMergeGeneration + 1);
  feed.set(id, {
    generation: lastMergeGeneration,
    steps: [],
    currentPhase: 'checking_mergeability',
  });
  scheduleDesktopStructureChanged('structural.pr-merge-progress');
}

export function recordPrMergeProgress(event: MergePrProgressEvent): void {
  const id = key(event.projectId, event.worktreeId);
  if (!progress.has(id)) return;

  const isTerminal = event.phase === 'done' || event.phase === 'error';
  if (event.phase !== 'done' && event.phase !== 'error') {
    progress.set(id, { mergingPr: true, mergePrPhase: event.phase });
    scheduleDesktopStructureChanged('structural.pr-merge-progress');
  }

  const existing = feed.get(id);
  if (existing !== undefined) {
    const step: RemoteControlMergePrStep = { phase: event.phase };
    if (event.repoId !== undefined) step.repoId = event.repoId;
    if (event.repoName !== undefined) step.repoName = event.repoName;
    if (event.queuePosition !== undefined)
      step.queuePosition = event.queuePosition;
    if (event.queueLength !== undefined) step.queueLength = event.queueLength;
    if (event.retryDelayMs !== undefined)
      step.retryDelayMs = event.retryDelayMs;
    if (event.error !== undefined) step.error = event.error;

    const isPerRepoTerminal = isTerminal && event.repoName !== undefined;
    const steps = [...existing.steps, step];
    const isGlobalDone = event.phase === 'done' && event.repoName === undefined;
    const hasPerRepoError = steps.some(
      (recorded) => recorded.phase === 'error' && recorded.repoName != null,
    );
    const next: RemoteControlMergePrProgress = {
      generation: existing.generation,
      steps,
      currentPhase: isPerRepoTerminal
        ? existing.currentPhase
        : isGlobalDone && hasPerRepoError
          ? 'error'
          : event.phase,
    };
    feed.set(id, next);
  }
}

export function finishPrMergeProgress(
  workspaceId: string,
  worktreeId: string,
): void {
  const id = key(workspaceId, worktreeId);
  const hadProgress = progress.delete(id);
  const settled = feed.get(id);
  if (
    settled !== undefined &&
    settled.currentPhase !== 'done' &&
    settled.currentPhase !== 'error' &&
    settled.steps.some((step) => step.phase === 'error')
  ) {
    const errored: RemoteControlMergePrProgress = {
      generation: settled.generation,
      steps: settled.steps,
      currentPhase: 'error',
    };
    feed.set(id, errored);
  }
  const finalPhase = feed.get(id)?.currentPhase;
  if (finalPhase !== 'error' && finalPhase !== 'done') {
    feed.delete(id);
  }
  if (hadProgress)
    scheduleDesktopStructureChanged('structural.pr-merge-progress');
}

export function getPrMergeProgress(
  workspaceId: string,
  worktreeId: string,
): MergeProjection {
  return (
    progress.get(key(workspaceId, worktreeId)) ?? {
      mergingPr: false,
      mergePrPhase: null,
    }
  );
}

export function getPrMergeProgressFeed(
  workspaceId: string,
  worktreeId: string,
): RemoteControlMergePrProgress | undefined {
  return feed.get(key(workspaceId, worktreeId));
}

export function clearPrMergeProgressFeed(
  workspaceId: string,
  worktreeId: string,
): void {
  feed.delete(key(workspaceId, worktreeId));
}

export function clearPrMergeTracking(
  workspaceId: string,
  worktreeId: string,
): void {
  const id = key(workspaceId, worktreeId);
  progress.delete(id);
  feed.delete(id);
}
