import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

const AGENT_HOST_NAMESPACE_SET: ReadonlySet<string> = new Set(
  AGENT_HOST_NAMESPACES,
);

const PRE_FLIP_AGENT_HOST_ROWS: readonly StorageOwnershipRow[] = Object.freeze([
  Object.freeze({
    id: 'chat_search_index',
    transitionOwner: 'legacy',
    currentWriters: Object.freeze(['daemon', 'electron_main'] as const),
    schemaVersion: 12,
    backupPolicy: 'none',
  }),
  Object.freeze({
    id: 'claude_process_pids',
    transitionOwner: 'daemon',
    currentWriters: Object.freeze(['daemon'] as const),
    schemaVersion: 2,
    backupPolicy: 'none',
    admittedWriters: Object.freeze([
      'packages/core-runtime/src/node/agent/process-pid-files.ts',
    ] as const),
  }),
  Object.freeze({
    id: 'codex_app_server_pids',
    transitionOwner: 'daemon',
    currentWriters: Object.freeze(['daemon'] as const),
    schemaVersion: 2,
    backupPolicy: 'none',
    admittedWriters: Object.freeze([
      'packages/core-runtime/src/node/agent/process-pid-files.ts',
    ] as const),
  }),
  ...STORAGE_OWNERSHIP.filter((row) => row.id === 'codex_reconstruction_seeds'),
]);

export const IN_PROCESS_ROWS: readonly StorageOwnershipRow[] = Object.freeze([
  ...STORAGE_OWNERSHIP.filter((row) => !AGENT_HOST_NAMESPACE_SET.has(row.id)),
  ...PRE_FLIP_AGENT_HOST_ROWS,
]);

function makeLedgerDaemonRows(): readonly StorageOwnershipRow[] {
  return STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
    row.id === 'operation_ledger'
      ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
      : row,
  );
}

function makeAllDaemonRows(): readonly StorageOwnershipRow[] {
  const ledger = makeLedgerDaemonRows();
  const agentIds = new Set<string>(AGENT_HOST_NAMESPACES);
  const existing = new Set<string>(ledger.map((row) => row.id));
  const synthetic: StorageOwnershipRow[] = AGENT_HOST_NAMESPACES.filter(
    (id) => !existing.has(id),
  ).map((id) => ({
    id,
    transitionOwner: 'daemon',
    currentWriters: ['daemon'],
    schemaVersion: 1,
    backupPolicy: 'required_before_flip',
  }));
  return [
    ...ledger.map((row): StorageOwnershipRow =>
      agentIds.has(row.id)
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
    ),
    ...synthetic,
  ];
}

export const LEDGER_DAEMON_ROWS = makeLedgerDaemonRows();
export const ALL_DAEMON_ROWS = makeAllDaemonRows();
