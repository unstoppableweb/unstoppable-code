import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

const AGENT_HOST_NAMESPACE_SET: ReadonlySet<string> = new Set(
  AGENT_HOST_NAMESPACES,
);

/**
 * Exact pre-flip agent-host ownership rows mirroring the compiled table before
 * the Z flip: `chat_search_index` stays legacy with both `daemon` and
 * `electron_main` in `currentWriters` (so daemon writes stay refused despite
 * being listed on a legacy row), the early-flipped PID and Codex seed rows
 * stay daemon-owned with their admitted writer, and the remaining nine
 * agent-host namespaces stay absent (`unknown_namespace`).
 */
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
  // CAN-9909 P4a: the Codex seeds flip early too, the daemon their writer.
  ...STORAGE_OWNERSHIP.filter((row) => row.id === 'codex_reconstruction_seeds'),
]);

/**
 * Full ownership table with the agent-host namespaces pinned to their exact
 * pre-flip (`in_process`) rows, independent of the compiled `STORAGE_OWNERSHIP`
 * default once Z flips it.
 */
export const IN_PROCESS_ROWS: readonly StorageOwnershipRow[] = Object.freeze([
  ...STORAGE_OWNERSHIP.filter((row) => !AGENT_HOST_NAMESPACE_SET.has(row.id)),
  ...PRE_FLIP_AGENT_HOST_ROWS,
]);

function makeLedgerDaemonRows(): readonly StorageOwnershipRow[] {
  return STORAGE_OWNERSHIP.map(
    (row): StorageOwnershipRow =>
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
    ...ledger.map(
      (row): StorageOwnershipRow =>
        agentIds.has(row.id)
          ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
          : row,
    ),
    ...synthetic,
  ];
}

export const LEDGER_DAEMON_ROWS = makeLedgerDaemonRows();
export const ALL_DAEMON_ROWS = makeAllDaemonRows();
