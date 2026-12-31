import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { CanopyDaemonRefusal } from '@canopy/core-client/node';
import { nodeW5FileStore } from './w5-file-store';

/*
 * TRANSITIONAL (CAN-5543, GB12): the W5 store the flip launch installs before
 * any W5 call. Calls wait for the startup handoff, then run on the
 * daemon-backed store, or on the degraded store when the handoff failed:
 * direct reads, every write refused. Never the in-process commit log. Remove
 * at W15 with the legacy writers.
 */

/** Why the handoff failed. Additive: later lanes append, never rename. */
export type W5HandoffFailure =
  | CanopyDaemonRefusal
  /** No daemon could be attached or started: shown as its own warning. */
  | 'daemon_unavailable'
  /** The one-time pre-flip backup was refused; `detail` names its reason. */
  | 'backup_refused'
  /** W11 registration failed, so the in-process host refuses the backup. */
  | 'host_admission_failed'
  /** The in-process commit log worker did not stop, so no daemon spawned. */
  | 'in_process_host_running'
  /** The app quit before the handoff finished; no warning. */
  | 'cancelled';

/** The awaited handoff step at which a failure was observed. */
export type W5HandoffStage =
  | 'admission'
  | 'probe'
  | 'files_context'
  | 'root_scope'
  | 'attach_or_start'
  | 'note_served'
  | 'backup'
  | 'stop_in_process';

export class W5DaemonHandoffError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly reason: W5HandoffFailure,
    /** A path-free sub-reason, such as the backup refusal. */
    readonly detail?: string,
    /** The error behind this one, when there is one. */
    readonly underlying?: unknown,
    /** The handoff step that failed, when known. */
    readonly stage?: W5HandoffStage,
  ) {
    super(
      `W5 startup handoff failed (${reason}${detail ? `: ${detail}` : ''})`,
    );
    this.name = 'W5DaemonHandoffError';
    if (underlying !== undefined)
      Object.defineProperty(this, 'cause', {
        value: underlying,
        configurable: true,
        writable: true,
      });
  }
}

/**
 * The handoff failure each store refuses its writes with, read synchronously
 * (CAN-7316). A degraded store registers its error; a handoff store registers
 * its settled degraded delegate's error. Unregistered stores refuse nothing.
 */
const handoffFailures = new WeakMap<
  object,
  () => W5DaemonHandoffError | undefined
>();

/**
 * The handoff error `store` refuses writes with, or `undefined` while its
 * handoff is pending, after it succeeded, or for an unregistered store. Never
 * waits: read it after an awaited read through the same store has settled.
 */
export function w5HandoffStoreFailure(
  store: object,
): W5DaemonHandoffError | undefined {
  return handoffFailures.get(store)?.();
}

/** Direct reads, as the legacy store reads; every write and keyed call refuses `error`. */
export function createW5DegradedStore(
  error: W5DaemonHandoffError,
): W5CommitLogFileStore {
  const refuse = (): Promise<never> => Promise.reject(error);
  const store: W5CommitLogFileStore = {
    read: (path) => nodeW5FileStore.read(path),
    replace: refuse,
    remove: refuse,
    withCommit: refuse,
    lookupReceipt: refuse,
    reserve: refuse,
    readReservations: refuse,
    updateReservationDiagnostics: refuse,
    releaseReservation: refuse,
    markReservationRecoveryRequired: refuse,
    readRevisions: refuse,
    // Query views read live for it (`handoff-degraded`).
    capture: refuse,
    captureForPreparation: refuse,
  };
  handoffFailures.set(store, () => error);
  return store;
}

/**
 * Waits once for `outcome`, then forwards every call. A rejected outcome
 * selects the degraded store with the handoff's typed error. Once settled,
 * calls forward synchronously, keeping each one's admission context.
 */
export function createW5HandoffStore(
  outcome: Promise<W5CommitLogFileStore>,
): W5CommitLogFileStore {
  let settled: W5CommitLogFileStore | undefined;
  // Set in the same continuation that installs the degraded delegate, so a
  // read that waited on the handoff sees the failure once it resolves.
  let failure: W5DaemonHandoffError | undefined;
  const ready = outcome.then(
    (store) => (settled = store),
    (error: unknown) => {
      failure =
        error instanceof W5DaemonHandoffError
          ? error
          : new W5DaemonHandoffError('daemon_unavailable', undefined, error);
      return (settled = createW5DegradedStore(failure));
    },
  );
  const use = <T>(
    call: (store: W5CommitLogFileStore) => Promise<T>,
  ): Promise<T> => (settled ? call(settled) : ready.then(call));
  const store: W5CommitLogFileStore = {
    read: (path) => use((s) => s.read(path)),
    remove: (path, storage, removal) =>
      use((s) => s.remove(path, storage, removal)),
    replace: (path, contents, storage, replacement) =>
      use((s) => s.replace(path, contents, storage, replacement)),
    withCommit: (options, work) => use((s) => s.withCommit(options, work)),
    lookupReceipt: (receipt) => use((s) => s.lookupReceipt(receipt)),
    reserve: (input) => use((s) => s.reserve(input)),
    readReservations: () => use((s) => s.readReservations()),
    updateReservationDiagnostics: (id, diagnostics) =>
      use((s) => s.updateReservationDiagnostics(id, diagnostics)),
    releaseReservation: (id) => use((s) => s.releaseReservation(id)),
    markReservationRecoveryRequired: (id, diagnostics) =>
      use((s) => s.markReservationRecoveryRequired(id, diagnostics)),
    readRevisions: (...args) => use((s) => s.readRevisions(...args)),
    captureForPreparation: (request) =>
      use((s) =>
        s.captureForPreparation
          ? s.captureForPreparation(request)
          : Promise.resolve({ status: 'unsupported' }),
      ),
    // The caller's signal also covers the wait for the handoff (CAN-9905).
    capture: (request, signal) =>
      use(async (s) => {
        signal?.throwIfAborted();
        if (!s.capture)
          throw new Error('The W5 store has no capture for query views.');
        return s.capture(request, signal);
      }),
  };
  handoffFailures.set(store, () => failure);
  return store;
}
