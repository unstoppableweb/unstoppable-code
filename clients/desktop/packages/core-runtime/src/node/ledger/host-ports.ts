import type { LedgerJournal } from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { WorktreeKeyRow } from '../w5/worktree-storage-keys';
import type { LedgerLifecyclePersistence } from './lifecycle';
import type { LedgerLifecycleIntentFile } from './lifecycle-intents';
import type {
  LedgerStorageArguments,
  LedgerStorageMethod,
} from './storage-worker-contract';

export const LOCAL_DESKTOP_AUTHORITY_ID = 'local-desktop';

export type ArchivedContainerKind = 'worktree' | 'work-entry';

export interface ArchivedContainerManifest {
  readonly kind: ArchivedContainerKind;
  readonly id: string;
  readonly projectId: string;
  readonly createdAt: string;
  readonly originalWorktree?: Pick<WorktreeKeyRow, 'uuid' | 'storageKey'>;
  readonly restoredTo?: {
    readonly kind: ArchivedContainerKind;
    readonly id: string;
    readonly createdAt?: string;
  };
}

export interface LedgerHostChatTab {
  readonly kind?: string;
  readonly id: string;
  readonly title?: string;
  readonly customTitle?: string;
  readonly description?: string;
  readonly createdAt?: unknown;
  readonly transcript?: { readonly lastMessageAt?: unknown };
}

export interface LedgerHostWorkEntryRow {
  readonly id: string;
  readonly createdAt: string;
}

export interface LedgerHostWorktreeRow extends Pick<
  WorktreeKeyRow,
  'uuid' | 'storageKey'
> {
  readonly createdAt: string;
}

export interface LedgerHostDiagnostic {
  readonly version: 1;
  readonly timestamp: string;
  readonly kind: 'ledger_lifecycle_failed';
  readonly reason: string;
}

export interface LedgerHostPorts {
  readonly callLedgerStore: <Method extends LedgerStorageMethod>(
    method: Method,
    args: LedgerStorageArguments[Method],
  ) => Promise<unknown>;
  readonly ledgerJournal: (journal: LedgerJournal) => LedgerLifecycleIntentFile;
  readonly statLedgerDatabase: () => Promise<{ isFile(): boolean }>;
  readonly getArchivedContainerDir: (
    parentId: string,
    containerId: string,
  ) => string;
  readonly getArchivedContainerManifestPath: (
    parentId: string,
    containerId: string,
  ) => string;
  readonly getWorkspaceWorkEntriesFilePath: (workspaceId: string) => string;
  readonly isArchivedContainerManifest: (
    value: unknown,
  ) => value is ArchivedContainerManifest;
  readonly readChatTabsFile: (
    projectId: string,
    worktreeId: string,
  ) => Promise<{ readonly tabs: readonly LedgerHostChatTab[] }>;
  readonly readWorkspaceIndex: () => Promise<{
    readonly entries: readonly {
      readonly id: string;
      readonly type: WorkspaceType;
    }[];
    readonly authority: string;
  }>;
  readonly readWorkspaceWorktreesUnlocked: (workspaceId: string) => Promise<{
    readonly worktrees: readonly LedgerHostWorktreeRow[];
    readonly authority: string;
  }>;
  readonly getWorkspaceWorktreeCreatedAt: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly parseWorkEntriesFile: (raw: string) => {
    readonly entries: readonly LedgerHostWorkEntryRow[];
  };
  readonly readWorkEntriesFile: (workspaceId: string) => Promise<{
    readonly entries: readonly LedgerHostWorkEntryRow[];
  }>;
  readonly recordAppDiagnostic: (record: LedgerHostDiagnostic) => void;
  readonly requestLedgerSync: () => void;
  readonly drainLedgerScopeBeforePurge: (ledgerId: string) => Promise<void>;
  readonly lifecyclePersistence?: LedgerLifecyclePersistence;
}

export class LedgerHostPortsUnavailableError extends Error {
  readonly code = 'ledger_host_ports_unavailable';

  constructor() {
    super('No host ports are installed for the Agent Ledger');
    this.name = 'LedgerHostPortsUnavailableError';
  }
}

let installed: LedgerHostPorts | undefined;

export function installLedgerHostPorts(
  ports: LedgerHostPorts,
  { replace = false }: { readonly replace?: boolean } = {},
): () => void {
  if (installed !== undefined && installed !== ports && !replace) {
    throw new Error('Different Agent Ledger host ports are already installed');
  }
  const previous = installed === ports ? undefined : installed;
  installed = ports;
  return (): void => {
    if (installed === ports) installed = previous;
  };
}

function host(): LedgerHostPorts {
  if (installed === undefined) throw new LedgerHostPortsUnavailableError();
  return installed;
}

export const callLedgerStore: LedgerHostPorts['callLedgerStore'] = (
  method,
  args,
) => host().callLedgerStore(method, args);
export const ledgerJournal: LedgerHostPorts['ledgerJournal'] = (journal) =>
  host().ledgerJournal(journal);
export const statLedgerDatabase: LedgerHostPorts['statLedgerDatabase'] = () =>
  host().statLedgerDatabase();
export const getArchivedContainerDir = (
  parentId: string,
  containerId: string,
): string => host().getArchivedContainerDir(parentId, containerId);
export const getArchivedContainerManifestPath = (
  parentId: string,
  containerId: string,
): string => host().getArchivedContainerManifestPath(parentId, containerId);
export const getWorkspaceWorkEntriesFilePath = (workspaceId: string): string =>
  host().getWorkspaceWorkEntriesFilePath(workspaceId);
export const isArchivedContainerManifest = (
  value: unknown,
): value is ArchivedContainerManifest =>
  host().isArchivedContainerManifest(value);
export const readChatTabsFile: LedgerHostPorts['readChatTabsFile'] = (
  projectId,
  worktreeId,
) => host().readChatTabsFile(projectId, worktreeId);
export const getWorkspaceIndexRepository = (): {
  readonly read: LedgerHostPorts['readWorkspaceIndex'];
} => ({ read: () => host().readWorkspaceIndex() });
export const readWorkspaceWorktreesUnlocked: LedgerHostPorts['readWorkspaceWorktreesUnlocked'] =
  (workspaceId) => host().readWorkspaceWorktreesUnlocked(workspaceId);
export const getWorkspaceWorktreeCreatedAt: LedgerHostPorts['getWorkspaceWorktreeCreatedAt'] =
  (workspaceId, worktreeId) =>
    host().getWorkspaceWorktreeCreatedAt(workspaceId, worktreeId);
export const parseWorkEntriesFile: LedgerHostPorts['parseWorkEntriesFile'] = (
  raw,
) => host().parseWorkEntriesFile(raw);
export const readWorkEntriesFile: LedgerHostPorts['readWorkEntriesFile'] = (
  workspaceId,
) => host().readWorkEntriesFile(workspaceId);
export const getObservabilityService = (): {
  readonly recordAppDiagnostic: LedgerHostPorts['recordAppDiagnostic'];
} => ({ recordAppDiagnostic: (record) => host().recordAppDiagnostic(record) });
export const requestLedgerSync = (): void => host().requestLedgerSync();
export const drainLedgerScopeBeforePurge: LedgerHostPorts['drainLedgerScopeBeforePurge'] =
  (ledgerId) => host().drainLedgerScopeBeforePurge(ledgerId);
export const ledgerLifecyclePersistence = ():
  | LedgerLifecyclePersistence
  | undefined => host().lifecyclePersistence;
