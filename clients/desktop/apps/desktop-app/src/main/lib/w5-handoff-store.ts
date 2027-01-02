import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { CanopyDaemonRefusal } from '@canopy/core-client/node';
import { nodeW5FileStore } from './w5-file-store';

export type W5HandoffFailure =
  | CanopyDaemonRefusal
  | 'daemon_unavailable'
  | 'backup_refused'
  | 'host_admission_failed'
  | 'in_process_host_running'
  | 'cancelled';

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
    readonly detail?: string,
    readonly underlying?: unknown,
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

const handoffFailures = new WeakMap<
  object,
  () => W5DaemonHandoffError | undefined
>();

export function w5HandoffStoreFailure(
  store: object,
): W5DaemonHandoffError | undefined {
  return handoffFailures.get(store)?.();
}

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
    capture: refuse,
    captureForPreparation: refuse,
  };
  handoffFailures.set(store, () => error);
  return store;
}

export function createW5HandoffStore(
  outcome: Promise<W5CommitLogFileStore>,
): W5CommitLogFileStore {
  let settled: W5CommitLogFileStore | undefined;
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
