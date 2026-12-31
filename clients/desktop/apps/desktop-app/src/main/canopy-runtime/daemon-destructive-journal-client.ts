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

/*
 * Electron main's only way to read or write the destructive lifecycle journal
 * (CAN-9912 D3-3a / inspect): core-daemon owns the store. Writes run over the
 * proven owner session and reads run over the launching desktop's proven peer
 * session (with bounded owner adoption and session replacement on surviving
 * daemons). There is no in-process fallback (rule 9882): if the daemon cannot
 * be reached or refuses, the change is not saved and the inspection fails
 * instead of scanning disk in main.
 */

const READ = 'core.worktree.recovery.journal.read';
const WRITE = 'core.worktree.recovery.journal.write';
/**
 * How long one write attempt waits for its reply. A save is a few milliseconds;
 * past this the outcome is unknown, so the attempt is retried with the same
 * write id, and a second timeout counts as not saved. A late reply can only
 * leave the intent saved with no effect run, which recovery already accepts.
 */
export const DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS = 15_000;
/**
 * Client-side bound and wire deadline on one inspection call (acquisition +
 * RPC). Core-daemon reserves drain headroom before this deadline so it settles
 * and replies before the client's local deadline abandons.
 */
export const DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS = 30_000;

/** The journal change or inspection failed on the daemon; no fallback runs. */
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
/**
 * Errors from a dispatched inspection core-daemon never answered (a lost
 * reply, a local timeout, a locally generated `deadline_exceeded`/`cancelled`):
 * the daemon scan, or a birth-order probe it created, may still be running.
 */
const drainUnconfirmedReadErrors = new WeakSet<object>();
/** Settles once core-daemon confirms the scan behind an inspection error drained. */
const pendingDrains = new WeakMap<object, Promise<void>>();
const activeDrainConfirmations = new Set<Promise<void>>();

/**
 * Waits before each drain confirmation probe; the last delay repeats. Held
 * shared access keeps main's exclusive journal writers out meanwhile, which
 * fails closed: they only run once the daemon proves the scan stopped.
 */
export const DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS: readonly number[] = [
  0, 1_000, 2_000, 5_000, 10_000, 30_000,
];
/**
 * Ceiling on holding shared access for an unconfirmed scan, counted from the
 * call's wire deadline. Core-daemon aborts the scan at that deadline (its
 * budget ends 5s earlier), so past it only a stuck filesystem call of the
 * aborted scan could still be running. This bounds how long main's exclusive
 * journal work (Set aside, archive resolution) can wait when the daemon never
 * answers a probe again, e.g. it exited or its route stays latched.
 */
export const DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS = 5 * 60_000;

/**
 * A reply core-daemon sent. `core.worktree.recovery.journal.read` is drained
 * (`DAEMON_DRAINED_QUERIES`): any daemon reply, including
 * `deadline_exceeded`/`cancelled`, is sent only after the handler and every
 * probe it created settled. Client-made errors prove nothing.
 */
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
      // Inspection has no in-process fallback to record.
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

/**
 * Sends one journal inspection query through `sessions` with a wire deadline
 * derived from the original call start (`callDeadlineAtMs`). Core-daemon caps
 * its scan budget strictly before `deadlineAt` and drains before answering
 * (`DAEMON_DRAINED_QUERIES`), so the client receives the drained reply before
 * its local deadline timer abandons. Any failure after dispatch (including lost
 * replies and lease refusals) is marked non-retriable so no second scan can
 * overlap an in-flight one.
 */
export async function queryJournalReadOnSessions(
  sessions: ElectronDaemonRouteSessions<ElectronDaemonClient>,
  params: CoreWorktreeRecoveryJournalReadParams,
  options?: {
    readonly signal?: AbortSignal;
    readonly daemonDeadlineMs?: number;
    readonly daemonDeadlineAtMs?: number;
    /** Called just before the query is handed to the daemon connection. */
    readonly onDispatched?: () => void;
  },
): Promise<CoreWorktreeRecoveryJournalReadResult> {
  const wireDeadlineAtMs =
    options?.daemonDeadlineAtMs ??
    Date.now() +
      (options?.daemonDeadlineMs ?? DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS);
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
      // Abandoned before dispatch (the caller's timeout): never send it.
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
              // Only a daemon reply is drained (DAEMON_DRAINED_QUERIES):
              // return it at once instead of waiting for sessions.run's
              // longer outer deadline. A locally made one stays unconfirmed.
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

/**
 * Resolves once core-daemon proves every scan admitted before this call has
 * settled. The daemon admits scans to its serialized inspection queue in
 * arrival order and a queue slot never settles before the slots ahead of it
 * (destructive-journal-store.ts `sharedRead`), so a probe that returns a scan
 * result ran only after the unanswered scan and its probe cleanup finished.
 * A probe without a scan result (no reply, refusal, daemon away, a drained
 * `deadline_exceeded` while still queued) proves nothing and is retried.
 */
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
      // Unconfirmed: keep holding and probe again.
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Settles once core-daemon has confirmed that the scan behind `error` (an
 * inspection failure from `inspectJournalEntries`) drained; at once for
 * errors the daemon answered or that never reached it. Callers holding
 * `withSharedLifecycleJournalAccess` keep it until this settles, so a local
 * timeout or a lost reply never lets a main exclusive writer in early.
 */
export function journalInspectionDrained(error: unknown): Promise<void> {
  return (
    (typeof error === 'object' && error !== null
      ? pendingDrains.get(error)
      : undefined) ?? Promise.resolve()
  );
}

/** Test hook: settles once every pending drain confirmation has settled. */
export async function journalInspectionsDrainedForTests(): Promise<void> {
  while (activeDrainConfirmations.size > 0)
    await Promise.all([...activeDrainConfirmations]);
}

/** The daemon calls; jest and the unreachable suite replace `read`/`write`. */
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
    // Loaded on use: the recovery module is imported across main.
    const { getDaemonOwnerSession } = await import('./electron-daemon-owner');
    const session = await getDaemonOwnerSession().catch((error: unknown) => {
      throw new DestructiveJournalUnavailableError(error);
    });
    return session.client.instruction(WRITE, params);
  },
};

/** A refusal: retrying the same change cannot succeed. */
function refused(error: unknown, moving: boolean): boolean {
  return (
    error instanceof CanopyClientError &&
    [
      // A moved or expired lease can race a running move.
      ...(moving ? [] : ['failed_precondition', 'not_found']),
      'invalid_argument',
      'permission_denied',
      'capability_unavailable',
    ].includes(error.payload.kind)
  );
}

/** A read error that must not be retried (refusal, terminal `retry: never`, or confirmed timeout). */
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

/** Unreadable files, links and directories bind by reviewed identity, never a read of their contents. */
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

// Main guards this state with exclusive access. After a lost connection
// no direct scan or main writer can enter until the daemon drains the move.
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
  // One retry with the same write id covers a lost reply (CAN-10006 I3/I4);
  // an outcome still unknown after it counts as not saved.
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
      // A retry after daemon restart can see a missing entry after the first
      // attempt moved it. Never claim a definite refusal after a lost reply.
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

/**
 * Scans `w5/destructive-lifecycles` for unreadable entries on core-daemon
 * without fallback. Derives a single call-start wire deadline (30s) so
 * acquisition time is always deducted and core-daemon's 25s scan budget drains
 * and answers before the client's local deadline fires. Retries once only on
 * transient failures known to precede dispatch; never retries refusals,
 * `retry: never`, post-dispatch failures (lost replies or lease refusals), or
 * timeouts. When a dispatched scan ends without a daemon answer, the thrown
 * error carries a drain confirmation (`journalInspectionDrained`).
 */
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
      // A local timeout abandons a call whose daemon scan may still run, but
      // only once the query was handed to the connection: a timeout during
      // acquisition sent nothing (the aborted call never dispatches later).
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

/** Saves `bytes` at `path`, a journal entry; throws when not saved. */
export function writeDestructiveJournalEntry(
  path: string,
  bytes: string,
): Promise<void> {
  return change(path, { kind: 'put', bytes });
}

/** Removes the journal entry at `path`, if any; throws when not removed. */
export function removeDestructiveJournalEntry(path: string): Promise<void> {
  return change(path, { kind: 'remove' });
}
