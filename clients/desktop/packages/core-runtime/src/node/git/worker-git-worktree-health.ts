import type {
  CanopyQueryHandler,
  WorkerGitWorktreeHealthGetParams,
  WorkerGitWorktreeHealthGetResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { WorkerGitScopeError } from './worker-git-branch-list';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';
import {
  inspectWorktreeHealth,
  type WorktreeHealthIssue,
  type WorktreeHealthSources,
} from './worktree-health';

/**
 * Host port for `worker.git.worktree.health.get`. The host maps the scope to
 * a worktree from trusted records and supplies its read-only sources; paths
 * never leave the host.
 */
export interface WorkerGitWorktreeHealthHost<
  Worktree,
> extends WorkerGitServedSelection {
  /** Throws {@link WorkerGitScopeError} for a scope it refuses. */
  resolveWorktree(
    params: WorkerGitWorktreeHealthGetParams,
    context: CanopyHandlerContext,
  ): Promise<Worktree>;
  sources(
    worktree: Worktree,
    context: CanopyHandlerContext,
  ): WorktreeHealthSources;
  /**
   * Sees the host's full issue before the canonical result is returned, for
   * the host's own compatibility projection. It never changes the result.
   */
  observe?(worktree: Worktree, issue: WorktreeHealthIssue | null): void;
}

export interface WorkerGitWorktreeHealthHandlers {
  'worker.git.worktree.health.get': CanopyQueryHandler<
    'worker.git.worktree.health.get',
    CanopyHandlerContext
  >;
}

function scopeError(error: WorkerGitScopeError): CanopyOperationError {
  const message = error.message.slice(0, 4_096);
  return new CanopyOperationError(
    error.reason === 'invalid'
      ? {
          kind: 'invalid_argument',
          code: 'worker.git.worktree.invalidScope',
          message,
          retry: { kind: 'never' },
        }
      : {
          kind: 'failed_precondition',
          code: 'worker.git.worktree.scopeUnsupported',
          message,
          retry: { kind: 'never' },
        },
    error.hostCause,
  );
}

/** The canonical result: ids, codes and the check time only. */
export function toWorkerGitWorktreeHealthResult(
  issue: WorktreeHealthIssue | null,
): WorkerGitWorktreeHealthGetResult {
  if (!issue) return { healthy: true };
  return {
    healthy: false,
    issue: {
      code: issue.code,
      checkedAt: issue.checkedAt,
      repoIssues:
        issue.repoIssues?.map(({ repoId, code }) => ({ repoId, code })) ?? null,
    },
  };
}

/**
 * The sources, each of whose reads starts only while the call is open: the
 * host's file reads take no signal, so an ended call would read on.
 */
function untilCallEnds(
  sources: WorktreeHealthSources,
  signal: AbortSignal,
): WorktreeHealthSources {
  const open =
    <Args extends unknown[], Value>(read: (...args: Args) => Promise<Value>) =>
    (...args: Args): Promise<Value> =>
      signal.aborted ? Promise.reject(canopyCancelledError()) : read(...args);
  return {
    worktreePath: sources.worktreePath,
    readWorkspace: open(() => sources.readWorkspace()),
    listRepositoryEntries: open(() => sources.listRepositoryEntries()),
    readWorktreeRow: open(() => sources.readWorktreeRow()),
    stat: open((path: string) => sources.stat(path)),
    lstat: open((path: string) => sources.lstat(path)),
    readText: open((path: string) => sources.readText(path)),
    confirmWorkTree: open((path: string) => sources.confirmWorkTree(path)),
    now: () => sources.now(),
  };
}

export function createWorkerGitWorktreeHealthHandlers<Worktree>(
  host: WorkerGitWorktreeHealthHost<Worktree>,
): WorkerGitWorktreeHealthHandlers {
  return {
    'worker.git.worktree.health.get': async (
      params,
      context,
    ): Promise<WorkerGitWorktreeHealthGetResult> => {
      assertWorkerGitServedSelection(params.scope, host);
      // An ended call resolves no worktree: resolving reads its records.
      if (context.signal.aborted) throw canopyCancelledError();
      let worktree: Worktree;
      try {
        worktree = await host.resolveWorktree(params, context);
      } catch (error) {
        if (error instanceof WorkerGitScopeError) throw scopeError(error);
        throw error;
      }
      // The sources take the call's signal; an ended call reads no more and
      // reports no result, even one its reads raced to.
      if (context.signal.aborted) throw canopyCancelledError();
      const issue = await inspectWorktreeHealth(
        untilCallEnds(host.sources(worktree, context), context.signal),
      );
      if (context.signal.aborted) throw canopyCancelledError();
      host.observe?.(worktree, issue);
      return toWorkerGitWorktreeHealthResult(issue);
    },
  };
}
