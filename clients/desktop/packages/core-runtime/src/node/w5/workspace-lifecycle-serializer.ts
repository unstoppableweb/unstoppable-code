import { CanopyOperationError } from '../../runtime/errors';

/**
 * Who holds a workspace's lifecycle turn. Retention is the only daemon holder
 * today (CAN-9912 L6 D3-0); worktree archive and delete, workspace delete and
 * archived container purge take the same turn as each moves to the daemon.
 */
export type WorkspaceLifecycleHolder =
  | 'retention'
  | 'worktreeArchive'
  | 'worktreeDelete'
  | 'workspaceDelete'
  | 'archivedContainer';

/**
 * The daemon's per-workspace lifecycle serializer (CAN-9912 L6 D3-0, Ruling
 * 9792): the daemon twin of main's `withArchivedWorkspaceOperationLock`.
 * One holder per workspace at a time, in arrival order; another workspace
 * never waits. It is taken before any manifest or list lock, the order main
 * keeps. It lives in the daemon's memory only, so a daemon restart releases
 * every holder; an interrupted destructive step is re-admitted by its
 * journal's recovery, never by a held turn.
 */
export interface WorkspaceLifecycleSerializer {
  /**
   * Runs `work` once it holds `workspaceId`'s turn and releases the turn when
   * it settles. A caller whose signal aborts while it waits leaves the queue
   * and is refused; nothing of its work runs.
   */
  run<T>(
    workspaceId: string,
    holder: WorkspaceLifecycleHolder,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  /** Who holds `workspaceId`'s turn now, if anyone. */
  holder(workspaceId: string): WorkspaceLifecycleHolder | undefined;
}

interface Waiter {
  readonly holder: WorkspaceLifecycleHolder;
  readonly grant: () => void;
}

interface Lane {
  held: WorkspaceLifecycleHolder;
  readonly waiting: Waiter[];
}

function waitAbandoned(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message:
      'This project change was cancelled before another change to the project finished. Nothing was changed.',
    retry: { kind: 'same_idempotency_key' },
  });
}

export function createWorkspaceLifecycleSerializer(): WorkspaceLifecycleSerializer {
  const lanes = new Map<string, Lane>();

  const release = (workspaceId: string, lane: Lane): void => {
    const next = lane.waiting.shift();
    if (next) {
      lane.held = next.holder;
      next.grant();
      return;
    }
    lanes.delete(workspaceId);
  };

  const acquire = async (
    workspaceId: string,
    holder: WorkspaceLifecycleHolder,
    signal: AbortSignal | undefined,
  ): Promise<Lane> => {
    if (signal?.aborted) throw waitAbandoned();
    const lane = lanes.get(workspaceId);
    if (!lane) {
      const held: Lane = { held: holder, waiting: [] };
      lanes.set(workspaceId, held);
      return held;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const at = lane.waiting.indexOf(waiter);
        if (at < 0) return;
        lane.waiting.splice(at, 1);
        reject(waitAbandoned());
      };
      const waiter: Waiter = {
        holder,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      lane.waiting.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return lane;
  };

  return {
    async run(workspaceId, holder, work, signal) {
      const lane = await acquire(workspaceId, holder, signal);
      try {
        return await work();
      } finally {
        release(workspaceId, lane);
      }
    },
    holder: (workspaceId) => lanes.get(workspaceId)?.held,
  };
}
