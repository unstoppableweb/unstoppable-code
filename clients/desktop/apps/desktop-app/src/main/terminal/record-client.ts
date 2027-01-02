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

export interface TerminalRecordApplyBatch {
  client: WorkerTerminalRecordApplyParams['client'];
  producer: WorkerTerminalRecordApplyParams['producer'];
  seq: number;
  generation?: number;
  sealed?: WorkerTerminalRecordApplyParams['sealed'];
  ops: WorkerTerminalRecordOp[];
}

export interface TerminalRecordClientPort {
  available(): Promise<boolean>;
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

export function noteTerminalRecordSession(
  session: Pick<ElectronDaemonClient, 'manifest' | 'signal'>,
): void {
  negotiatedSession = {
    signal: session.signal,
    keepsRecords: keepsTerminalRecords(session),
  };
}

async function recordSession(): Promise<ElectronDaemonClient> {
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
