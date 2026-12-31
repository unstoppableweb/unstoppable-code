import type {
  CanopyErrorPayload,
  OperationRecord,
} from '@canopy/protocol/canopy-core';
import type { RuntimeService } from '../../kernel/service-container';
import {
  OperationCancelRefusedError,
  type OperationRecovery,
  type OperationService,
} from '../operations/service';
import type {
  WorktreeCreateDeferredAdmission,
  WorktreeCreateDeferredAdmitRequest,
  WorktreeCreateDeferredSettlement,
  WorktreeCreateDeferredSetupPort,
  WorktreeCreateInterruptedRow,
  WorktreeCreateRecoverInterrupted,
} from '../w5/workspace-metadata/worktree-create-module';

export const WORKTREE_CREATE_SETUP_OPERATION_KIND =
  'core.worktree.create.setup';

const RECOVER_ATTEMPTS = 30;
const RECOVER_RETRY_MS = 2_000;
const RECOVER_RETRY_MAX_MS = 30_000;

export type DaemonDeferredSetupOperations = Pick<
  OperationService,
  'admit' | 'finishOrRecord' | 'registerDomain'
>;

export interface DaemonDeferredSetups extends WorktreeCreateDeferredSetupPort {
  drain(signal?: AbortSignal): Promise<void>;
  readonly service: RuntimeService;
}

const SETUP_FAILURE: CanopyErrorPayload = {
  kind: 'failed_precondition',
  code: 'core.worktree.recoveryRequired',
  message: 'Worktree setup failed.',
  details: { reason: 'git-error' },
  retry: { kind: 'never' },
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface SetupRow {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

const rowKey = (row: SetupRow): string =>
  JSON.stringify([row.workspaceId, row.worktreeId, row.createdAt]);

type SetupRowState =
  | WorktreeCreateInterruptedRow
  | { readonly state: 'unreadable' };

type SettleIntent = 'setup' | 'failed' | 'abandoned' | 'reconcile';

function settleByRow(
  row: WorktreeCreateInterruptedRow,
  intent: SettleIntent,
): Exclude<OperationRecovery, { status: 'running' | 'queued' | 'lost' }> {
  switch (row.state) {
    case 'ready':
      return { status: 'completed', outcome: { branchName: row.branchName } };
    case 'gone':
      return intent === 'failed'
        ? { status: 'failed', error: SETUP_FAILURE }
        : { status: 'cancelled' };
    case 'recovery-required':
      return { status: 'failed', error: SETUP_FAILURE };
  }
}

export function createDaemonDeferredSetups(options: {
  readonly operations: DaemonDeferredSetupOperations;
  readonly warn?: (message: string, details: Record<string, string>) => void;
}): DaemonDeferredSetups {
  const { operations } = options;
  const tails = new Map<string, Promise<void>>();
  const running = new Set<Promise<void>>();
  const live = new Set<string>();
  let closing = false;
  let announceClosing: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    announceClosing = resolve;
  });
  const delay = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  };
  let recoverRow: WorktreeCreateRecoverInterrupted | undefined;

  const readRow = async (
    row: SetupRow,
    operationId: string,
    attempts = Number.POSITIVE_INFINITY,
  ): Promise<SetupRowState> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (!recoverRow) throw new Error('Worktree create is not composed.');
        return await recoverRow(row);
      } catch (error) {
        if (attempt === RECOVER_ATTEMPTS)
          options.warn?.('worktree_create_setup_row_unreadable', {
            operationId,
            error: errorMessage(error),
          });
        if (closing || attempt >= attempts) return { state: 'unreadable' };
        await delay(
          attempt < RECOVER_ATTEMPTS ? RECOVER_RETRY_MS : RECOVER_RETRY_MAX_MS,
        );
      }
    }
  };

  const recover = async (
    operation: OperationRecord,
  ): Promise<OperationRecovery> => {
    const { workspaceId, worktreeId } = operation.scope;
    const context = operation.origin.context;
    const createdAt =
      typeof context === 'object' &&
      context !== null &&
      !Array.isArray(context) &&
      typeof context.worktreeCreatedAt === 'string'
        ? context.worktreeCreatedAt
        : undefined;
    if (
      workspaceId === undefined ||
      worktreeId === undefined ||
      createdAt === undefined
    )
      return { status: 'lost' };
    const row = { workspaceId, worktreeId, createdAt };
    if (live.has(rowKey(row))) return { status: 'running' };
    const state = await readRow(row, operation.operationId, RECOVER_ATTEMPTS);
    if (state.state !== 'unreadable') return settleByRow(state, 'reconcile');
    settleOnceReadable(row, operation.operationId);
    return { status: 'running' };
  };

  operations.registerDomain({
    domain: 'worktree',
    kinds: [WORKTREE_CREATE_SETUP_OPERATION_KIND],
    restartClass: 'reattachable',
    reconcileOnProcessStart: true,
    recover,
    cancel: () =>
      Promise.reject(
        new OperationCancelRefusedError(
          'Archive the worktree to stop its setup.',
        ),
      ),
  });

  const finish = (
    operationId: string,
    row: SetupRowState,
    intent: SettleIntent,
  ): Promise<unknown> =>
    row.state === 'unreadable'
      ? Promise.resolve()
      : operations.finishOrRecord(operationId, settleByRow(row, intent));

  function settleOnceReadable(row: SetupRow, operationId: string): void {
    const key = rowKey(row);
    live.add(key);
    const work: Promise<void> = readRow(row, operationId)
      .then((state) => finish(operationId, state, 'reconcile'))
      .then(
        () => undefined,
        (error: unknown) => {
          options.warn?.('worktree_create_setup_settle_failed', {
            operationId,
            error: errorMessage(error),
          });
        },
      )
      .finally(() => {
        running.delete(work);
        live.delete(key);
      });
    running.add(work);
  }

  const settle = async (
    operationId: string,
    row: SetupRow,
    settlement: WorktreeCreateDeferredSettlement,
  ): Promise<unknown> => {
    switch (settlement.state) {
      case 'ready':
        return finish(
          operationId,
          { state: 'ready', branchName: settlement.branchName },
          'setup',
        );
      case 'cancelled':
        return finish(operationId, { state: 'gone' }, 'setup');
      case 'failed':
        return finish(operationId, await readRow(row, operationId), 'failed');
    }
  };

  const drain = async (signal?: AbortSignal): Promise<void> => {
    closing = true;
    announceClosing();
    while (running.size > 0) {
      if (signal?.aborted) return;
      const wait = Promise.allSettled([...running]);
      if (!signal) {
        await wait;
        continue;
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done);
          resolve();
        };
        signal.addEventListener('abort', done, { once: true });
        void wait.then(done);
      });
    }
  };

  function admitSetup(
    setup: WorktreeCreateDeferredAdmitRequest,
  ): ReturnType<DaemonDeferredSetupOperations['admit']> {
    return operations.admit({
      kind: WORKTREE_CREATE_SETUP_OPERATION_KIND,
      status: 'running',
      receipt: {
        caller: setup.principalId,
        idempotencyKey: setup.idempotencyKey,
        fingerprint: setup.fingerprint,
      },
      origin: {
        kind: 'client',
        sourceId: setup.principalId,
        context: {
          worktreeCreatedAt: setup.createdAt,
          clientInstanceId: setup.clientInstanceId,
        },
      },
      owner: { kind: 'principal', id: setup.principalId },
      scope: { workspaceId: setup.workspaceId, worktreeId: setup.worktreeId },
    });
  }

  function track(
    setup: WorktreeCreateDeferredAdmitRequest,
    operationId: string,
  ): WorktreeCreateDeferredAdmission {
    const row: SetupRow = {
      workspaceId: setup.workspaceId,
      worktreeId: setup.worktreeId,
      createdAt: setup.createdAt,
    };
    let begin: (work: Promise<unknown>) => void = () => undefined;
    const tracked: Promise<void> = new Promise<Promise<unknown>>((resolve) => {
      begin = resolve;
    })
      .then((work) => work)
      .then(
        () => undefined,
        (error: unknown) => {
          options.warn?.('worktree_create_setup_settle_failed', {
            operationId,
            error: errorMessage(error),
          });
        },
      )
      .finally(() => {
        running.delete(tracked);
        live.delete(rowKey(row));
      });
    running.add(tracked);
    return {
      operationId,
      start: (run): void => {
        const previous = tails.get(setup.workspaceId) ?? Promise.resolve();
        const job = (async (): Promise<void> => {
          await previous;
          let settlement: WorktreeCreateDeferredSettlement;
          try {
            settlement = await run();
          } catch {
            settlement = { state: 'failed' };
          }
          await settle(operationId, row, settlement);
        })();
        tails.set(setup.workspaceId, job);
        void job.finally(() => {
          if (tails.get(setup.workspaceId) === job)
            tails.delete(setup.workspaceId);
        });
        begin(job);
      },
      abandon: (): Promise<void> => {
        begin(
          (async (): Promise<unknown> =>
            finish(
              operationId,
              await readRow(row, operationId),
              'abandoned',
            ))(),
        );
        return tracked;
      },
    };
  }

  return {
    admit: async (setup): Promise<WorktreeCreateDeferredAdmission> => {
      if (closing) throw new Error('The daemon is stopping.');
      let operationId: string;
      let admitting: () => void = () => undefined;
      const pending = new Promise<void>((resolve) => {
        admitting = resolve;
      });
      running.add(pending);
      const key = rowKey(setup);
      live.add(key);
      try {
        const admitted = await admitSetup(setup);
        if (admitted.status !== 'accepted')
          throw new Error('A setup is already recorded under this key.');
        operationId = admitted.operation.operationId;
      } catch (error) {
        live.delete(key);
        throw error;
      } finally {
        running.delete(pending);
        admitting();
      }
      return track(setup, operationId);
    },
    attachRecovery: (attached): void => {
      recoverRow = attached;
    },
    drain,
    service: {
      name: 'worktree-deferred-setups',
      plane: 'core',
      stop: { 5: (signal) => drain(signal) },
    },
  };
}
