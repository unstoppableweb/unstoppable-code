import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_OBSERVABILITY_GRANTS,
  OBSERVABILITY_DIAGNOSTICS_APPEND_MAX_RECORDS,
  type CanopyCallerDescriptor,
  type ObservabilityDiagnosticStream,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { markUnreachable } from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's diagnostics log on the daemon (CAN-9905). core-daemon is
 * the one writer of `agent-observability/diagnostics/{app-events,session-events}`:
 * main's producers still sanitize each record and call the unchanged
 * `recordAppDiagnostic` / `recordSessionDiagnostic`, and the service sends
 * the records here on its flush cadence. Main never writes, prunes or purges
 * those files itself.
 *
 * While the daemon cannot take a batch (not started yet, latched, the
 * Windows start failure of CAN-7669) the records wait in a bounded in-memory
 * outbox, oldest dropped first and counted in one `diagnostics_dropped`
 * record; whatever is still waiting when main exits is lost (Ruling 20:38
 * Q1, named residual). A batch sent and then unconfirmed is never sent again.
 */
export const DAEMON_OBSERVABILITY_DIAGNOSTICS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_APPEND = 'core.observability.diagnostics.append' as const;
const OP_PURGE = 'core.observability.diagnostics.worktree.purge' as const;
/** Records waiting while the daemon is unavailable, at most. */
export const DIAGNOSTICS_OUTBOX_MAX_RECORDS = 2_000;
/** One append carries about this many bytes of records, at most. */
const APPEND_MAX_BYTES = 4 * 1024 * 1024;
const APPEND_DEADLINE_MS = 15_000;
const PURGE_DEADLINE_MS = 60_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonObservabilityDiagnostics(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_OBSERVABILITY_DIAGNOSTICS_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take the call; nothing was sent. */
export class DiagnosticsDaemonUnavailableError extends Error {
  constructor(reason: string) {
    super(
      `The diagnostics log's background service is unavailable (${reason}).`,
    );
    this.name = 'DiagnosticsDaemonUnavailableError';
  }
}

const owner = new AbortController();

async function connect(operation: string): Promise<ElectronDaemonClient> {
  if (!selectDaemonObservabilityDiagnostics())
    throw new DiagnosticsDaemonUnavailableError('not selected');
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch {
    throw new DiagnosticsDaemonUnavailableError('host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:observability-diagnostics',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_OBSERVABILITY_GRANTS.diagnosticsWrite],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch {
    throw new DiagnosticsDaemonUnavailableError('unreachable');
  }
  if (!session.manifest.has('operations', operation))
    throw new DiagnosticsDaemonUnavailableError('operation not advertised');
  return session;
}

async function callDaemon<T>(
  operation: string,
  deadlineMs: number,
  call: (session: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const session = await connect(operation);
  const signal = AbortSignal.timeout(deadlineMs);
  try {
    return await call(session, signal);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export interface DiagnosticsOutboxRecord {
  readonly stream: ObservabilityDiagnosticStream;
  readonly record: Record<string, unknown>;
}

export type SendDiagnostics = (
  records: readonly DiagnosticsOutboxRecord[],
) => Promise<void>;

/** Sends one batch: `DiagnosticsDaemonUnavailableError` means nothing was sent. */
export const appendDiagnosticsOnDaemon: SendDiagnostics = async (records) => {
  await callDaemon(OP_APPEND, APPEND_DEADLINE_MS, (session, signal) =>
    session.instruction(
      OP_APPEND,
      {
        records: records.map(({ stream, record }) => ({ stream, record })),
      },
      { signal },
    ),
  );
};

/**
 * Removes a worktree's persisted session diagnostics on the daemon. A daemon
 * that cannot take it leaves them to the retention prune, with a warning.
 */
export async function purgeWorktreeSessionDiagnosticsOnDaemon(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await callDaemon(OP_PURGE, PURGE_DEADLINE_MS, (session, signal) =>
      session.instruction(OP_PURGE, { projectId, worktreeId }, { signal }),
    );
  } catch (error) {
    logMainProcessWarn('Worktree session diagnostics purge not confirmed', {
      reason:
        error instanceof DiagnosticsDaemonUnavailableError
          ? error.message
          : String(error),
    });
  }
}

function recordBytes(record: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(record) ?? '', 'utf8');
}

/**
 * Main's diagnostics records on their way to the daemon, in the order
 * recorded. Bounded: past {@link DIAGNOSTICS_OUTBOX_MAX_RECORDS} the oldest
 * go first, and the next batch the daemon takes starts with one
 * `diagnostics_dropped` app record that counts them.
 */
export class DaemonDiagnosticsOutbox {
  private pending: DiagnosticsOutboxRecord[] = [];
  private dropped = 0;
  // Set when the daemon could not take a batch; the next record clears it,
  // so a retry rides on the next flush instead of a busy loop.
  private held = false;

  constructor(
    private readonly send: SendDiagnostics = appendDiagnosticsOnDaemon,
    private readonly maxRecords = DIAGNOSTICS_OUTBOX_MAX_RECORDS,
  ) {}

  enqueue(
    stream: ObservabilityDiagnosticStream,
    record: Record<string, unknown>,
  ): void {
    this.pending.push({ stream, record });
    this.held = false;
    const over = this.pending.length - this.maxRecords;
    if (over > 0) {
      this.pending.splice(0, over);
      this.dropped += over;
    }
  }

  /** Records a flush would send now; none while the daemon is held. */
  hasPending(): boolean {
    return this.pending.length > 0 && !this.held;
  }

  /** How many waiting records match. */
  count(matches: (entry: DiagnosticsOutboxRecord) => boolean): number {
    return this.pending.filter(matches).length;
  }

  /** Drops the waiting records that match, so they are never written. */
  remove(matches: (entry: DiagnosticsOutboxRecord) => boolean): void {
    this.pending = this.pending.filter((entry) => !matches(entry));
  }

  private nextBatch(): DiagnosticsOutboxRecord[] {
    const batch: DiagnosticsOutboxRecord[] = [];
    if (this.dropped > 0)
      batch.push({
        stream: 'app',
        record: {
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'diagnostics_dropped',
          droppedRecords: this.dropped,
        },
      });
    let bytes = 0;
    for (const entry of this.pending) {
      if (batch.length >= OBSERVABILITY_DIAGNOSTICS_APPEND_MAX_RECORDS) break;
      const size = recordBytes(entry.record);
      if (batch.length > 0 && bytes + size > APPEND_MAX_BYTES) break;
      batch.push(entry);
      bytes += size;
    }
    return batch;
  }

  /** Sends what waits, in order. Resolves false: nothing here fails a flush. */
  async flush(): Promise<boolean> {
    while (this.pending.length > 0 && !this.held) {
      const batch = this.nextBatch();
      const droppedSent = this.dropped;
      try {
        await this.send(batch);
      } catch (error) {
        if (error instanceof DiagnosticsDaemonUnavailableError) {
          this.held = true;
          return false;
        }
        // Sent but refused or unconfirmed: the daemon may have written it,
        // so the batch is never sent again.
        logMainProcessWarn('Diagnostics batch not confirmed by the daemon', {
          records: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const sent = new Set(batch);
      this.pending = this.pending.filter((entry) => !sent.has(entry));
      this.dropped -= droppedSent;
    }
    return false;
  }
}
