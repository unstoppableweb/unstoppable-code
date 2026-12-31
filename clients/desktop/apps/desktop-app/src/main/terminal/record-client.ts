import {
  fitsWorkerTerminalId,
  WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION,
  WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION,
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
 * A producer's batch as main queues it: every op of the newest `record.apply`
 * revision, sent under the revision the runtime takes
 * ({@link recordApplyParamsFor}).
 */
export interface TerminalRecordApplyBatch {
  client: WorkerTerminalRecordApplyParams['client'];
  producer: WorkerTerminalRecordApplyParams['producer'];
  seq: number;
  generation?: number;
  sealed?: WorkerTerminalRecordApplyParams['sealed'];
  ops: WorkerTerminalRecordOp[];
}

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
    params: TerminalRecordApplyBatch,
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
 * The batch as this runtime takes it, by the `record.apply` revision it
 * advertises. A session upsert naming an imported ID past the new-ID bound
 * needs revision 2 (CAN-8025), which lets the record clear the terminal's
 * stored exit on restore; a drawer layout replacement needs revision 3
 * (CAN-9905). A runtime without them would refuse the whole batch, so those
 * ops are left out: the record keeps the stored session and exit, and keeps
 * no layout (the drawer then shows its default arrangement). Other batches
 * go unchanged, under the lowest revision that carries them.
 */
export function recordApplyParamsFor(
  params: TerminalRecordApplyBatch,
  revision: number,
): WorkerTerminalRecordApplyParams {
  const oversized = (op: WorkerTerminalRecordOp): boolean =>
    op.op === 'session.upsert' && !fitsWorkerTerminalId(op.session.id);
  const layout = (op: WorkerTerminalRecordOp): boolean =>
    op.op === 'presentation.replace' || op.op === 'presentation.collapse';
  const kept = params.ops.filter(
    (op) =>
      (revision >= WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION ||
        !oversized(op)) &&
      (revision >= WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION ||
        !layout(op)),
  );
  const needed = kept.some(layout)
    ? WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION
    : kept.some(oversized)
      ? WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION
      : undefined;
  // The union's members differ only in `revision` and the ops it admits,
  // which `needed` matches.
  return (
    needed === undefined
      ? { ...params, ops: kept }
      : { ...params, revision: needed, ops: kept }
  ) as WorkerTerminalRecordApplyParams;
}

function applyRevision(
  session: Pick<ElectronDaemonClient, 'manifest'>,
): number {
  return (
    session.manifest.schemaRevisions?.get('worker.terminal.record.apply') ?? 0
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
      recordApplyParamsFor(params, applyRevision(session)),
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
