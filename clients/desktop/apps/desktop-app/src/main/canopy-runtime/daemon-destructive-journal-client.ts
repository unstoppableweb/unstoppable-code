import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  isCanopyAnswer,
  isCanopyInvalidResult,
} from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  WORKTREE_RECOVERY_JOURNAL_GRANTS,
  type CoreWorktreeRecoveryJournalReadParams,
  type CoreWorktreeRecoveryJournalReadResult,
  type CoreWorktreeRecoveryJournalWriteParams,
  type CoreWorktreeRecoveryJournalWriteResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import type {
  ElectronDaemonRouteSessionOptions,
  ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

const READ = 'core.worktree.recovery.journal.read';
const WRITE = 'core.worktree.recovery.journal.write';
export const DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS = 15_000;
export const DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS = 30_000;

export class DestructiveJournalUnavailableError extends Error {
  public readonly code = 'journal-unavailable';
  public constructor(
    public readonly underlying: unknown,
    message = 'The worktree recovery journal could not be saved.',
  ) {
    super(message);
    this.name = 'DestructiveJournalUnavailableError';
  }
}

export type DestructiveJournalReadSessionHost = Omit<
  ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
  | 'operations'
  | 'clientInstanceId'
  | 'grants'
  | 'unavailable'
  | 'notOffered'
  | 'rpcTimeoutMs'
>;

const DRAINED_SENTINEL = Symbol('drained-journal-read-error');
const nonRetriableReadErrors = new WeakSet<object>();
const drainUnconfirmedReadErrors = new WeakSet<object>();
const pendingDrains = new WeakMap<object, Promise<void>>();
const activeDrainConfirmations = new Set<Promise<void>>();

export const DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS: readonly number[] = [
  0, 1_000, 2_000, 5_000, 10_000, 30_000,
];
export const DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS = 5 * 60_000;

function daemonAnswered(error: unknown): boolean {
  return isCanopyAnswer(error) || isCanopyInvalidResult(error);
}

function markNonRetriableReadError(error: unknown): void {
  if (typeof error === 'object' && error !== null) {
    nonRetriableReadErrors.add(error);
  }
}

function isNonRetriableReadError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    nonRetriableReadErrors.has(error)
  );
}

export async function createDestructiveJournalReadSessions(
  host: DestructiveJournalReadSessionHost,
  options?: { readonly rpcTimeoutMs?: number },
): Promise<ElectronDaemonRouteSessions<ElectronDaemonClient>> {
  const { createElectronDaemonRouteSessions } =
    await import('./electron-daemon-connection');
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs:
      options?.rpcTimeoutMs ?? DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
    ...host,
    operations: [READ],
    clientInstanceId: 'electron-main:destructive-journal-read',
    grants: [WORKTREE_RECOVERY_JOURNAL_GRANTS.read],
    unavailable: () =>
      new DestructiveJournalUnavailableError(
        new Error('The background service is unavailable.'),
        'The worktree recovery journal could not be inspected.',
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'The worktree recovery journal could not be inspected.',
        retry: { kind: 'never' },
      }),
  });
}

let defaultReadSessions:
  | Promise<ElectronDaemonRouteSessions<ElectronDaemonClient>>
  | undefined;

function getDefaultReadSessions(): Promise<
  ElectronDaemonRouteSessions<ElectronDaemonClient>
> {
  return (defaultReadSessions ??= (async () => {
    const [
      {
        getElectronDaemonConnections,
        getElectronDaemonFilesContext,
        isAdmittedAnotherBuildDaemon,
        onElectronDaemonLeaseActive,
      },
      { getElectronDaemonHealth },
      { getDaemonOwnerSession },
    ] = await Promise.all([
      import('./electron-daemon-access'),
      import('./electron-daemon-health'),
      import('./electron-daemon-owner'),
    ]);
    return createDestructiveJournalReadSessions({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () => undefined,
        noteFallback: () => undefined,
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    });
  })().catch((error: unknown) => {
    defaultReadSessions = undefined;
    throw error;
  }));
}

export async function queryJournalReadOnSessions(
  sessions: ElectronDaemonRouteSessions<ElectronDaemonClient>,
  params: CoreWorktreeRecoveryJournalReadParams,
  options?: {
    readonly signal?: AbortSignal;
    readonly daemonDeadlineAtMs?: number;
    readonly onDispatched?: () => void;
  },
): Promise<CoreWorktreeRecoveryJournalReadResult> {
  const wireDeadlineAtMs =
    options?.daemonDeadlineAtMs ??
    Date.now() + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS;
  let dispatched = false;
  let unanswered = 0;
  let inFlightTimedOutOrCancelled = false;
  let drainedDaemonError: unknown;
  try {
    const outcome = await sessions.run<
      CoreWorktreeRecoveryJournalReadResult | typeof DRAINED_SENTINEL
    >(READ, (session, callOptions) => {
      if (Date.now() >= wireDeadlineAtMs) {
        throw new CanopyOperationError({
          kind: 'deadline_exceeded',
          message: 'The worktree recovery journal could not be inspected.',
          retry: { kind: 'never' },
        });
      }
      const effectiveDeadlineAtMs = Math.min(
        wireDeadlineAtMs,
        Date.parse(callOptions.metadata.deadlineAt),
      );
      const daemonDeadlineAt = new Date(effectiveDeadlineAtMs).toISOString();
      const signal = options?.signal
        ? AbortSignal.any([callOptions.signal, options.signal])
        : callOptions.signal;
      if (signal.aborted) {
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'The worktree recovery journal could not be inspected.',
          retry: { kind: 'never' },
        });
      }
      const onCallAbort = (): void => {
        inFlightTimedOutOrCancelled = true;
      };
      signal.addEventListener('abort', onCallAbort, { once: true });
      dispatched = true;
      unanswered += 1;
      options?.onDispatched?.();
      return session
        .query(READ, params, {
          metadata: { deadlineAt: daemonDeadlineAt },
          signal,
        })
        .then(
          (result) => {
            unanswered -= 1;
            return result;
          },
          (error: unknown): typeof DRAINED_SENTINEL => {
            const answered = daemonAnswered(error);
            if (answered) unanswered -= 1;
            const kind =
              error instanceof CanopyClientError ||
              error instanceof CanopyOperationError
                ? error.payload.kind
                : undefined;
            if (kind === 'deadline_exceeded' || kind === 'cancelled') {
              inFlightTimedOutOrCancelled = true;
              if (answered) {
                drainedDaemonError = error;
                return DRAINED_SENTINEL;
              }
            }
            throw error;
          },
        )
        .finally(() => {
          signal.removeEventListener('abort', onCallAbort);
        });
    });
    if (outcome === DRAINED_SENTINEL) {
      throw new CanopyOperationError(
        {
          kind: 'deadline_exceeded',
          message: 'The worktree recovery journal could not be inspected.',
          retry: { kind: 'never' },
        },
        drainedDaemonError,
      );
    }
    return outcome;
  } catch (error) {
    let thrown = error;
    if (inFlightTimedOutOrCancelled) {
      thrown = new CanopyOperationError(
        {
          kind: 'deadline_exceeded',
          message: 'The worktree recovery journal could not be inspected.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (dispatched || inFlightTimedOutOrCancelled) {
      markNonRetriableReadError(thrown);
    }
    if (unanswered > 0 && typeof thrown === 'object' && thrown !== null) {
      drainUnconfirmedReadErrors.add(thrown);
    }
    throw thrown;
  }
}

function isDrainUnconfirmedReadError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    drainUnconfirmedReadErrors.has(error)
  );
}

async function confirmJournalScanDrained(holdUntilMs: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const delays = DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS;
    const remainingMs = holdUntilMs - Date.now();
    if (remainingMs <= 0) {
      logMainProcessWarn(
        'W5 journal inspection drain unconfirmed; releasing journal access after the hold ceiling',
        { holdMaxMs: DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS },
      );
      return;
    }
    const delayMs = Math.min(
      delays[Math.min(attempt, delays.length - 1)] ?? 0,
      remainingMs,
    );
    if (delayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    const probeAbort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        destructiveJournalTransport.read(
          {},
          probeAbort.signal,
          Date.now() + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              const timeout = new Error('The drain probe did not answer.');
              probeAbort.abort(timeout);
              reject(timeout);
            },
            Math.max(
              1,
              Math.min(
                DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
                holdUntilMs - Date.now(),
              ),
            ),
          );
        }),
      ]);
      return;
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
}

export function journalInspectionDrained(error: unknown): Promise<void> {
  return (
    (typeof error === 'object' && error !== null
      ? pendingDrains.get(error)
      : undefined) ?? Promise.resolve()
  );
}

export async function journalInspectionsDrainedForTests(): Promise<void> {
  while (activeDrainConfirmations.size > 0)
    await Promise.all([...activeDrainConfirmations]);
}

export const destructiveJournalTransport = {
  async read(
    params: CoreWorktreeRecoveryJournalReadParams,
    signal?: AbortSignal,
    daemonDeadlineAtMs?: number,
    onDispatched?: () => void,
  ): Promise<CoreWorktreeRecoveryJournalReadResult> {
    const sessions = await getDefaultReadSessions().catch((error: unknown) => {
      throw new DestructiveJournalUnavailableError(
        error,
        'The worktree recovery journal could not be inspected.',
      );
    });
    return queryJournalReadOnSessions(sessions, params, {
      signal,
      daemonDeadlineAtMs,
      onDispatched,
    });
  },
  async write(
    params: CoreWorktreeRecoveryJournalWriteParams,
  ): Promise<CoreWorktreeRecoveryJournalWriteResult> {
    const { getDaemonOwnerSession } = await import('./electron-daemon-owner');
    const session = await getDaemonOwnerSession().catch((error: unknown) => {
      throw new DestructiveJournalUnavailableError(error);
    });
    return session.client.instruction(WRITE, params);
  },
  async heldRemovals(workspaceId: string): Promise<readonly string[]> {
    const { listWorktreeRecoveryInDaemon } =
      await import('../lib/daemon-worktree-recovery-route');
    const listed = await listWorktreeRecoveryInDaemon({ workspaceId });
    return listed?.archiving?.map(({ operationId }) => operationId) ?? [];
  },
};

export async function readHeldRemovals(
  workspaceId: string,
): Promise<ReadonlySet<string>> {
  try {
    return new Set(await destructiveJournalTransport.heldRemovals(workspaceId));
  } catch (error) {
    logMainProcessWarn('Could not ask which worktrees are being archived', {
      workspaceId,
      error,
    });
    return new Set();
  }
}

function refused(error: unknown, moving: boolean): boolean {
  return (
    error instanceof CanopyClientError &&
    [
      ...(moving ? [] : ['failed_precondition', 'not_found']),
      'invalid_argument',
      'permission_denied',
      'capability_unavailable',
    ].includes(error.payload.kind)
  );
}

function readRefused(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (!payload) return false;
  if (payload.retry.kind === 'never') return true;
  return [
    'failed_precondition',
    'not_found',
    'invalid_argument',
    'permission_denied',
    'capability_unavailable',
    'deadline_exceeded',
    'cancelled',
  ].includes(payload.kind);
}

async function current(path: string): Promise<string | null> {
  try {
    const bytes = await readFile(path);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw new DestructiveJournalUnavailableError(error);
  }
}

async function change(
  path: string,
  next: CoreWorktreeRecoveryJournalWriteParams['change'],
): Promise<void> {
  await send({
    name: basename(path),
    expected: await current(path),
    writeId: randomUUID(),
    change: next,
  });
}

export function moveJournalEntry(
  name: string,
  identity: string,
): Promise<CoreWorktreeRecoveryJournalWriteResult> {
  return send({
    name,
    expected: null,
    writeId: randomUUID(),
    change: { kind: 'moveAside', identity },
  });
}

let pendingMove: CoreWorktreeRecoveryJournalWriteParams | undefined;
export async function settleJournalMove(): Promise<void> {
  const pending = pendingMove;
  if (!pending) return;
  await destructiveJournalTransport.write(pending);
  if (pendingMove === pending) pendingMove = undefined;
}

async function send(
  params: CoreWorktreeRecoveryJournalWriteParams,
): Promise<CoreWorktreeRecoveryJournalWriteResult> {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        destructiveJournalTransport.write(params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('The journal save did not answer in time.')),
            DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
          );
        }),
      ]);
      const uncertain = pendingMove;
      if (params.change.kind === 'moveAside') pendingMove = undefined;
      if (uncertain && result.refusal) break;
      return result;
    } catch (error) {
      failure = error;
      if (refused(error, params.change.kind === 'moveAside')) break;
      if (error instanceof DestructiveJournalUnavailableError) continue;
      if (params.change.kind === 'moveAside')
        pendingMove = {
          ...params,
          change: { ...params.change, settleOnly: true },
        };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new DestructiveJournalUnavailableError(failure);
}

export async function inspectJournalEntries(): Promise<CoreWorktreeRecoveryJournalReadResult> {
  const startedAt = Date.now();
  const callDeadlineAtMs = startedAt + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS;
  let failure: unknown;
  let drainUnconfirmed = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remainingOuterMs = callDeadlineAtMs - Date.now();
    if (remainingOuterMs <= 0) {
      failure ??= new Error('The journal inspection did not answer in time.');
      break;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let attemptDispatched = false;
    const attemptAbort = new AbortController();
    try {
      return await Promise.race([
        destructiveJournalTransport.read(
          {},
          attemptAbort.signal,
          callDeadlineAtMs,
          () => {
            attemptDispatched = true;
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const timeout = new Error(
              'The journal inspection did not answer in time.',
            );
            attemptAbort.abort(timeout);
            reject(timeout);
          }, remainingOuterMs);
        }),
      ]);
    } catch (error) {
      failure = error;
      if (
        (timedOut && attemptDispatched) ||
        isDrainUnconfirmedReadError(error)
      ) {
        drainUnconfirmed = true;
        break;
      }
      if (timedOut || readRefused(error) || isNonRetriableReadError(error)) {
        break;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const terminal = new DestructiveJournalUnavailableError(
    failure,
    'The worktree recovery journal could not be inspected.',
  );
  if (drainUnconfirmed) {
    const drained = confirmJournalScanDrained(
      callDeadlineAtMs + DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS,
    );
    activeDrainConfirmations.add(drained);
    void drained.then(() => activeDrainConfirmations.delete(drained));
    pendingDrains.set(terminal, drained);
  }
  throw terminal;
}

export function writeDestructiveJournalEntry(
  path: string,
  bytes: string,
): Promise<void> {
  return change(path, { kind: 'put', bytes });
}

export function removeDestructiveJournalEntry(path: string): Promise<void> {
  return change(path, { kind: 'remove' });
}
