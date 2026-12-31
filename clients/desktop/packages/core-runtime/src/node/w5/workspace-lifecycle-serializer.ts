import { CanopyOperationError } from '../../runtime/errors';

export type WorkspaceLifecycleHolder =
  | 'retention'
  | 'worktreeArchive'
  | 'worktreeDelete'
  | 'workspaceDelete'
  | 'archivedContainer';

export interface WorkspaceLifecycleSerializer {
  run<T>(
    workspaceId: string,
    holder: WorkspaceLifecycleHolder,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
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
