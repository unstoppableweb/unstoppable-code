import type { LedgerJournal } from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { WorktreeKeyRow } from '../w5/worktree-storage-keys';
import type { LedgerLifecyclePersistence } from './lifecycle';
import type { LedgerLifecycleIntentFile } from './lifecycle-intents';
import type {
  LedgerStorageArguments,
  LedgerStorageMethod,
} from './storage-worker-contract';

/*
 * What the Agent Ledger engine reads from the host that runs it (CAN-9905):
 * the store and its intent journals (on core-daemon since LG-2a: the host
 * reaches them through the daemon and never opens them itself), the
 * workspace, worktree, Work Entry and chat files the engine checks
 * containers against, archived-container manifests, app diagnostics and the
 * sync scheduler.
 *
 * Electron main installs these once, before any Ledger module runs. Each
 * export below has the name and signature the engine calls, so the engine's
 * own code reads exactly as it did in main. A call before installation
 * throws `LedgerHostPortsUnavailableError`.
 */

/** The authority of the desktop host's Ledger calls. */
export const LOCAL_DESKTOP_AUTHORITY_ID = 'local-desktop';

export type ArchivedContainerKind = 'worktree' | 'work-entry';

/** The fields of an archived-container manifest the Ledger reads. */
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

/** The fields of a chat tab the Ledger lists as a live chat. */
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
  /**
   * One storage contract call on the store's holder. Resolves the method's
   * raw result; rejects with `LedgerStorageHostError` (its reason and
   * details) when the store refuses it or cannot be reached.
   */
  readonly callLedgerStore: <Method extends LedgerStorageMethod>(
    method: Method,
    args: LedgerStorageArguments[Method],
  ) => Promise<unknown>;
  /** The intent journal's file on the store's holder. */
  readonly ledgerJournal: (journal: LedgerJournal) => LedgerLifecycleIntentFile;
  /**
   * The database probe: `isFile()` false once the holder knows there is no
   * database; rejects when it cannot tell.
   */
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
  /**
   * The lifecycle's strict container readers when that persistence is
   * written elsewhere: core-daemon reads it back from Electron main (LG-3b).
   * The readers over the ports above otherwise.
   */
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

/**
 * Installs the host's ports once. The same ports again is a no-op; different
 * ports while some are installed throw, so one host's Ledger never reads
 * another host's data root. Returns the uninstall handle (for tests).
 *
 * `replace`: core-daemon's composition owns the Ledger of its process. One
 * daemon runs per process in production; a test process starts many, and
 * the newest takes over. Its uninstall puts the previous ports back.
 */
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
