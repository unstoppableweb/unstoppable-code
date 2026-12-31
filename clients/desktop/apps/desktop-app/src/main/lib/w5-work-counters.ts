import { basename } from 'node:path';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';
import { CanopyErrorPayloadSchema } from '@canopy/protocol/canopy-core';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';

export const W5_AGGREGATE_KEYS = {
  queryReadView: 'logical.query.readView',
  queryPreparation: 'logical.query.preparation',
  recordReads: 'read.backend.capture',
  portCaptures: 'port.capture',
  hostCaptures: 'host.capture',
  portCapturedBytes: 'captured.port.bytes',
  hostCapturedBytes: 'captured.host.bytes',
  viewDecodedBytes: 'decoded.view.bytes',
  recordDecodedBytes: 'decoded.record.bytes',
  indexDecodedBytes: 'decoded.index.bytes',
} as const;

export function w5PresentImageBytes(capture: {
  readonly files: readonly {
    readonly state: string;
    readonly base64?: string;
  }[];
}): number {
  let bytes = 0;
  try {
    for (const file of capture.files)
      if (file.state === 'present' && typeof file.base64 === 'string')
        bytes += Buffer.byteLength(file.base64, 'base64');
  } catch {
    return 0;
  }
  return bytes;
}

export type W5RecordFileClass = 'index' | 'manifest' | 'worktrees' | 'other';

export function w5RecordFileClass(filePath: string): W5RecordFileClass {
  switch (basename(filePath)) {
    case 'index.json':
    case 'index.json.bak':
      return 'index';
    case 'workspace.json':
      return 'manifest';
    case 'worktrees.json':
      return 'worktrees';
    default:
      return 'other';
  }
}

function recordElapsed(key: string, startedAt: number): void {
  recordW5Work(`${key}.us`, Math.round((performance.now() - startedAt) * 1000));
}

async function timed<T>(key: string, call: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await call();
  } finally {
    recordElapsed(key, startedAt);
  }
}

const countedHosts = new WeakMap<W5CommitLogHostPort, W5CommitLogHostPort>();

export function countingW5HostPort(
  host: W5CommitLogHostPort,
): W5CommitLogHostPort {
  const existing = countedHosts.get(host);
  if (existing) return existing;
  const view: W5CommitLogHostPort = {
    get root(): string {
      return host.root;
    },
    commitQueueKey: host.commitQueueKey ?? host,
    recoveryReport: () => host.recoveryReport(),
    async commit(request) {
      recordW5Work(`host.commit.${request.operation}`);
      try {
        const outcome = await timed('host.commit', () => host.commit(request));
        recordW5Work(`host.commit.${outcome.status}`);
        return outcome;
      } catch (error) {
        recordW5Work('host.commit.failed');
        throw error;
      }
    },
    lookupReceipt: (receipt) => host.lookupReceipt(receipt),
    reserve: (input) => host.reserve(input),
    updateReservationDiagnostics: (reservationId, diagnostics) =>
      host.updateReservationDiagnostics(reservationId, diagnostics),
    releaseReservation: (reservationId) =>
      host.releaseReservation(reservationId),
    markReservationRecoveryRequired: (reservationId, diagnostics) =>
      host.markReservationRecoveryRequired(reservationId, diagnostics),
    revision(resource, forCommit) {
      recordW5Work('host.revision');
      return forCommit
        ? host.revision(resource, true)
        : host.revision(resource);
    },
    ...(host.captureForPreparation
      ? {
          captureForPreparation: (
            request: Parameters<
              NonNullable<W5CommitLogHostPort['captureForPreparation']>
            >[0],
          ) =>
            host.captureForPreparation
              ? host.captureForPreparation(request)
              : Promise.reject(new Error('Preparation capability was removed')),
        }
      : {}),
    async capture(request, signal) {
      recordW5Work('host.capture');
      const result = await timed('host.capture', () =>
        host.capture(request, signal),
      );
      recordW5Work('host.capture.files', result.files.length);
      recordW5Work(
        W5_AGGREGATE_KEYS.hostCapturedBytes,
        w5PresentImageBytes(result),
      );
      recordW5Work(
        'host.capture.chainDecisions',
        result.log.chains.reduce((sum, chain) => sum + chain.decisions, 0),
      );
      recordW5Work('host.capture.retainedCommits', result.log.retainedCommits);
      return result;
    },
  };
  countedHosts.set(host, view);
  return view;
}

export function w5PortFailureKeys(method: string, error: unknown): string[] {
  const payload =
    typeof error === 'object' && error !== null && 'payload' in error
      ? CanopyErrorPayloadSchema.safeParse(error.payload)
      : undefined;
  if (!payload?.success) return [`port.${method}.failed.untyped`];
  const { kind, code, details } = payload.data;
  const keys = [`port.${method}.failed.${kind}`];
  if (code) {
    const reason =
      typeof details === 'object' &&
      details !== null &&
      'reason' in details &&
      typeof details.reason === 'string'
        ? `.${details.reason}`
        : '';
    keys.push(
      `port.${method}.refused.${code.replace(/^core\.workspaceRecords\./, '')}${reason}`,
    );
  }
  return keys;
}

export function countingW5RecordPortTransport(
  transport: W5RecordPortTransport,
): W5RecordPortTransport {
  const call = async <T>(method: string, run: () => Promise<T>): Promise<T> => {
    recordW5Work(`port.${method}`);
    const startedAt = performance.now();
    try {
      return await run();
    } catch (error) {
      for (const key of w5PortFailureKeys(method, error)) recordW5Work(key);
      throw error;
    } finally {
      recordElapsed(`port.${method}`, startedAt);
    }
  };
  return {
    capture: (request, signal) =>
      call('capture', async () => {
        const result = await transport.capture(request, signal);
        recordW5Work(
          W5_AGGREGATE_KEYS.portCapturedBytes,
          w5PresentImageBytes(result),
        );
        return result;
      }),
    recovery: () => call('recovery', () => transport.recovery()),
    commit: (request) => call('commit', () => transport.commit(request)),
    lookupReceipt: (receipt) =>
      call('lookupReceipt', () => transport.lookupReceipt(receipt)),
    listReservations: () =>
      call('listReservations', () => transport.listReservations()),
    reserve: (params) => call('reserve', () => transport.reserve(params)),
    updateReservationDiagnostics: (params) =>
      call('updateReservationDiagnostics', () =>
        transport.updateReservationDiagnostics(params),
      ),
    releaseReservation: (reservationId) =>
      call('releaseReservation', () =>
        transport.releaseReservation(reservationId),
      ),
    markReservationRecoveryRequired: (params) =>
      call('markReservationRecoveryRequired', () =>
        transport.markReservationRecoveryRequired(params),
      ),
  };
}
