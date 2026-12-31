import type { W5RecordImageStore } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  W5AuthorityUnreachableError,
  w5NamedUnreadable,
  type W5NamedUnreadableError,
} from '@canopy/core-runtime/node/w5/file-store';
import {
  allowsW5ProjectionOnlyRead,
  runW5FallbackRead,
} from './w5-fallback-read';
import { isUtf8 } from 'node:buffer';
import { basename, dirname } from 'node:path';
import { w5RecordReadPaths } from './paths';
import {
  ownsW5RepositoryLock,
  w5WritersInFlight,
  type W5RepositoryLock,
  type W5WriterInFlight,
} from './w5-repository-locks';
import type {
  W5CommitRequest,
  W5Resource,
} from '@canopy/desktop-shared/node/w5-commit-log';
import {
  createW5CommitLogFileStore as createCoreW5CommitLogFileStore,
  w5ChangedDecisionCount,
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  type W5CommitLogFileStore,
  type W5CommitLogHostPort,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { admitW5Storage } from './w5-storage';
import { currentW5CommitScope, type W5CommitOptions } from './w5-commit-scope';
import { logMainProcessWarn } from './main-process-logging';
import { markE2eStartup } from './e2e-startup-marks';
import { admitStorageWrite } from '@canopy/execution-engine/node/lib/storage-admission';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  W5CommitLogError,
  W5ProcessFileLockTimeoutError,
} from '@canopy/core-runtime/node/w5/commit-log/errors';
import { readWorkspaceIndex } from '@canopy/core-runtime/node';
import { W5_AGGREGATE_KEYS, w5RecordFileClass } from './w5-work-counters';
import { isW5CaptureWorkspaceId } from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import type {
  W5CaptureFile,
  W5CaptureRequest,
  W5CaptureResult,
} from '../w5-commit-log/commit-log-worker-contract';
import {
  assertOutsideW5ReadView,
  failsW5ReadsClosed,
  readFromW5ReadView,
  runInW5CapturedView,
  runInW5UncapturedView,
  type W5ReadViewOutcome,
  type W5ReadViewUncapturedReason,
} from './w5-read-view';
import { nodeW5FileStore, type W5FileStore } from './w5-file-store';
import {
  createW5DegradedStore,
  W5DaemonHandoffError,
  w5HandoffStoreFailure,
} from './w5-handoff-store';
import { noteW5CommitScopeOpened } from './w5-pre-effect-retry';

export {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  w5ResourceKey,
  type W5CommitLogFileStore,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';

/**
 * A W5 failure that proves no application (CAN-4477's rollback set).
 * `recovery-required` can follow a saved decision; unknown errors may have
 * committed.
 */
export function isDefiniteW5Refusal(error: unknown): boolean {
  return (
    error instanceof W5RevisionConflictError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5CommitLogError ||
    error instanceof W5ProcessFileLockTimeoutError ||
    error instanceof W5DaemonHandoffError ||
    (error instanceof W5CommitRefusedError &&
      error.reason !== 'recovery-required')
  );
}

/**
 * The core store bound to desktop main's logger, direct reads and storage
 * admission. Each binding resolves at call time, so test spies still intercept.
 */
export function createW5CommitLogFileStore(
  getHost: () => W5CommitLogHostPort | Promise<W5CommitLogHostPort>,
): W5CommitLogFileStore {
  return createCoreW5CommitLogFileStore({
    getHost,
    warn: (message, context) => logMainProcessWarn(message, context),
    readFile: (filePath) => {
      recordW5Work('read.backend.direct');
      return nodeW5FileStore.read(filePath);
    },
    admit: (targets, operation) => admitW5Storage(targets, operation),
    admitWrite: (target, write) => admitStorageWrite(target, write),
  });
}

let firstReadServed = false;

/** E2E startup mark for the first W5 read either store served. */
function noteW5ReadServed(): void {
  if (firstReadServed) return;
  firstReadServed = true;
  markE2eStartup('w5FirstReadServed');
}

let testStore: W5FileStore | undefined;
let installedStore: W5CommitLogFileStore | undefined;

/** Explicit test injection; production never falls back to direct writes. */
export function __setDesktopW5FileStoreForTests(
  store: W5FileStore | undefined,
): void {
  testStore = store;
}

/** A test store shadows the production slot; the read cache stands aside. */
export function isDesktopW5TestStoreInstalled(): boolean {
  return testStore !== undefined;
}

/**
 * TRANSITIONAL (CAN-5543, GB12): the production slot the flip launch fills
 * before any W5 call, replacing the in-process store for the process's life.
 * Remove at W15 with the in-process store.
 */
export function installDesktopW5FileStore(store: W5CommitLogFileStore): void {
  installedStore = store;
}

const uninitializedDaemonStore = createW5DegradedStore(
  new W5DaemonHandoffError('daemon_unavailable', 'handoff-not-started'),
);

const currentStore = (): W5FileStore =>
  testStore ??
  installedStore ??
  // Import-time and failed-startup callers get only degraded reads, never a local writer.
  uninitializedDaemonStore;

/**
 * The handoff error the current W5 store refuses writes with, when its
 * startup handoff failed (CAN-7316). Synchronous and never waits: `undefined`
 * while the handoff is pending, after it succeeded, before any handoff store
 * is installed (today's throw-and-retry path, so a list that runs then is
 * retried and reloads once the handoff succeeds), and for a store that
 * registers no failure.
 * Callers read it after an index read has settled through the store.
 */
export function desktopW5WriteRefusal(): W5DaemonHandoffError | undefined {
  const store = currentStore();
  return store === uninitializedDaemonStore
    ? undefined
    : w5HandoffStoreFailure(store);
}

export const desktopW5FileStore: W5RecordImageStore = {
  withCommit: (options, work) => withW5Commit(options, work),
  read: async (path) => {
    const captured = readFromW5ReadView(path);
    recordW5Work(
      `read.${w5RecordFileClass(path)}.${captured ? 'view' : 'store'}`,
    );
    const read = await (captured ?? currentStore().read(path));
    if (read.state !== 'unreadable') noteW5ReadServed();
    return read;
  },
  remove: async (path, storage, removal) => {
    assertOutsideW5ReadView();
    await currentStore().remove(path, storage, removal);
  },
  replace: async (path, contents, storage, replacement) => {
    assertOutsideW5ReadView();
    recordW5Work(`replace.${w5RecordFileClass(path)}`);
    await currentStore().replace(path, contents, storage, replacement);
  },
};

export type { W5CommitOptions } from './w5-commit-scope';

function isCommitLogStore(store: W5FileStore): store is W5CommitLogFileStore {
  return (
    'withCommit' in store &&
    typeof store.withCommit === 'function' &&
    'readRevisions' in store &&
    typeof store.readRevisions === 'function'
  );
}

/** Existing Jest direct stores retain their explicit injection; production always stages. */
export async function withW5Commit<T>(
  options: W5CommitOptions,
  work: () => Promise<T>,
): Promise<T> {
  assertOutsideW5ReadView();
  // A scope's work may run effects, so an enclosing unit never reruns it.
  noteW5CommitScopeOpened();
  const store = currentStore();
  return isCommitLogStore(store) ? store.withCommit(options, work) : work();
}

function captureRefusal(error: unknown): W5ReadViewUncapturedReason {
  if (error instanceof W5DaemonHandoffError) return 'handoff-degraded';
  if (
    error instanceof W5CommitRefusedError &&
    error.reason === 'invalid-state'
  ) {
    const reason = error.details.capture;
    if (
      reason === 'unsupported-platform' ||
      reason === 'confinement-unavailable' ||
      reason === 'root-changed' ||
      reason === 'root-unavailable'
    )
      return reason;
    if (reason === 'limit-exceeded') return 'capture-limit';
  }
  return 'capture-failed';
}

const loggedLiveReasons = new Set<W5ReadViewUncapturedReason>();

/** Runs `work` in an uncaptured view, counted by its reason. */
function runUncaptured<T>(
  reason: W5ReadViewUncapturedReason,
  work: (view: W5ReadViewOutcome) => Promise<T>,
  error?: Error,
): Promise<T> {
  recordW5Work(`readView.uncaptured.${reason}`);
  return runInW5UncapturedView(reason, work, error);
}

/** A query the capture cannot serve reads live, recorded in its outcome and logged once. */
function runLive<T>(
  reason: W5ReadViewUncapturedReason,
  work: (view: W5ReadViewOutcome) => Promise<T>,
): Promise<T> {
  if (!loggedLiveReasons.has(reason)) {
    loggedLiveReasons.add(reason);
    logMainProcessWarn('W5 query reads are not captured', { reason });
  }
  return runUncaptured(reason, work);
}

/** The workspace whose worktree list, under today's data root, a lock guards. */
function listLockWorkspaceId(lock: W5RepositoryLock): string | undefined {
  if (lock.kind !== 'list') return undefined;
  const workspaceId = basename(dirname(lock.path));
  return lock.path === w5RecordReadPaths.worktrees(workspaceId)
    ? workspaceId
    : undefined;
}

function worktreeListIds(files: readonly W5CaptureFile[]): Set<string> {
  return new Set(
    files.flatMap((file) =>
      file.kind === 'worktrees' ? [file.workspaceId] : [],
    ),
  );
}

/**
 * CAN-7249: a capture taken while an in-process writer holds a list the
 * query reads would serve the rows from before that writer's commit; the
 * query only waits for the writer later, at its own list lock. So a request
 * waits for writers on the lists it names, then captures. Discovery names
 * its lists only by capturing: it then waits for the writers that were
 * already in flight on lists it captured, and captures once more only if one
 * of them changed a file. Other processes' writers never hold these locks;
 * W5e covers them. A writer that awaits, outside its async context, a read
 * naming a list it holds deadlocks here, even where the query would never
 * lock that list (an unindexed workspace's scoped read).
 */
async function captureAfterListWriters<T>(
  request: W5CaptureRequest,
  capture: () => Promise<T>,
  captured: (result: T) => W5CaptureResult | undefined,
): Promise<T> {
  // A lock holder's own reads, and work it spawns, must not wait on it.
  if (ownsW5RepositoryLock()) return capture();
  let waited = false;
  let waitedFor = 0;
  const waitFor = async (
    writers: readonly W5WriterInFlight[],
  ): Promise<void> => {
    if (!waited) recordW5Work('readView.waited.writer');
    waited = true;
    const startedAt = performance.now();
    await Promise.all(writers.map((writer) => writer.released));
    waitedFor += performance.now() - startedAt;
  };
  const listWriters = (
    matches: (workspaceId: string) => boolean,
  ): { writer: W5WriterInFlight; workspaceId: string }[] =>
    w5WritersInFlight((lock) => {
      const workspaceId = listLockWorkspaceId(lock);
      return workspaceId !== undefined && matches(workspaceId);
    }).flatMap((writer) => {
      const workspaceId = listLockWorkspaceId(writer.lock);
      return workspaceId === undefined ? [] : [{ writer, workspaceId }];
    });
  try {
    const named = worktreeListIds(request.files);
    const scoped = listWriters((workspaceId) => named.has(workspaceId));
    if (scoped.length) await waitFor(scoped.map(({ writer }) => writer));
    if (!request.discoverWorkspaces) return await capture();
    const pending = listWriters((workspaceId) => !named.has(workspaceId)).map(
      (entry) => ({
        ...entry,
        changed: w5ChangedDecisionCount(entry.writer.lock.path),
      }),
    );
    const first = await capture();
    if (!pending.length) return first;
    const capturedIds = worktreeListIds(captured(first)?.files ?? []);
    const racing = pending.filter(({ workspaceId }) =>
      capturedIds.has(workspaceId),
    );
    if (!racing.length) return first;
    await waitFor(racing.map(({ writer }) => writer));
    if (
      racing.every(
        ({ writer, changed }) =>
          w5ChangedDecisionCount(writer.lock.path) === changed,
      )
    )
      return first;
    recordW5Work('readView.recaptured.writer');
    return await capture();
  } finally {
    if (waited)
      recordW5Work('readView.waited.writer.us', Math.round(waitedFor * 1000));
  }
}

/**
 * Runs one query's W5 reads over one worker capture of `request`. Writes
 * are refused. Where capture is unsupported, over its limits, or cannot name
 * a workspace or decode the index naming it, the whole query reads live and
 * the outcome says so; a failed capture, or a data root that did not
 * resolve or no longer resolves to its anchored path, fails every read
 * closed. Inside a mutation scope, its staged
 * reads apply unchanged.
 */
export interface W5ReadViewOptions {
  /** Cancels the capture attempt and rejects if aborted before capture completes. */
  readonly signal?: AbortSignal;
  /** Skips waiting behind in-process list writers before capturing. */
  readonly skipWriterWait?: boolean;
  /**
   * Optional bounded probe budget for capture when `allowsW5ProjectionOnlyRead()`
   * is active: if capture stalls past this budget while `signal` is still live,
   * aborts capture and switches to `runW5FallbackRead` (CAN-9905).
   */
  readonly captureTimeoutMs?: number;
}

function w5ReadViewAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

export async function runW5ReadView<T>(
  request: W5CaptureRequest,
  work: (view: W5ReadViewOutcome) => Promise<T>,
  options?: W5ReadViewOptions,
): Promise<T> {
  const callerSignal = options?.signal;
  callerSignal?.throwIfAborted();
  recordW5Work(W5_AGGREGATE_KEYS.queryReadView);
  if (currentW5CommitScope()) {
    recordW5Work('readView.uncaptured.mutation-scope');
    return work({ status: 'uncaptured', reason: 'mutation-scope' });
  }
  const store = currentStore();
  if (!isCommitLogStore(store) || !store.capture)
    return runUncaptured('direct-store', work);
  if (
    !request.files.every(
      (file) =>
        !('workspaceId' in file) || isW5CaptureWorkspaceId(file.workspaceId),
    )
  )
    return runLive('unsupported-id', work);
  const useCaptureTimeout =
    options?.captureTimeoutMs !== undefined && allowsW5ProjectionOnlyRead();
  const captureController = useCaptureTimeout
    ? new AbortController()
    : undefined;
  const effectiveSignal = captureController
    ? captureController.signal
    : callerSignal;
  let captureTimedOut = false;
  let captured: { capture: W5CaptureResult; root: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  let captureError: { readonly value: unknown } | undefined;
  try {
    const capture = store.capture.bind(store);
    const runCapture = (): Promise<{
      capture: W5CaptureResult;
      root: string;
    }> => capture(request, effectiveSignal);
    const capturePromise = options?.skipWriterWait
      ? runCapture()
      : captureAfterListWriters(
          request,
          runCapture,
          (result) => result.capture,
        );
    const racers: Array<
      Promise<{ capture: W5CaptureResult; root: string } | undefined>
    > = [capturePromise];
    if (callerSignal) {
      racers.push(
        new Promise<never>((_, reject) => {
          onCallerAbort = (): void => {
            captureController?.abort(callerSignal.reason);
            void capturePromise.catch(() => undefined);
            reject(w5ReadViewAbortError(callerSignal));
          };
          if (callerSignal.aborted) {
            onCallerAbort();
            return;
          }
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }),
      );
    }
    if (useCaptureTimeout && options.captureTimeoutMs !== undefined) {
      racers.push(
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            captureTimedOut = true;
            captureController?.abort();
            void capturePromise.catch(() => undefined);
            resolve(undefined);
          }, options.captureTimeoutMs);
        }),
      );
    }
    captured =
      racers.length === 1 ? await capturePromise : await Promise.race(racers);
  } catch (error) {
    captureError = { value: error };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
  if (callerSignal?.aborted) throw w5ReadViewAbortError(callerSignal);
  if (captureError) {
    const error = captureError.value;
    if (captureTimedOut && allowsW5ProjectionOnlyRead()) {
      return runW5FallbackRead(work);
    }
    if (error instanceof W5AuthorityUnreachableError) {
      if (allowsW5ProjectionOnlyRead()) return runW5FallbackRead(work);
      return runInW5UncapturedView('capture-failed', work, error);
    }
    const reason = captureRefusal(error);
    if (!failsW5ReadsClosed(reason)) return runLive(reason, work);
    logMainProcessWarn('W5 query capture failed; its reads fail closed', {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    return runUncaptured(
      reason,
      work,
      error instanceof Error ? error : undefined,
    );
  }
  if (captureTimedOut || !captured) {
    if (allowsW5ProjectionOnlyRead()) return runW5FallbackRead(work);
    return runInW5UncapturedView('capture-failed', work);
  }
  const skipped = discoverySkippedReads(captured.capture);
  if (skipped) return runLive(skipped, work);
  recordW5Work('readView.captured');
  noteW5ReadServed();
  return runInW5CapturedView(captured.capture, captured.root, work);
}

/**
 * Why discovery left out files of a workspace the query's index will name:
 * one it cannot name, or every one behind bytes it will not decode.
 */
function discoverySkippedReads(
  capture: W5CaptureResult,
): W5ReadViewUncapturedReason | undefined {
  if (capture.discovery !== 'invalid-index') return undefined;
  const index = capture.files.find((file) => file.kind === 'index');
  if (index?.state !== 'present') return undefined;
  const bytes = Buffer.from(index.base64, 'base64');
  recordW5Work(W5_AGGREGATE_KEYS.indexDecodedBytes, bytes.byteLength);
  // The repositories' own lenient decoding, as the captured view serves it.
  const { entries } = readWorkspaceIndex(
    { state: 'present', raw: bytes.toString('utf8') },
    () => undefined,
  );
  const captured = (
    kind: 'manifest' | 'worktrees',
    workspaceId: string,
  ): boolean =>
    capture.files.some(
      (file) =>
        file.kind === kind &&
        'workspaceId' in file &&
        file.workspaceId === workspaceId,
    );
  if (
    entries.every(
      (entry) =>
        captured('manifest', entry.id) && captured('worktrees', entry.id),
    )
  )
    return undefined;
  return isUtf8(bytes) ? 'unsupported-id' : 'undecodable-index';
}

export type W5PreparationFallbackReason =
  | 'mutation-scope'
  | 'direct-store'
  | 'preparation-unsupported'
  | 'unsupported-id'
  | 'unsupported-platform'
  | 'confinement-unavailable'
  | 'handoff-degraded'
  | 'capture-limit'
  | 'undecodable-index';

export type W5MetadataCaptureOutcome =
  | { status: 'captured'; capture: W5CaptureResult }
  | {
      status: 'failed-closed';
      reason: 'root-changed' | 'root-unavailable' | 'capture-failed';
      cause: unknown;
      readError?: Error;
      named?: W5NamedUnreadableError;
    };

export type W5PreparationBinding =
  | { status: 'fallback'; reason: W5PreparationFallbackReason; cause?: unknown }
  | {
      status: 'prepared';
      outcome: W5MetadataCaptureOutcome;
      bind<T>(work: () => Promise<T>): Promise<T>;
    };

/** Capture admission ends before this short, decoder-only binding can be used. */
export async function prepareW5ReadBinding(
  request: W5CaptureRequest,
): Promise<W5PreparationBinding> {
  recordW5Work(W5_AGGREGATE_KEYS.queryPreparation);
  if (currentW5CommitScope())
    return { status: 'fallback', reason: 'mutation-scope' };
  const store = currentStore();
  if (!isCommitLogStore(store))
    return { status: 'fallback', reason: 'direct-store' };
  if (!store.captureForPreparation)
    return { status: 'fallback', reason: 'preparation-unsupported' };
  if (
    !request.files.every(
      (file) =>
        !('workspaceId' in file) || isW5CaptureWorkspaceId(file.workspaceId),
    )
  )
    return { status: 'fallback', reason: 'unsupported-id' };
  try {
    const captureForPreparation = store.captureForPreparation.bind(store);
    const result = await captureAfterListWriters(
      request,
      () => captureForPreparation(request),
      (prepared) =>
        prepared.status === 'captured' ? prepared.capture : undefined,
    );
    if (result.status === 'unsupported')
      return { status: 'fallback', reason: 'preparation-unsupported' };
    const skipped = discoverySkippedReads(result.capture);
    if (skipped === 'unsupported-id' || skipped === 'undecodable-index')
      return { status: 'fallback', reason: skipped };
    return {
      status: 'prepared',
      outcome: { status: 'captured', capture: result.capture },
      bind: (work) => runInW5CapturedView(result.capture, result.root, work),
    };
  } catch (cause) {
    const reason = captureRefusal(cause);
    if (
      reason === 'unsupported-platform' ||
      reason === 'confinement-unavailable' ||
      reason === 'handoff-degraded' ||
      reason === 'capture-limit'
    )
      return { status: 'fallback', reason, cause };
    const failedReason =
      reason === 'root-changed' || reason === 'root-unavailable'
        ? reason
        : 'capture-failed';
    const readError = cause instanceof Error ? cause : undefined;
    const named = w5NamedUnreadable(cause);
    return {
      status: 'prepared',
      outcome: {
        status: 'failed-closed',
        reason: failedReason,
        cause,
        ...(readError ? { readError } : {}),
        ...(named ? { named } : {}),
      },
      bind: (work) => runInW5UncapturedView(failedReason, work, readError),
    };
  }
}

/** Current revisions through the recovered worker, for a later edit's preconditions. */
export function readW5Revisions(
  resources: readonly W5Resource[],
  forCommit?: boolean,
): Promise<NonNullable<W5CommitRequest['expectedRevisions']>> {
  const store = currentStore();
  if (!isCommitLogStore(store))
    throw new Error('Revision reads require the W5 commit log store');
  return forCommit
    ? store.readRevisions(resources, true)
    : store.readRevisions(resources);
}

/** Keyed admission never acquires repository leases or the final decision queue. */
export function getW5ReceiptStore(): Pick<
  W5CommitLogFileStore,
  | 'lookupReceipt'
  | 'reserve'
  | 'releaseReservation'
  | 'markReservationRecoveryRequired'
> {
  const store = currentStore();
  if (!isCommitLogStore(store))
    throw new Error('Keyed changes require the W5 commit log store');
  return store;
}

/** Only explicitly injected legacy test stores bypass identity reservations. */
export function getW5IdentityStore(): W5CommitLogFileStore | undefined {
  const store = currentStore();
  return isCommitLogStore(store) ? store : undefined;
}
