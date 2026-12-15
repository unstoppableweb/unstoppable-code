import type { WorkerGitActionCancelResult } from '@canopy/protocol/canopy-core';

const GIT_ACTION_DISPATCH_PREFIX = 'git-action:';
const MAX_DISPATCH_ID_LENGTH = 512;

/**
 * Encodes a logical Git action `operationId` with a per-RPC unique `nonce` so
 * multi-repo and multi-step actions never collide on single-use worker
 * `dispatchId` receipts (`tag-reused`), while still correlating every queued
 * write back to the same logical `operationId` for `worker.git.action.cancel`.
 */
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

/**
 * Extracts the logical `operationId` from a `dispatchId` created by
 * {@link formatGitActionDispatchId}, or returns plain `dispatchId` values
 * unchanged for direct protocol callers.
 */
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

/**
 * Tracks active and queued daemon Git writes per `(workspaceId, worktreeId)` so
 * `worker.git.action.cancel` can cancel queued waits by exact
 * `(scope, operationId, principal)` without killing a Git child that has
 * already started or interfering with untagged checkout writes.
 */
export interface DaemonGitActionCancellationRegistry {
  /**
   * Registers an in-flight or queued Git write for `(workspaceId, worktreeId)`
   * and returns its cancellation signal, a `markRunning()` transition once the
   * repository lock is acquired, and a release function.
   */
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
  /**
   * Requests cancellation for active/queued writes matching `(workspaceId, worktreeId)`,
   * exact `operationId`, and caller `principal`. Aborts queued matches with
   * reason `'caller'`; returns `refreshing` when matching writes are already
   * executing Git so they settle cleanly.
   */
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
