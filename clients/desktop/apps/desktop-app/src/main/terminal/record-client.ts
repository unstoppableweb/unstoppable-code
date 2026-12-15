import {
  fitsWorkerTerminalId,
  WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION,
  WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  type WorkerTerminalRecordOp,
  type WorkerTerminalRecordApplyParams,
  type WorkerTerminalRecordApplyResult,
  type WorkerTerminalRecordClient,
  type WorkerTerminalRecordHistoryReadParams,
  type WorkerTerminalRecordHistoryReadResult,
  type WorkerTerminalRecordOpenResult,
  type WorkerTerminalRecordRetireParams,
  type WorkerTerminalRecordShutdownParams,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { TerminalDaemonRoute } from '../canopy-runtime/daemon-terminal-reads-cutover';

/**
 * Main's calls to the daemon's terminal record authority (CAN-7051), over
 * main's own terminal session. Each call resolves the current session and
 * checks its manifest; a daemon that cannot be reached, or that does not
 * serve the record, answers `null` and the caller defers.
 */
export interface TerminalRecordClientPort {
  /** Whether the current daemon keeps terminal records; never throws. */
  available(): Promise<boolean>;
  /** Cached reachability only: no connection attempt, record read or disk I/O. */
  peekAvailable?(): boolean;
  open(
    client: WorkerTerminalRecordClient,
  ): Promise<WorkerTerminalRecordOpenResult>;
  historyRead(
    params: WorkerTerminalRecordHistoryReadParams,
  ): Promise<WorkerTerminalRecordHistoryReadResult>;
  apply(
    params: WorkerTerminalRecordApplyParams,
  ): Promise<WorkerTerminalRecordApplyResult>;
  retire(
    params: WorkerTerminalRecordRetireParams,
  ): Promise<{ retired: number } | void>;
  shutdown(signal: WorkerTerminalRecordShutdownParams['signal']): Promise<void>;
}

/** The connection serves the record and its revision 2 attribution. */
export function keepsTerminalRecords(
  session: Pick<ElectronDaemonClient, 'manifest'>,
): boolean {
  const { manifest } = session;
  return (
    manifest.has('operations', 'worker.terminal.record.open') &&
    manifest.has('operations', 'worker.terminal.record.apply') &&
    (manifest.schemaRevisions?.get('worker.terminal.create') ?? 0) >=
      WORKER_TERMINAL_RECORD_SCHEMA_REVISION
  );
}

/**
 * The batch as this runtime takes it (CAN-8025). A session upsert naming an
 * imported ID past the new-ID bound goes under `record.apply` revision 2,
 * which lets the record clear the terminal's stored exit on restore; a
 * runtime without it would refuse the batch, so the upsert is left out and
 * the record keeps the stored session and exit. Other batches go unchanged.
 */
export function recordApplyParamsFor(
  params: WorkerTerminalRecordApplyParams,
  storedIdUpserts: boolean,
): WorkerTerminalRecordApplyParams {
  const oversized = (op: WorkerTerminalRecordOp): boolean =>
    op.op === 'session.upsert' && !fitsWorkerTerminalId(op.session.id);
  if ('revision' in params || !params.ops.some(oversized)) return params;
  return storedIdUpserts
    ? { ...params, revision: WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION }
    : { ...params, ops: params.ops.filter((op) => !oversized(op)) };
}

function takesStoredIdUpserts(
  session: Pick<ElectronDaemonClient, 'manifest'>,
): boolean {
  return (
    (session.manifest.schemaRevisions?.get('worker.terminal.record.apply') ??
      0) >= WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION
  );
}

class RecordUnavailableError extends Error {
  public constructor() {
    super('The terminal record authority is unavailable.');
    this.name = 'RecordUnavailableError';
  }
}

let negotiatedSession:
  | { signal: AbortSignal; keepsRecords: boolean }
  | undefined;

/** Updated by every terminal-session negotiation, including non-record callers. */
export function noteTerminalRecordSession(
  session: Pick<ElectronDaemonClient, 'manifest' | 'signal'>,
): void {
  negotiatedSession = {
    signal: session.signal,
    keepsRecords: keepsTerminalRecords(session),
  };
}

async function recordSession(): Promise<ElectronDaemonClient> {
  // A latched daemon is not contacted: each read would respawn it.
  if (getElectronDaemonHealth().isLatched()) throw new RecordUnavailableError();
  const route =
    getDaemonDomainRoute<TerminalDaemonRoute>(DAEMON_DOMAIN_IDS.terminal) ??
    (await import('./daemon-terminal-route'));
  const session = await route.daemonTerminalSession();
  noteTerminalRecordSession(session);
  if (!keepsTerminalRecords(session)) throw new RecordUnavailableError();
  return session;
}

export const daemonTerminalRecordClient: TerminalRecordClientPort = {
  // The existing terminal lease owns reconnect. Probes must not acquire one,
  // which can prepare the data root or relaunch a failed daemon.
  peekAvailable: () =>
    negotiatedSession !== undefined &&
    !negotiatedSession.signal.aborted &&
    negotiatedSession.keepsRecords &&
    getElectronDaemonHealth().getStatus().state === 'ok',
  available: async () => {
    try {
      await recordSession();
      return true;
    } catch {
      return false;
    }
  },
  open: async (client) =>
    (await recordSession()).instruction('worker.terminal.record.open', {
      client,
    }),
  historyRead: async (params) =>
    (await recordSession()).query(
      'worker.terminal.record.history.read',
      params,
    ),
  apply: async (params) => {
    const session = await recordSession();
    return await session.instruction(
      'worker.terminal.record.apply',
      recordApplyParamsFor(params, takesStoredIdUpserts(session)),
    );
  },
  retire: async (params) => {
    return await (
      await recordSession()
    ).instruction('worker.terminal.record.retire', params);
  },
  shutdown: async (signal) => {
    await (
      await recordSession()
    ).instruction('worker.terminal.record.shutdown', { signal });
  },
};
