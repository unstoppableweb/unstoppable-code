import type { CanopyClient } from '@canopy/core-client';
import {
  createW5CommitLogFileStore,
  type W5CommitLogFileStore,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5CommittedProjection } from '@canopy/core-runtime/node/w5/committed-projection';
import type { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { createW5RecordHostPort } from '@canopy/core-runtime/node/w5/record-port/host-port';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port/contract';
import type {
  CoreWorkspaceRecordsCommitParams,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { admitStorageWrite } from '@canopy/execution-engine/node/lib/storage-admission';
import { logMainProcessWarn } from './main-process-logging';
import { getWorkspacesRootDir } from './paths';
import { __setDesktopW5FileStoreForTests } from './w5-commit-log-file-store';
import {
  recordW5PortConflict,
  setW5PreEffectAttempts,
  W5_DAEMON_PRE_EFFECT_ATTEMPTS,
} from './w5-pre-effect-retry';
import { recordW5RecordUnserved } from './w5-record-unserved';
import { admitW5Storage } from './w5-storage';
import {
  countingW5RecordPortTransport,
  W5_AGGREGATE_KEYS,
} from './w5-work-counters';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';

export type W5RecordPortClient = CanopyClient<
  typeof CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  typeof CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  Record<never, never>
>;

export type W5RecordRecoveryTarget =
  CoreWorkspaceRecordsCommitParams['files'][number]['target'];

export type W5RecordPortCall<T> = (
  | {
      readonly kind: 'query';
      readonly operation: keyof typeof CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS;
      readonly signal?: AbortSignal;
      run(client: W5RecordPortClient): Promise<T>;
    }
  | {
      readonly kind: 'instruction';
      readonly operation: keyof typeof CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS;
      run(client: W5RecordPortClient): Promise<T>;
    }
) & { readonly recoveryTargets?: readonly W5RecordRecoveryTarget[] };

export type W5RecordPortRunner = <T>(call: W5RecordPortCall<T>) => Promise<T>;

export function w5RecordPortTransport(
  client: W5RecordPortClient | (() => Promise<W5RecordPortClient>),
): W5RecordPortTransport {
  return w5RecordPortTransportOver((call) =>
    typeof client === 'function'
      ? client().then((resolved) => call.run(resolved))
      : call.run(client),
  );
}

export function w5RecordPortTransportOver(
  run: W5RecordPortRunner,
): W5RecordPortTransport {
  return {
    capture: (request, signal) =>
      run({
        kind: 'query',
        operation: 'core.workspaceRecords.capture',
        ...(signal && { signal }),
        run: (c) =>
          c.query(
            'core.workspaceRecords.capture',
            {
              files: request.files.map((file) => ({ ...file })),
              discoverWorkspaces: request.discoverWorkspaces,
            },
            { signal },
          ),
      }),
    recovery: () =>
      run({
        kind: 'query',
        operation: 'core.workspaceRecords.recovery.get',
        run: (c) => c.query('core.workspaceRecords.recovery.get', {}),
      }),
    commit: (request) =>
      run({
        kind: 'instruction',
        operation: 'core.workspaceRecords.commit',
        recoveryTargets: request.files.map(({ target }) => ({ ...target })),
        run: (c) => c.instruction('core.workspaceRecords.commit', request),
      }),
    lookupReceipt: (receipt) =>
      run({
        kind: 'query',
        operation: 'core.workspaceRecords.receipt.lookup',
        run: (c) =>
          c.query('core.workspaceRecords.receipt.lookup', { receipt }),
      }),
    listReservations: () =>
      run({
        kind: 'query',
        operation: 'core.workspaceRecords.reservation.list',
        run: (c) => c.query('core.workspaceRecords.reservation.list', {}),
      }),
    reserve: (params) =>
      run({
        kind: 'instruction',
        operation: 'core.workspaceRecords.reservation.reserve',
        run: async (c) => {
          await c.instruction(
            'core.workspaceRecords.reservation.reserve',
            params,
          );
        },
      }),
    updateReservationDiagnostics: (params) =>
      run({
        kind: 'instruction',
        operation: 'core.workspaceRecords.reservation.updateDiagnostics',
        run: async (c) => {
          await c.instruction(
            'core.workspaceRecords.reservation.updateDiagnostics',
            params,
          );
        },
      }),
    releaseReservation: (reservationId) =>
      run({
        kind: 'instruction',
        operation: 'core.workspaceRecords.reservation.release',
        run: async (c) => {
          await c.instruction('core.workspaceRecords.reservation.release', {
            reservationId,
          });
        },
      }),
    markReservationRecoveryRequired: (params) =>
      run({
        kind: 'instruction',
        operation: 'core.workspaceRecords.reservation.markRecoveryRequired',
        run: async (c) => {
          await c.instruction(
            'core.workspaceRecords.reservation.markRecoveryRequired',
            params,
          );
        },
      }),
  };
}

export function createW5DaemonRecordStore(options: {
  readonly transport: W5RecordPortTransport;
  readonly root?: string;
  readonly projection?: Pick<W5CommittedProjection, 'noteOwnDecision'> & {
    noteCaptureRefused?(error: W5CommitRefusedError): void;
  };
}): W5CommitLogFileStore {
  const root = options.root ?? getWorkspacesRootDir();
  const { projection } = options;
  const port = createW5RecordHostPort({
    root,
    transport: countingW5RecordPortTransport(options.transport),
    onConflict: ({ operation, kind }) => recordW5PortConflict(operation, kind),
    onUnserved: ({ operation, reason }) =>
      recordW5RecordUnserved(operation, reason),
    onRecordDecoded: (bytes) =>
      recordW5Work(W5_AGGREGATE_KEYS.recordDecodedBytes, bytes),
    onCaptureRefused: (error) => projection?.noteCaptureRefused?.(error),
  });
  return createW5CommitLogFileStore({
    getHost: () => port,
    warn: (message, context) => logMainProcessWarn(message, context),
    readFile: (path) => {
      recordW5Work('read.backend.capture');
      return port.readFile(path);
    },
    readFileForCommit: (path) => {
      recordW5Work('read.backend.capture');
      return port.readFile(path, true);
    },
    admit: (targets, operation) => admitW5Storage(targets, operation),
    admitWrite: (target, write) => admitStorageWrite(target, write),
    assertWrite: () => undefined,
    ...(projection && {
      onApplied: (decision) => projection.noteOwnDecision(root, decision),
    }),
  });
}

export function installW5DaemonRecordStoreForTests(
  store: W5CommitLogFileStore,
): () => void {
  __setDesktopW5FileStoreForTests(store);
  const unretry = setW5PreEffectAttempts(W5_DAEMON_PRE_EFFECT_ATTEMPTS);
  return (): void => {
    unretry();
  };
}
