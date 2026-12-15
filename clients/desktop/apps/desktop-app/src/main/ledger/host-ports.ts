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
import {
  callLedgerStoreOnDaemon,
  ledgerJournalOnDaemon,
  statLedgerDatabaseOnDaemon,
} from './daemon-ledger-route';
import { drainLedgerScopeBeforePurge, requestLedgerSync } from './sync-host';

/*
 * Electron main's ports for the Agent Ledger engine in
 * @canopy/core-runtime/node/ledger (CAN-9905): the same readers, diagnostics
 * and sync scheduler the engine called when it lived here. The store and its
 * intent journals are core-daemon's (LG-2a): the engine reaches them only
 * over main's daemon route, and main opens nothing under <data>/ledger.
 *
 * Every port defers to its main function at call time, so import order and
 * import cycles through sync-host never bind one early. Each main/ledger
 * module that re-exports the engine imports this one first.
 */

// The engine compares callers against its own copy of the desktop authority.
DESKTOP_RUNTIME_AUTHORITY_ID satisfies typeof LOCAL_DESKTOP_AUTHORITY_ID;

installLedgerHostPorts({
  callLedgerStore: (method, args) => callLedgerStoreOnDaemon(method, args),
  ledgerJournal: (journal) => ledgerJournalOnDaemon(journal),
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
  drainLedgerScopeBeforePurge: (ledgerId) =>
    drainLedgerScopeBeforePurge(ledgerId),
});
