import type { WorkerGitActionCancelResult } from '@canopy/protocol/canopy-core';

const GIT_ACTION_DISPATCH_PREFIX = 'git-action:';
const MAX_DISPATCH_ID_LENGTH = 512;

export function formatGitActionDispatchId(
  operationId: string,
  nonce: string,
): string {
  const encoded = encodeURIComponent(operationId);
  const candidate = `${GIT_ACTION_DISPATCH_PREFIX}${encoded}:${nonce}`;
  if (candidate.length <= MAX_DISPATCH_ID_LENGTH) {
    return candidate;
  }
  return operationId.slice(0, MAX_DISPATCH_ID_LENGTH);
}

export function parseGitActionOperationId(dispatchId: string): string {
  if (!dispatchId.startsWith(GIT_ACTION_DISPATCH_PREFIX)) {
    return dispatchId;
  }
  const rest = dispatchId.slice(GIT_ACTION_DISPATCH_PREFIX.length);
  const lastColon = rest.lastIndexOf(':');
  if (lastColon <= 0) {
    return dispatchId;
  }
  try {
    return decodeURIComponent(rest.slice(0, lastColon));
  } catch {
    return dispatchId;
  }
}

interface TrackedDaemonGitAction {
  readonly key: string;
  readonly operationId: string;
  readonly principal: string;
  readonly controller: AbortController;
  phase: 'queued' | 'running';
}

function worktreeKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

export interface DaemonGitActionCancellationRegistry {
  track(target: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly operationId: string;
    readonly principal: string;
  }): {
    readonly signal: AbortSignal;
    readonly markRunning: () => void;
    readonly release: () => void;
  };
  cancel(target: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly operationId: string;
    readonly principal: string;
  }): WorkerGitActionCancelResult;
}

export function createDaemonGitActionCancellationRegistry(): DaemonGitActionCancellationRegistry {
  const byWorktree = new Map<string, Set<TrackedDaemonGitAction>>();

  return {
    track({ workspaceId, worktreeId, operationId, principal }) {
      const key = worktreeKey(workspaceId, worktreeId);
      const controller = new AbortController();
      const entry: TrackedDaemonGitAction = {
        key,
        operationId,
        principal,
        controller,
        phase: 'queued',
      };
      let bucket = byWorktree.get(key);
      if (!bucket) {
        bucket = new Set();
        byWorktree.set(key, bucket);
      }
      bucket.add(entry);
      let released = false;
      const markRunning = (): void => {
        if (!released) entry.phase = 'running';
      };
      const release = (): void => {
        if (released) return;
        released = true;
        const current = byWorktree.get(key);
        if (!current) return;
        current.delete(entry);
        if (current.size === 0) byWorktree.delete(key);
      };
      return { signal: controller.signal, markRunning, release };
    },
    cancel({ workspaceId, worktreeId, operationId, principal }) {
      const key = worktreeKey(workspaceId, worktreeId);
      const bucket = byWorktree.get(key);
      if (!bucket || bucket.size === 0) {
        return { accepted: false, reason: 'not_active' };
      }
      const matches = [...bucket].filter(
        (entry) =>
          entry.operationId === operationId && entry.principal === principal,
      );
      if (matches.length === 0) {
        return { accepted: false, reason: 'not_active' };
      }
      const queued = matches.filter((entry) => entry.phase === 'queued');
      if (queued.length === 0) {
        return { accepted: false, reason: 'refreshing' };
      }
      for (const entry of queued) {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort('caller');
        }
      }
      return { accepted: true, reason: 'cancel_requested' };
    },
  };
}
