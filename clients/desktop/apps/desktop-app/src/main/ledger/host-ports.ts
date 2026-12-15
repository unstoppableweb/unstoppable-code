import { isArchivedContainerManifest } from '@canopy/desktop-shared/lib/archived-container-contracts';
import {
  installLedgerHostPorts,
  type LOCAL_DESKTOP_AUTHORITY_ID,
} from '@canopy/core-runtime/node/ledger/host-ports';
import { LOCAL_DESKTOP_AUTHORITY_ID as DESKTOP_RUNTIME_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import {
  parseWorkEntriesFile,
  readWorkEntriesFile,
} from '../lib/cowork-work-entries-file';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getWorkspaceWorkEntriesFilePath,
} from '../lib/paths';
import { getWorkspaceIndexRepository } from '../lib/sidebar-items';
import {
  getWorkspaceWorktreeCreatedAt,
  readWorkspaceWorktreesUnlocked,
} from '../lib/workspace-persistence';
import { getObservabilityService } from '../observability';
import { LedgerStorageHostError } from '@canopy/core-runtime/node/ledger/storage-host';
import { statLedgerDatabaseOnDaemon } from './daemon-ledger-route';
import { requestLedgerSync } from './sync-host';

/*
 * Electron main's ports for the Agent Ledger modules main still runs
 * (CAN-9905): the strict readers its responder answers the daemon's
 * read-backs with, diagnostics and the sync request. The engine, the store
 * and its intent journals are core-daemon's (LG-2a, LG-3b2): main has no
 * store to call and opens nothing under <data>/ledger.
 *
 * Every port defers to its main function at call time, so import order and
 * import cycles through sync-host never bind one early. Each main/ledger
 * module that re-exports the engine imports this one first.
 */

// The engine compares callers against its own copy of the desktop authority.
DESKTOP_RUNTIME_AUTHORITY_ID satisfies typeof LOCAL_DESKTOP_AUTHORITY_ID;

/** The store and its journals are the daemon's alone (LG-3b2): no call. */
function onDaemonOnly(): never {
  throw new LedgerStorageHostError(
    'STORAGE_UNAVAILABLE',
    'The Agent Ledger store is on core-daemon',
  );
}

installLedgerHostPorts({
  callLedgerStore: onDaemonOnly,
  ledgerJournal: onDaemonOnly,
  statLedgerDatabase: () => statLedgerDatabaseOnDaemon(),
  getArchivedContainerDir: (parentId, containerId) =>
    getArchivedContainerDir(parentId, containerId),
  getArchivedContainerManifestPath: (parentId, containerId) =>
    getArchivedContainerManifestPath(parentId, containerId),
  getWorkspaceWorkEntriesFilePath: (workspaceId) =>
    getWorkspaceWorkEntriesFilePath(workspaceId),
  isArchivedContainerManifest: (value) => isArchivedContainerManifest(value),
  readChatTabsFile: (projectId, worktreeId) =>
    readChatTabsFile(projectId, worktreeId),
  readWorkspaceIndex: () => getWorkspaceIndexRepository().read(),
  readWorkspaceWorktreesUnlocked: (workspaceId) =>
    readWorkspaceWorktreesUnlocked(workspaceId),
  getWorkspaceWorktreeCreatedAt: (workspaceId, worktreeId) =>
    getWorkspaceWorktreeCreatedAt(workspaceId, worktreeId),
  parseWorkEntriesFile: (raw) => parseWorkEntriesFile(raw),
  readWorkEntriesFile: (workspaceId) => readWorkEntriesFile(workspaceId),
  recordAppDiagnostic: (record) =>
    getObservabilityService().recordAppDiagnostic(record),
  requestLedgerSync: () => requestLedgerSync(),
  // LG-3b2: purges run on the daemon, which drains its own outbox first.
  drainLedgerScopeBeforePurge: onDaemonOnly,
});
