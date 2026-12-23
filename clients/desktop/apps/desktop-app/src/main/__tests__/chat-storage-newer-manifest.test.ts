// First import: its worker_threads mock must be registered before any module
// loads node:worker_threads.
import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  COWORK_HOME_WORKTREE_ID,
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ChatTabPluginSelections,
  type PersistedChatTab,
  type StandaloneArchiveSnapshotFile,
  type StandaloneProjectPreset,
  type UpdateChatProjectRequest,
  type WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import { undoSplitChatsAndPlansMigration } from '../lib/split-temporary-workspace-items';
import { removePlanExploreChat } from '../lib/plan-explore-cleanup';
import * as liveCleanup from '../lib/worktree-live-cleanup';
import { ChatSearchService } from '../chat-search/service';
import { registerChatSearchDaemonWriterSuite } from './chat-search-daemon-writer-suite';
import {
  resolveChatTabsFilePath,
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
} from '../lib/resolve-worktree';
import { resetResolvedCanopyDataDirForTests } from '@canopy/execution-engine/canopy-paths';
import { registerIpcHandler } from '../ipc/register';
import * as corePlatform from '@canopy/core-platform';
import * as agentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import * as daemonMcpRoute from '../lib/daemon-mcp-server-route';
import * as daemonAccess from '../canopy-runtime/electron-daemon-access';
import type { DaemonRoutedLifecycle } from '../canopy-runtime/daemon-chat-lifecycle-route';
import * as daemonSearchRoute from '../canopy-runtime/daemon-search-route';
import { registerStandaloneChatHandlers } from '../ipc/standalone-chat';
import {
  flushMarketplaceSelectionPruneForTests,
  removeMarketplace,
} from '../plugins/plugin-service';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { projectDefaultsChangedSince } from '../plugins/picker-defaults-base';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import { ChatStorageNewerFormatError } from '../lib/chat-delta-journal/format';
import {
  ChatDeltaJournalWriter,
  demoteFromDeltaJournal,
  promoteToDeltaJournal,
  removeStrayDeltaJournal,
} from '../lib/chat-delta-journal/writer';
import { readChatStorageDiscoveryIndex } from '../lib/chat-storage-discovery';
import { scanInterruptedWork } from '../lib/interrupted-work-scan-worker';
import { normalizeWorkspaceChatsForInheritedPluginDefaults } from '../lib/inherited-plugin-defaults-normalization';
import {
  fillMcpScopeAccounts,
  rewriteMcpServerRefs,
  MCP_SERVER_REF_REWRITE_INCOMPLETE,
} from '../mcp/server-ref-rewrite';
import {
  effectiveChatPluginSelections,
  projectDefaultsForChat,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  CANOPY_QUERY_DEFINITIONS,
  CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import {
  STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
  readStandaloneHistorySummary,
  standaloneHistorySummaryFilePath,
} from '@canopy/core-runtime/node/chat/history-archive';
import {
  excludeMcpScopeClaimProjects,
  mcpScopeAccountsRead,
  readMcpScopeProjects,
  releaseMcpScopeClaimHold,
} from '../mcp/scope-account-fill-runner';
import * as accountMcpConnections from '../canopy-cloud/mcp-connections';
import * as canopyCloud from '../canopy-cloud/client';
import * as windowSend from '../lib/window-send';
import { projectPluginDefaultsWritten } from '../plugins/project-plugin-defaults-cache';
import {
  resolveBackgroundChatPluginSelections,
  readAutomationProjectDefaults,
  resolveEffectiveChatPluginContext,
  type ChatPluginOverlayTarget,
} from '../plugins/global-plugin-overlay';
import { getProjectPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import {
  webCoreRelayAllows,
  webCoreRelayRefuseCall,
  WEB_CORE_RELAY_DEFINITIONS,
} from '../canopy-runtime/renderer-relay/web-core-relay-definitions';
import { CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import { registerChatPersistenceHandlers } from '../ipc/chat-persistence';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { buildHandoffConversationText } from '@canopy/agent-transcript/lib/handoff-summary';
import { userMessageCopyText } from '../../renderer/src/components/chat/user-message-presentation';
import { CanopyClientError } from '@canopy/core-client';
import { CoreChatArchiveGetResultSchema } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
} from '@canopy/protocol/chat-targets';
import * as organizationCapabilities from '../organization-capabilities/service';
import { updateWorkspacePlugins } from '../lib/workspace-plugin-defaults';
import {
  resetPreferencesLoadErrorForTests,
  updatePreferencesFile,
} from '../lib/preferences-store';
import {
  hasEverSentChatMessage,
  resetChatHistoryScanForTests,
} from '../lib/chat-history-scan';
import {
  getStandaloneHistoryStorage,
  readArchiveListing,
} from '../lib/standalone-history';
import { iterateAsync } from '../lib/cooperative-json';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  listWorkEntryIds,
  readWorkEntryChatCatalog,
  summarySourcePath,
} from '../lib/cowork-work-entries';
import {
  getArchivedContainerManifestPath,
  getWorkspaceChatHistoryConversationFilePath,
  getWorkspaceChatHistoryRootDir,
  getWorkspaceChatHistorySummaryFilePath,
  getWorkspaceDir,
  getWorkspaceWorkEntriesFilePath,
  getWorkspacesRootDir,
} from '../lib/paths';
import * as archivedContainers from '../lib/archived-containers';
import { captureWorkEntryArchivedContainer } from '../lib/archived-container-capture';
import { restoreArchivedContainer } from '../lib/archived-container-restore';
import { forkOpenWorktreeTabs } from '../lib/worktree-open-tabs-fork';
import {
  readMcpServersBefore,
  saveReturningChats,
} from '../lib/inherited-plugin-defaults-normalization';
import { updateCoworkWorkspace } from '../lib/cowork-workspace-crud';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
} from '../lib/daemon-worktree-settings-route';
import { projectedWorkspaceGuardedCommands } from '../canopy-runtime/workspace-guarded-dispatch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { outsideW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import { listHistoryChatIds } from '../lib/standalone-history-index';
import {
  getWorkspaceManifestRepository,
  readWorkspaceConfig,
  updateWorkspaceConfig,
  updateWorkspaceOwnership,
  type WorkspaceOwnership,
} from '../lib/workspace-persistence';
import {
  ChatStateService,
  resetChatStateServiceForTests,
} from '../services/chat-state-service';
import {
  ChatStateRepositoryLoadError,
  type ChatScopeKey,
  type ScopePaths,
} from '../services/chat-state-contracts';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import type * as StandaloneHistoryIndexModule from '../lib/standalone-history-index';
import { format4Scope } from './helpers/chat-format4-scope';
import { message, scopeSource } from './helpers/chat-delta-journal-harness';
import { drainOpenRepositories } from './helpers/chat-delta-journal-scope';
import type * as CatalogCacheRouteModule from '../lib/daemon-catalog-cache-route';
import type * as CatalogCacheDaemonHarness from './helpers/catalog-cache-daemon';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';

// This file characterizes Electron main as the chat host: main's own
// repository, migration and IPC handlers meet a newer manifest. Compiled rows
// hand the agent host namespaces to the daemon, where main refuses every chat
// write before the manifest is read. So the file runs on the in-process rows
// (the agent host namespaces unlisted, main writing as before the flip), the
// rows chat-format4-promotion-switch.test.ts calls in-process. Tests that cover the
// daemon route still select it per test. Lazy: the import graph reads the rows
// before this file's own declarations run.
jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof StorageModule>(
    '@canopy/core-runtime/storage',
  );
  let inProcess: readonly StorageOwnershipRow[] | undefined;
  return {
    // Kept so `await import()` returns this object, which tests spy on.
    __esModule: true,
    ...actual,
    get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
      if (!inProcess) {
        const agentHost: ReadonlySet<string> = new Set(
          jest.requireActual<typeof HostingModule>(
            '@canopy/core-runtime/node/agent/hosting',
          ).AGENT_HOST_NAMESPACES,
        );
        inProcess = actual.STORAGE_OWNERSHIP.filter(
          (row) => !agentHost.has(row.id),
        );
      }
      return inProcess;
    },
  };
});
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
// The archive capture runs in process instead of Electron's utility process.
jest.mock('../archive/archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../archive/archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));

import type * as MutationPeer from '../plugins/__tests__/plugin-mutation-peer';
jest.mock('../lib/daemon-plugin-mutation-route', () =>
  jest
    .requireActual<
      typeof MutationPeer
    >('../plugins/__tests__/plugin-mutation-peer')
    .pluginMutationPeer(),
);

// CAN-9911 T03: the plugin catalog's single writer is the daemon. This golden
// drives the real plugin service without a daemon process, so its
// publications run the daemon's own worker.catalog.cache handler in process.
jest.mock('../lib/daemon-catalog-cache-route', (): object => {
  const actual = jest.requireActual<typeof CatalogCacheRouteModule>(
    '../lib/daemon-catalog-cache-route',
  );
  const harness = jest.requireActual<typeof CatalogCacheDaemonHarness>(
    './helpers/catalog-cache-daemon',
  );
  return {
    ...actual,
    daemonCatalogCacheRoute: actual.createDaemonCatalogCacheRoute({
      platform: 'darwin',
      reachable: () => true,
      session: harness.inProcessCatalogCacheSession(),
    }),
  };
});
// Account connections, unreadable as Electron's app is missing here; a test
// that resolves legacy account refs lists them.
import {
  prepareScopeExclusionsInDaemon,
  readScopeProjectsInDaemon,
} from '../lib/daemon-mcp-management-route';
jest.mock('../lib/daemon-mcp-management-route', () => ({
  readScopeProjectsInDaemon: jest.fn(),
  prepareScopeExclusionsInDaemon: jest.fn(),
}));
let mockAccountMcpConnections: readonly object[] | undefined;
jest.mock('../mcp/account-mcp-main-route', () => ({
  listAccountMcpConnectionsOnMain: (
    requireDaemon = false,
  ): Promise<readonly object[]> =>
    requireDaemon
      ? accountMcpConnections.listAccountMcpConnections()
      : mockAccountMcpConnections === undefined
        ? Promise.reject(new Error('Account connections unavailable'))
        : Promise.resolve(mockAccountMcpConnections),
}));
jest.mock('../lib/chat-project-utils', () => ({
  ensureChatProjectDir: jest.fn().mockResolvedValue(undefined),
  ensureCoworkHomeScaffold: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../lib/standalone-history-index', () => {
  const actual = jest.requireActual<typeof StandaloneHistoryIndexModule>(
    '../lib/standalone-history-index',
  );
  return {
    ...actual,
    rebuildHistoryIndex: jest.fn().mockResolvedValue([]),
  };
});
jest.mock('../agents/claude-process-host-runner', () => ({
  runClaudeCliProcessOffMain: jest
    .fn()
    .mockRejectedValue(new Error('marketplace not found')),
}));
jest.mock('../plugins/codex-marketplace-service', () => ({
  addCodexMarketplace: jest.fn(),
  codexMarketplaceManifestPath: jest.fn(),
  installCodexPlugin: jest.fn(),
  isStructuralCodexMarketplaceFailure: jest.fn(),
  listCodexPlugins: jest.fn(),
  readCodexMarketplaceInstallMetadata: jest.fn(),
  removeCodexMarketplace: jest
    .fn()
    .mockResolvedValue({ accepted: true, alreadySatisfied: true }),
  resolveCodexPluginInstallRoots: jest.fn(),
  upgradeCodexMarketplace: jest.fn(),
}));

/**
 * Fixture-only archive snapshot writer (CAN-9199 S37, Ruling 13:33): no
 * production caller writes a standalone archive snapshot, so it lives here.
 */
async function writeArchiveSnapshot(
  projectId: string,
  chatId: string,
  snapshot: StandaloneArchiveSnapshotFile,
): Promise<void> {
  const filePath = getWorkspaceChatHistoryConversationFilePath(
    resolveCoworkWorkspaceId(projectId),
    chatId,
  );
  const store = await getStandaloneHistoryStorage(projectId, chatId);
  if (!store) {
    const target = new ChatStorageV2(dirname(filePath), chatId, [filePath]);
    const { messages, ...metadata } = snapshot.tab;
    await target.migrate(() =>
      Promise.resolve({
        revision: 0,
        index: { activeTabId: '', runtimeByChatId: {} },
        recovery: {
          receipts: [],
          mutationIds: [],
          removedTabIds: [],
          removedArchiveEntryIds: [],
          removedMessageIds: [],
        },
        chats: iterateAsync([
          {
            metadata,
            archive: {
              archivedAt: snapshot.archivedAt,
              turnCount: messages.filter((message) => message.role === 'user')
                .length,
            },
            messages: iterateAsync(messages),
          },
        ]),
      }),
    );
    return;
  }
  await new ChatStateV2Backend(store).transact(
    () => [
      {
        type: 'archive.upserted',
        entry: {
          tab: snapshot.tab,
          archivedAt: snapshot.archivedAt,
          turnCount: snapshot.tab.messages.filter(
            (message) => message.role === 'user',
          ).length,
        },
        replaceTranscript: true,
      },
    ],
    { source: 'import', fullTranscript: true },
  );
}

const PROJECT_ID = 'manifest-v4-workspace';
const SCOPE_ID = 'scope-v4';
const ENTRY_ID = 'entry-v4';
const ARCHIVE_ID = 'archive-v4';
const ENTRY_ARCHIVE_ID = 'expired-entry-archive';
const EXPIRED_AT = '2000-01-01T00:00:00.000Z';
const CURRENT_AT = '2026-10-01T00:00:00.000Z';
const LATER_AT = '2026-10-02T00:00:00.000Z';
const LATEST_AT = '2026-10-03T00:00:00.000Z';

interface FileSnapshot {
  relativePath: string;
  size: number;
  sha256: string;
  mtimeMs: number;
}

interface Fixture {
  dataDir: string;
  workspaceRoot: string;
  historyScopeRoot: string;
  scope: ChatScopeKey;
  entryScope: ChatScopeKey;
  resolvePaths: (scope: ChatScopeKey) => ScopePaths;
}

let fixture: Fixture | undefined;
let activeService: ChatStateService | undefined;
let previousDataDir: string | undefined;
let capturedPreviousDataDir = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function snapshotFiles(
  root: string,
  ignoredDirectory?: string,
): Promise<FileSnapshot[]> {
  const files: FileSnapshot[] = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (directory === root && entry.name === ignoredDirectory) continue;
        await visit(absolute);
      } else if (entry.isFile()) {
        const [bytes, info] = await Promise.all([
          readFile(absolute),
          stat(absolute),
        ]);
        files.push({
          relativePath: absolute.slice(root.length + 1),
          size: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mtimeMs: info.mtimeMs,
        });
      }
    }
  };
  await visit(root);
  return files.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );
}

async function expectNoStorageChanges(
  root: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  // Diagnostics flushed late by an earlier step in the same test are not
  // storage; every other file under the root must stay byte-identical. Prune
  // them before traversal: a flush can rename its temp file after readdir.
  const storageFiles = (): Promise<FileSnapshot[]> =>
    snapshotFiles(root, 'agent-observability');
  const before = await storageFiles();
  await operation();
  const after = await storageFiles();
  const beforePaths = new Set(before.map((file) => file.relativePath));
  expect(after.filter((file) => !beforePaths.has(file.relativePath))).toEqual(
    [],
  );
  expect(after).toEqual(before);
}

function scopePaths(root: string, scopeId: string): ScopePaths {
  return {
    tabs: join(root, 'chats', `${scopeId}.json`),
    archives: join(root, 'chat-archives', `${scopeId}.json`),
    journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
  };
}

function makeRepository(target: Fixture): ChatStateV2Repository {
  return new ChatStateV2Repository({
    deltaJournalIdleCheckpointMs: 3_600_000,
    resolvePaths: target.resolvePaths,
  });
}

function installFreshService(target: Fixture): ChatStateV2Repository {
  const repository = makeRepository(target);
  activeService = new ChatStateService({ repository });
  resetChatStateServiceForTests(activeService);
  return repository;
}

async function seedManifestVersion(
  root: string,
  scopeId: string,
  version: 4 | 5,
): Promise<void> {
  const manifestPath = join(root, 'chat-storage-manifests', `${scopeId}.json`);
  const original = await readFile(manifestPath, 'utf8');
  const parsedOriginal: unknown = JSON.parse(original);
  if (!isRecord(parsedOriginal))
    throw new Error('Expected a chat-storage manifest');
  expect([2, 3]).toContain(parsedOriginal.version);
  const changed = original.replace(
    /("version"\s*:\s*)[23](?=\s*[,}])/,
    (_match, prefix: string): string => `${prefix}${String(version)}`,
  );
  expect(changed).not.toBe(original);
  expect(
    changed.replace(
      new RegExp(`("version"\\s*:\\s*)${String(version)}(?=\\s*[,}])`),
      (_match, prefix: string): string =>
        `${prefix}${String(parsedOriginal.version)}`,
    ),
  ).toBe(original);
  const parsed: unknown = JSON.parse(changed);
  if (!isRecord(parsed)) throw new Error('Expected a chat-storage manifest');
  expect(parsed.version).toBe(version);
  await writeFile(manifestPath, changed, 'utf8');
}

async function prepareFixture(
  options: { newerManifest?: boolean; manifestVersion?: 4 | 5 } = {},
): Promise<Fixture> {
  if (!capturedPreviousDataDir) {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    capturedPreviousDataDir = true;
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'chat-storage-manifest-v4-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
  resetChatStateServiceForTests();
  resetChatHistoryScanForTests();

  const workspaceRoot = getWorkspaceDir(PROJECT_ID);
  const historyRoot = getWorkspaceChatHistoryRootDir(PROJECT_ID);
  const historyScopeRoot = join(historyRoot, ARCHIVE_ID);
  const scope: ChatScopeKey = { projectId: PROJECT_ID, worktreeId: SCOPE_ID };
  const entryScope: ChatScopeKey = {
    projectId: PROJECT_ID,
    worktreeId: ENTRY_ID,
  };
  const resolvePaths = (value: ChatScopeKey): ScopePaths => {
    return scopePaths(workspaceRoot, value.worktreeId);
  };
  const result: Fixture = {
    dataDir,
    workspaceRoot,
    historyScopeRoot,
    scope,
    entryScope,
    resolvePaths,
  };
  const repository = makeRepository(result);
  for (const value of [scope, entryScope]) {
    const chatId = `${value.worktreeId}-chat`;
    await repository.replaceCompatibilityTabs(
      value,
      {
        version: 1,
        activeTabId: chatId,
        tabs: [
          {
            id: chatId,
            title: 'Manifest fixture',
            createdAt: CURRENT_AT,
            providerType: 'claude',
            messages: [
              message(`${chatId}-reader`, 'format-four lane payload', 'user'),
            ],
          },
        ],
      },
      { authoritative: true },
    );
  }
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(
    join(workspaceRoot, 'workspace.json'),
    JSON.stringify(
      {
        version: 1,
        type: 'cowork',
        repos: [],
        cowork: { archiveRetentionDays: 1 },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  await writeFile(
    getWorkspaceWorkEntriesFilePath(PROJECT_ID),
    JSON.stringify(
      {
        version: 1,
        entries: [{ id: ENTRY_ID, createdAt: CURRENT_AT }],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  // Seed a real expired standalone archive through its production writer. The
  // writer migrates the legacy conversation into the history scope's archive
  // index before the manifest is changed below.
  await mkdir(historyScopeRoot, { recursive: true });
  const standaloneSnapshot: StandaloneArchiveSnapshotFile = {
    version: 1,
    projectId: PROJECT_ID,
    chatId: ARCHIVE_ID,
    archivedAt: EXPIRED_AT,
    tab: {
      id: ARCHIVE_ID,
      title: 'Expired archive',
      createdAt: CURRENT_AT,
      messages: [],
    },
  };
  await writeFile(
    join(historyScopeRoot, 'conversation.json'),
    JSON.stringify(standaloneSnapshot, null, 2) + '\n',
    'utf8',
  );
  await writeArchiveSnapshot(PROJECT_ID, ARCHIVE_ID, standaloneSnapshot);
  await writeFile(
    join(historyScopeRoot, 'meta.json'),
    JSON.stringify(
      {
        version: 1,
        id: ARCHIVE_ID,
        title: 'Expired archive',
        createdAt: CURRENT_AT,
        archived: true,
        archivedAt: EXPIRED_AT,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  const archiveTab = {
    id: ENTRY_ARCHIVE_ID,
    title: 'Expired Work Entry archive',
    createdAt: CURRENT_AT,
    messages: [],
  };
  await repository.transact(
    entryScope,
    [
      {
        type: 'archive.upserted',
        entry: {
          tab: archiveTab,
          archivedAt: EXPIRED_AT,
          turnCount: 1,
        },
      },
    ],
    { source: 'import', mutationId: 'seed-expired-entry-archive' },
  );
  await repository.drainAll();

  for (const [root, scopeId] of [
    [workspaceRoot, SCOPE_ID],
    [workspaceRoot, ENTRY_ID],
    [historyScopeRoot, ARCHIVE_ID],
  ]) {
    const manifest: unknown = JSON.parse(
      await readFile(
        join(root, 'chat-storage-manifests', `${scopeId}.json`),
        'utf8',
      ),
    );
    if (!isRecord(manifest))
      throw new Error('Fixture manifest was not an object');
    expect([2, 3]).toContain(manifest.version);
  }

  // Legacy family sentinels prove an unknown manifest cannot resume migration
  // cleanup. They are added before changing the manifest version.
  for (const [root, scopeId] of [[workspaceRoot, SCOPE_ID]]) {
    for (const relativePath of [
      join('chats', `${scopeId}.json`),
      join('chat-archives', `${scopeId}.json`),
      join('chat-journals', `${scopeId}.jsonl`),
    ]) {
      const path = join(root, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `legacy sentinel: ${relativePath}\n`, 'utf8');
    }
  }

  if (options.newerManifest !== false) {
    const version = options.manifestVersion ?? 5;
    if (version === 4) {
      for (const [root, scopeId] of [
        [workspaceRoot, SCOPE_ID, `${SCOPE_ID}-chat`],
        [workspaceRoot, ENTRY_ID, `${ENTRY_ID}-chat`],
        [historyScopeRoot, ARCHIVE_ID, ARCHIVE_ID],
      ]) {
        const backend = new ChatStateV2Backend(
          new ChatStorageV2(root, scopeId),
          {
            deltaJournal: {},
            enableFormat4: true,
          },
        );
        await backend.promoteToDeltaJournal();
        await backend.promoteToFormat4();
        // Promotion owns an open journal writer. Flush the prepared fixture
        // and release it before readers below reopen the scope.
        await backend.flush();
        backend.releaseJournal();
      }
    } else {
      await seedManifestVersion(workspaceRoot, SCOPE_ID, version);
      await seedManifestVersion(workspaceRoot, ENTRY_ID, version);
      await seedManifestVersion(historyScopeRoot, ARCHIVE_ID, version);
    }
  }
  fixture = result;
  return result;
}

function registeredHandler(
  channel: string,
): (...args: unknown[]) => Promise<unknown> {
  const call = jest
    .mocked(registerIpcHandler)
    .mock.calls.find(([registeredChannel]) => registeredChannel === channel);
  if (!call) throw new Error(`No handler registered for ${channel}`);
  const handler = call[1];
  if (typeof handler !== 'function')
    throw new Error('Invalid registered handler');
  return async (...args: unknown[]): Promise<unknown> =>
    Promise.resolve(Reflect.apply(handler, undefined, args));
}

async function cleanupFixture(): Promise<void> {
  await activeService?.drain().catch(() => undefined);
  await drainOpenRepositories();
  activeService = undefined;
  resetChatStateServiceForTests();
  resetChatHistoryScanForTests();
  // Background snapshot writers can still be finishing inside the data
  // directory, so let removal retry instead of failing on ENOTEMPTY.
  if (fixture)
    await rm(fixture.dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  fixture = undefined;
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  previousDataDir = undefined;
  capturedPreviousDataDir = false;
  resetResolvedCanopyDataDirForTests();
}

describe('version-5 chat-storage authority manifest characterization', () => {
  jest.setTimeout(60_000);

  beforeEach(async () => {
    jest.clearAllMocks();
    fixture = await prepareFixture();
  });

  afterEach(cleanupFixture);

  it('repository load rejects, becomes recovery_error, and keeps the same cached error', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const repository = makeRepository(target);
    const before = await snapshotFiles(target.workspaceRoot);
    let firstError: unknown;
    await repository.getState(target.scope).catch((error: unknown) => {
      firstError = error;
    });

    expect(firstError).toBeInstanceOf(ChatStateRepositoryLoadError);
    expect(firstError instanceof Error && firstError.cause).toBeInstanceOf(
      ChatStorageNewerFormatError,
    );
    expect(firstError instanceof Error ? firstError.message : '').toContain(
      'newer version of the app',
    );
    expect(repository.getLifecycle(target.scope)).toBe('recovery_error');
    const secondError = await repository
      .getState(target.scope)
      .catch((error: unknown) => error);
    expect(secondError).toBe(firstError);
    expect(
      repository
        .getStorageDiagnostics(target.scope)
        .some((diagnostic) => diagnostic.kind === 'delta_journal_newer_format'),
    ).toBe(true);
    const after = await snapshotFiles(target.workspaceRoot);
    expect(
      after.filter(
        (file) =>
          !before.some((entry) => entry.relativePath === file.relativePath),
      ),
    ).toEqual([]);
    expect(after).toEqual(before);
  });

  it('readChatStorageDiscoveryIndex rejects the unknown authority without changing files', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(
        readChatStorageDiscoveryIndex(target.workspaceRoot, SCOPE_ID),
      ).rejects.toThrow(ChatStorageNewerFormatError);
    });
  });

  it('interrupted-work scanning records the error and keeps the scope as a recovery candidate', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      const result = await scanInterruptedWork(
        [getWorkspacesRootDir()],
        join(target.dataDir, 'executions'),
      );
      expect(result.chatScopes).toEqual(
        expect.arrayContaining([target.scope, target.entryScope]),
      );
      expect(result.errors).toHaveLength(2);
      expect(result.errors.join('\n')).toContain('newer version of the app');
    });
  });

  it('inherited-default normalization attempts admission and reports the failed scope count', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const repository = installFreshService(target);
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(
        normalizeWorkspaceChatsForInheritedPluginDefaults(
          PROJECT_ID,
          undefined,
        ),
      ).rejects.toThrow(
        `Could not normalize 2 chat scopes of workspace ${PROJECT_ID}`,
      );
      expect(repository.getLifecycle(target.scope)).toBe('recovery_error');
    });
  });

  it('MCP rewrite falls back to full-scope admission and returns its aggregate failure', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const repository = installFreshService(target);
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(
        rewriteMcpServerRefs({
          from: [{ serverId: 'old-server' }],
          to: { serverId: 'custom:new', configId: 'default' },
        }),
      ).rejects.toThrow(MCP_SERVER_REF_REWRITE_INCOMPLETE);
      expect(repository.getLifecycle(target.scope)).toBe('recovery_error');
    });
  });

  it('asks the daemon about each unreadable MCP scope and never retries a refused move in main (CAN-9911)', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const repository = installFreshService(target);
    const route = jest
      .spyOn(agentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('daemon');
    const rewrite = jest
      .spyOn(daemonMcpRoute, 'rewriteMcpRefsInDaemon')
      .mockRejectedValue(new Error('Daemon refused the scope'));
    const request = {
      from: [{ serverId: 'old-server' }],
      to: { serverId: 'custom:new', configId: 'default' },
    };
    try {
      await expectNoStorageChanges(target.workspaceRoot, async () => {
        await expect(rewriteMcpServerRefs(request)).rejects.toThrow(
          MCP_SERVER_REF_REWRITE_INCOMPLETE,
        );
        for (const scope of [target.scope, target.entryScope]) {
          expect(rewrite).toHaveBeenCalledWith({
            ...request,
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          });
          expect(repository.getLifecycle(scope)).toBe('unloaded');
        }
      });
    } finally {
      rewrite.mockRestore();
      route.mockRestore();
    }
  });

  it('marketplace pruning treats discovery failure as best-effort and never admits or writes the scope', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const repository = installFreshService(target);
    await writeFile(
      join(target.dataDir, 'plugins-cache.json'),
      JSON.stringify(
        {
          version: 2,
          lastRefreshed: CURRENT_AT,
          marketplaces: [
            {
              id: 'acme/plugins',
              name: 'Acme',
              sourceType: 'github',
              sourceUrl: 'https://github.com/acme/plugins',
              installLocation: '/mock/acme',
              pluginCount: 1,
              plugins: [
                {
                  name: 'shared',
                  sourcePath: 'plugins/shared',
                  marketplaceId: 'acme/plugins',
                  providerSupport: { claude: 'native', codex: 'native' },
                  facets: {
                    claude: {
                      provider: 'claude',
                      mode: 'native',
                      name: 'shared',
                      installLocation: '/mock/claude/shared',
                      sourcePath: 'plugins/shared',
                    },
                    codex: {
                      provider: 'codex',
                      mode: 'native',
                      name: 'shared',
                      installLocation: '/mock/codex/shared',
                      sourcePath: '/mock/codex/shared',
                    },
                  },
                },
              ],
              providerStatus: {
                claude: {
                  provider: 'claude',
                  state: 'valid',
                  accepted: true,
                  pluginCount: 1,
                  lastCheckedAt: CURRENT_AT,
                  marketplaceName: 'acme',
                  installLocation: '/mock/claude/acme',
                },
                codex: {
                  provider: 'codex',
                  state: 'valid',
                  accepted: true,
                  pluginCount: 1,
                  lastCheckedAt: CURRENT_AT,
                  marketplaceName: 'acme',
                  installLocation: '/mock/codex/acme',
                },
              },
              validProviders: ['claude', 'codex'],
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      const removed = await removeMarketplace('acme/plugins');
      expect(removed.success).toBe(true);
      await flushMarketplaceSelectionPruneForTests();
      expect(repository.getLifecycle(target.scope)).toBe('unloaded');
    });
  });

  it('chat-history scanning skips invalid canonical scopes and returns false without fallback writes', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    resetChatHistoryScanForTests();
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(hasEverSentChatMessage()).resolves.toBe(false);
    });
  });

  it('standalone archive listing refuses the unknown manifest without changing the archive scope', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expectNoStorageChanges(target.historyScopeRoot, async () => {
      await expect(readArchiveListing(PROJECT_ID, ARCHIVE_ID)).rejects.toThrow(
        ChatStorageNewerFormatError,
      );
    });
  });

  it('Work Entry catalog reads reject the unknown authority without fallback migration', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(
        readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID),
      ).rejects.toThrow(ChatStorageNewerFormatError);
    });
  });

  it('Work Entry summary-source lookup rejects the unknown authority without changing files', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(summarySourcePath(PROJECT_ID, ENTRY_ID)).rejects.toThrow(
        ChatStorageNewerFormatError,
      );
    });
  });

  it('archive retention leaves real expired standalone and Work Entry archives untouched when catalogs refuse version 5', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    expect(
      (await readWorkspaceConfig(PROJECT_ID)).cowork?.archiveRetentionDays,
    ).toBe(1);
    expect(await listHistoryChatIds(PROJECT_ID)).toContain(ARCHIVE_ID);
    expect(await listWorkEntryIds(PROJECT_ID)).toContain(ENTRY_ID);
    await expect(readArchiveListing(PROJECT_ID, ARCHIVE_ID)).rejects.toThrow(
      ChatStorageNewerFormatError,
    );
    await expect(
      readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID),
    ).rejects.toThrow(ChatStorageNewerFormatError);
    jest.mocked(registerIpcHandler).mockClear();
    registerStandaloneChatHandlers();
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await registeredHandler(IPC_CHANNELS.standaloneChatInit)(
        undefined,
        PROJECT_ID,
      );
    });
    await expect(stat(target.historyScopeRoot)).resolves.toBeDefined();
    const historyArchiveIndex = await readFile(
      join(
        target.historyScopeRoot,
        'chat-storage-v2',
        ARCHIVE_ID,
        'archive-index.json',
      ),
      'utf8',
    );
    expect(historyArchiveIndex).toContain(ARCHIVE_ID);
    expect(historyArchiveIndex).toContain(EXPIRED_AT);
    const workEntryArchiveIndex = await readFile(
      join(
        target.workspaceRoot,
        'chat-storage-v2',
        ENTRY_ID,
        'archive-index.json',
      ),
      'utf8',
    );
    expect(workEntryArchiveIndex).toContain(ENTRY_ARCHIVE_ID);
    expect(workEntryArchiveIndex).toContain(EXPIRED_AT);
  });

  it('migration refuses version 5 before deleting legacy families or rewriting its manifest', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const store = new ChatStorageV2(target.workspaceRoot, SCOPE_ID);
    await expectNoStorageChanges(target.workspaceRoot, async () => {
      await expect(
        store.migrate(() =>
          Promise.reject(new Error('The migration source must not be opened')),
        ),
      ).rejects.toThrow(ChatStorageNewerFormatError);
      for (const relativePath of [
        join('chats', `${SCOPE_ID}.json`),
        join('chat-archives', `${SCOPE_ID}.json`),
        join('chat-journals', `${SCOPE_ID}.jsonl`),
      ]) {
        await expect(
          readFile(join(target.workspaceRoot, relativePath), 'utf8'),
        ).resolves.toContain('legacy sentinel');
      }
    });
  });

  it.each([
    [
      'open',
      (store: ChatStorageV2): Promise<ChatDeltaJournalWriter> =>
        ChatDeltaJournalWriter.open(store),
    ],
    ['promotion', promoteToDeltaJournal],
    ['demotion', demoteFromDeltaJournal],
    ['stray cleanup', removeStrayDeltaJournal],
  ])(
    '%s refuses a newer authority without changing files',
    async (_name, run): Promise<void> => {
      const target = fixture;
      if (!target) throw new Error('Fixture missing');
      const store = new ChatStorageV2(target.workspaceRoot, SCOPE_ID);
      await expectNoStorageChanges(target.workspaceRoot, async () => {
        await expect(run(store)).rejects.toThrow(ChatStorageNewerFormatError);
      });
    },
  );
});

describe('format-4 production reader lanes', () => {
  jest.setTimeout(60_000);

  beforeEach(async () => {
    jest.clearAllMocks();
    fixture = await prepareFixture({ manifestVersion: 4 });
  });

  afterEach(cleanupFixture);

  it('repository opens the selected format-4 scope and reads its tab', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const state = await makeRepository(target).getState(target.scope);
    expect(state.tabsFile.tabs.map((tab) => tab.id)).toContain(
      `${SCOPE_ID}-chat`,
    );
  });

  it('discovery reads format-4 metadata from a real scope', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const index = await readChatStorageDiscoveryIndex(
      target.workspaceRoot,
      SCOPE_ID,
    );
    expect(index.tabs.map((tab) => tab.id)).toContain(`${SCOPE_ID}-chat`);
  });

  it('interrupted-work scanning admits format-4 scopes without a newer-format error', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    for (const selected of [target.scope, target.entryScope]) {
      const backend = new ChatStateV2Backend(
        new ChatStorageV2(target.workspaceRoot, selected.worktreeId),
        { deltaJournal: {} },
      );
      await backend.transact(
        () => [
          {
            type: 'runtime.patched',
            chatId: `${selected.worktreeId}-chat`,
            runtime: { status: 'streaming', queuedMessageIds: ['queued'] },
          },
        ],
        { source: 'provider' },
      );
      await backend.flush();
      backend.releaseJournal();
    }
    const result = await scanInterruptedWork(
      [getWorkspacesRootDir()],
      join(target.dataDir, 'executions'),
    );
    expect(result.chatScopes).toEqual(
      expect.arrayContaining([target.scope, target.entryScope]),
    );
    expect(result.errors.join('\n')).not.toContain('newer version of the app');
  });

  it('chat-history scanning sees a user message in the format-4 scope', async () => {
    resetChatHistoryScanForTests();
    await expect(hasEverSentChatMessage()).resolves.toBe(true);
  });

  it('standalone archive listing reads an actual format-4 archive index', async () => {
    const listing = await readArchiveListing(PROJECT_ID, ARCHIVE_ID);
    expect(listing).toMatchObject({
      archivedAt: EXPIRED_AT,
      title: 'Expired archive',
      messageCount: 0,
    });
  });

  it('Work Entry catalog reads live and archived ids from format 4', async () => {
    const catalog = await readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID);
    expect(catalog.liveChatIds).toContain(`${ENTRY_ID}-chat`);
    expect(catalog.archives).toEqual(
      expect.arrayContaining([
        { chatId: ENTRY_ARCHIVE_ID, archivedAt: EXPIRED_AT },
      ]),
    );
  });

  it('Work Entry summary-source lookup resolves a real format-4 index or journal', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    const source = await summarySourcePath(PROJECT_ID, ENTRY_ID);
    await expect(stat(source)).resolves.toBeDefined();
    expect(source).toContain(join('chat-storage-v2', ENTRY_ID));
  });

  it('inherited-default normalization admits format-4 scopes', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');
    await expect(
      normalizeWorkspaceChatsForInheritedPluginDefaults(PROJECT_ID, undefined),
    ).resolves.toBeUndefined();
    expect(makeRepository(target).getLifecycle(target.scope)).not.toBe(
      'recovery_error',
    );
  });

  it('mcp-servers:rewrite-refs can read format-4 scopes without an aggregate refusal', async () => {
    const result = await rewriteMcpServerRefs({
      from: [{ serverId: 'unused-server' }],
      to: { serverId: 'custom:new', configId: 'default' },
    });
    expect(result).not.toBeNull();
    expect(result).not.toMatchObject({
      error: MCP_SERVER_REF_REWRITE_INCOMPLETE,
    });
  });
});

describe('split backup and plan cleanup reader lanes', () => {
  beforeEach(async () => {
    fixture = await prepareFixture({ manifestVersion: 4 });
  });
  afterEach(cleanupFixture);

  it('restores a real format-4 split backup and refuses a format-5 backup without writes', async () => {
    const f = fixture;
    if (!f) throw new Error('Fixture missing');
    installFreshService(f);
    const service = activeService;
    if (!service) throw new Error('Fixture service missing');
    for (const version of [4, 5]) {
      const backupRoot = join(f.dataDir, `split-backup-${version}`);
      const chatId = `split-restored-${version}`;
      const { store, backend } = await format4Scope(
        backupRoot,
        'source',
        scopeSource([
          {
            id: chatId,
            messages: [message('split-body', 'exact split backup body')],
          },
        ]),
      );
      const metadata = await backend.state();
      await backend.demoteFromDeltaJournal();
      backend.releaseJournal();
      const undo: Parameters<typeof undoSplitChatsAndPlansMigration>[0] = {
        workspaceId: PROJECT_ID,
        worktreeId: SCOPE_ID,
        sourceStorageBackupRoot: backupRoot,
        sourceChatsFile: metadata.tabsFile,
        sourceArchivesFile: metadata.archivesFile,
        sourcePlans: [],
        writtenChatFiles: [],
        writtenArchiveFiles: [],
        writtenPlanFiles: [],
      };
      if (version === 4) {
        await undoSplitChatsAndPlansMigration(undo);
        expect(
          (await service.getTranscriptPage({ ...f.scope, chatId })).messages,
        ).toMatchObject([
          {
            id: 'split-body',
            blocks: [{ type: 'text', text: 'exact split backup body' }],
          },
        ]);
      } else {
        const manifest: unknown = JSON.parse(
          await readFile(store.manifestPath, 'utf8'),
        );
        if (!isRecord(manifest)) throw new Error('Missing backup manifest');
        await writeFile(
          store.manifestPath,
          JSON.stringify({ ...manifest, version: 5 }),
        );
        // Finish any destination load/recovery before the refusal snapshot.
        await service.getCompatibilityTabs(f.scope);
        await service.getCompatibilityArchives(f.scope);
        await expectNoStorageChanges(f.dataDir, async () => {
          await expect(undoSplitChatsAndPlansMigration(undo)).rejects.toThrow(
            ChatStorageNewerFormatError,
          );
        });
      }
    }
  });

  it('plan cleanup reads format 4 and retains a typed format-5 refusal without canonical writes', async () => {
    const f = fixture;
    if (!f) throw new Error('Fixture missing');
    await activeService?.drain();
    activeService = new ChatStateService({ recordDiagnostic: jest.fn() });
    resetChatStateServiceForTests(activeService);
    jest
      .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
      .mockResolvedValue(undefined);
    jest
      .spyOn(ChatSearchService.prototype, 'deleteWorktreeDocs')
      .mockResolvedValue(undefined);
    const deletion = jest.spyOn(activeService, 'deleteScope');
    for (const version of [4, 5]) {
      const planId = `reader-plan-${version}`;
      const projectId = PLAN_EXPLORE_CHAT_PROJECT_ID;
      const store = ChatStorageV2.fromLegacyPaths({
        tabs: resolveChatTabsFilePath(projectId, planId),
        archives: resolveChatArchivesFilePath(projectId, planId),
        journal: resolveChatJournalFilePath(projectId, planId),
      });
      const descriptor = store.descriptor();
      const { backend } = await format4Scope(
        descriptor.workspaceRoot,
        descriptor.scopeId,
        scopeSource([
          {
            id: 'plan-chat',
            messages: [message('plan-body', 'read before cleanup')],
          },
        ]),
      );
      await backend.demoteFromDeltaJournal();
      backend.releaseJournal();
      if (version === 4) {
        expect(await removePlanExploreChat(planId, f.scope)).toEqual([]);
        await expect(stat(store.manifestPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } else {
        const manifest: unknown = JSON.parse(
          await readFile(store.manifestPath, 'utf8'),
        );
        if (!isRecord(manifest)) throw new Error('Missing plan manifest');
        await writeFile(
          store.manifestPath,
          JSON.stringify({ ...manifest, version: 5 }),
        );
        await expectNoStorageChanges(f.dataDir, async () => {
          const warnings = await removePlanExploreChat(planId, f.scope);
          expect(warnings).toEqual([
            expect.stringContaining('newer version of the app'),
          ]);
          // Cleanup intentionally converts failures to warnings; inspect the
          // real service promise to pin the typed cause, not just its copy.
          const result =
            deletion.mock.results[deletion.mock.results.length - 1];
          if (!result || result.type !== 'return')
            throw new Error('Missing deletion attempt');
          const error: unknown = await result.value.then(
            () => undefined,
            (reason: unknown) => reason,
          );
          expect(error instanceof Error && error.cause).toBeInstanceOf(
            ChatStorageNewerFormatError,
          );
        });
      }
    }
  });
});

describe('known-manifest retention control', () => {
  jest.setTimeout(60_000);

  beforeEach(async () => {
    jest.clearAllMocks();
    fixture = await prepareFixture({ newerManifest: false });
  });

  afterEach(cleanupFixture);

  it('standaloneChatInit prunes real expired archives', async () => {
    const target = fixture;
    if (!target) throw new Error('Fixture missing');

    const standaloneListing = await readArchiveListing(PROJECT_ID, ARCHIVE_ID);
    expect(standaloneListing?.archivedAt).toBe(EXPIRED_AT);
    const entryCatalog = await readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID);
    expect(entryCatalog.archives).toEqual(
      expect.arrayContaining([
        { chatId: ENTRY_ARCHIVE_ID, archivedAt: EXPIRED_AT },
      ]),
    );

    jest.mocked(registerIpcHandler).mockClear();
    registerStandaloneChatHandlers();
    await registeredHandler(IPC_CHANNELS.standaloneChatInit)(
      undefined,
      PROJECT_ID,
    );

    await expect(stat(target.historyScopeRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const retainedEntryCatalog = await readWorkEntryChatCatalog(
      PROJECT_ID,
      ENTRY_ID,
    );
    expect(retainedEntryCatalog.archives).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chatId: ENTRY_ARCHIVE_ID }),
      ]),
    );
  });
});

// CAN-7661: each project on this computer takes its scope's "All projects"
// account once, as an ordinary default (core.workspace.plugins.update), against
// real manifests and real chat storage. Every read of the account list is built anew, in another order.
describe('All projects accounts on this computer', () => {
  jest.setTimeout(60_000);
  const SERVER = 'linear';
  const ORGANIZATION = '0d3c8f52-6a51-4a3e-9d0f-1f6d2f1c7a01';
  const id = (n: number): string =>
    `0d3c8f52-6a51-4a3e-9d0f-${String(n).padStart(12, '0')}`;
  /** Connections by configuration, as one Canopy account has them. */
  const CONNECTIONS: Record<string, string> = {
    default: id(1),
    'acct-b': id(2),
    'acct-c': id(3),
  };
  type Refs = { serverId: string; configId: string }[];
  const refs = (...configIds: string[]): Refs =>
    configIds.map((configId) => ({ serverId: SERVER, configId }));
  const selections = (...configIds: string[]): ChatTabPluginSelections => ({
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: refs(...configIds),
  });
  let claims = 100;
  const claim = (configId: string, scopeKey = 'personal'): McpScopeClaim => ({
    claimId: id((claims += 1)),
    scopeKey,
    serverKey: SERVER,
    connectionId: CONNECTIONS[configId],
    configId,
  });
  let reversed = false;
  let closeStore: (() => Promise<void>) | undefined;
  const read = (
    claimed: readonly McpScopeClaim[],
    options: {
      accountId?: string;
      connectionIds?: string[];
      projects?: string[];
      validateCurrent?: () => Promise<void>;
    } = {},
  ): ReturnType<typeof fillMcpScopeAccounts> => {
    reversed = !reversed;
    const order = <T>(values: readonly T[]): T[] =>
      reversed ? [...values].reverse() : [...values];
    return fillMcpScopeAccounts(
      {
        accountId: options.accountId ?? 'person-1',
        claims: order(claimed),
        connectionIds: order(
          options.connectionIds ?? Object.values(CONNECTIONS),
        ),
        validateCurrent:
          options.validateCurrent ?? ((): Promise<void> => Promise.resolve()),
      },
      options.projects ?? [PROJECT_ID],
    );
  };
  const restart = async (): Promise<void> => {
    await activeService?.drain();
    activeService = new ChatStateService({
      repository: new ChatStateV2Repository({
        deltaJournalIdleCheckpointMs: 3_600_000,
        resolvePaths: ({ projectId, worktreeId }): ScopePaths =>
          scopePaths(getWorkspaceDir(projectId), worktreeId),
      }),
    });
    resetChatStateServiceForTests(activeService);
  };
  const project = async (
    projectId: string,
    config: Partial<WorkspaceConfigFile> = {},
  ): Promise<void> => {
    await mkdir(getWorkspaceDir(projectId), { recursive: true });
    await writeFile(
      join(getWorkspaceDir(projectId), 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', repos: [], ...config }),
    );
  };
  const manifest = (projectId = PROJECT_ID): Promise<string> =>
    readFile(join(getWorkspaceDir(projectId), 'workspace.json'), 'utf8');
  const defaults = async (projectId = PROJECT_ID): Promise<string[]> =>
    (
      (await readWorkspaceConfig(projectId)).defaultPluginSelections
        ?.mcpServerRefs ?? []
    ).map(({ configId }) => configId);
  const tab = (
    chatId: string,
    fields: Partial<PersistedChatTab>,
  ): PersistedChatTab => ({
    id: chatId,
    title: chatId,
    createdAt: CURRENT_AT,
    providerType: 'claude',
    messages: [message(`${chatId}-1`, `words of ${chatId}`, 'user')],
    inheritedPluginDefaultsVersion: 1,
    ...fields,
  });
  const scope = { projectId: PROJECT_ID, worktreeId: 'chats' };
  const seed = async (
    open: PersistedChatTab[],
    archived: PersistedChatTab[] = [],
    at: ChatScopeKey = scope,
  ): Promise<void> => {
    if (!activeService) throw new Error('Service missing');
    await activeService.updateCompatibilityTabs(at, () => ({
      version: 1,
      activeTabId: open[0].id,
      tabs: open,
    }));
    if (archived.length > 0)
      await activeService.replaceCompatibilityArchives(
        at,
        {
          version: 1,
          archived: archived.map((entry) => ({
            tab: entry,
            archivedAt: CURRENT_AT,
            turnCount: 1,
          })),
        },
        { authoritative: true },
      );
  };
  /** The accounts each chat runs with, from what is stored, by chat. */
  const runs = async (
    global?: ChatTabPluginSelections,
    at: ChatScopeKey = scope,
  ): Promise<Record<string, string>> => {
    await restart();
    const state = await activeService?.getState(at);
    if (!state) throw new Error('Chats missing');
    const archives = await activeService?.getCompatibilityArchives(at);
    const config = await readWorkspaceConfig(PROJECT_ID);
    return Object.fromEntries(
      [
        ...state.tabsFile.tabs,
        ...(archives?.archived ?? []).map((entry) => entry.tab),
      ].map((chat) => [
        chat.id,
        (
          effectiveChatPluginSelections({
            local: chat.pluginSelections,
            global,
            projectDefaults: projectDefaultsForChat(
              chat,
              config.defaultPluginSelections,
            ),
            projectTombstones: config.disabledGlobalPluginSelections,
            chatTombstones: chat.disabledGlobalPluginSelections,
          }).mcpServerRefs ?? []
        )
          .map(({ configId }) => configId)
          .sort()
          .join(' + '),
      ]),
    );
  };

  const organizationOwner = {
    type: 'organization' as const,
    organizationId: ORGANIZATION,
    projectId: id(50),
    instanceId: id(51),
    bindingGeneration: 1,
  };
  const sharing = (
    ...serverIds: string[]
  ): organizationCapabilities.OrganizationLayer => {
    const shares = {
      ...selections(),
      mcpServerRefs: serverIds.map((serverId) => ({
        serverId,
        configId: 'shared',
      })),
    };
    return {
      layer: shares,
      allowed: { organizationId: ORGANIZATION, selections: shares },
      items: [],
    };
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    fixture = await prepareFixture({ newerManifest: false });
    closeStore = await installRoutedW5GoldenStore();
    // Preferences are kept in memory, and each test has its own data folder.
    resetPreferencesLoadErrorForTests();
    await project(PROJECT_ID);
    await restart();
    registerChatPersistenceHandlers();
  });
  afterEach(async () => {
    await activeService?.drain();
    await closeStore?.();
    await cleanupFixture();
  });

  it('takes each choice once, and what the person did there stays', async () => {
    const first = claim('default');
    await expect(read([first])).resolves.toEqual({
      changed: [PROJECT_ID],
      failed: [],
    });
    expect(await defaults()).toEqual(['default']);
    const filled = await manifest();
    await restart();
    await expect(read([first])).resolves.toMatchObject({ changed: [] });
    expect(await manifest()).toBe(filled);

    const second = claim('acct-b');
    await read([second]);
    expect(await defaults()).toEqual(['acct-b']);

    // Turned off by hand: off for this choice, and for the next.
    await updateWorkspacePlugins({
      workspaceId: PROJECT_ID,
      change: { kind: 'setDefaults', defaultPluginSelections: selections() },
      source: 'project_settings',
    });
    await read([second]);
    await read([claim('acct-c')]);
    expect(await defaults()).toEqual([]);
  });

  it("keeps a project's own account, turn-off and legacy ref", async () => {
    await project('own', { defaultPluginSelections: selections('acct-c') });
    await project('off', {
      disabledGlobalPluginSelections: { mcpServerRefs: refs('default') },
    });
    const legacy = {
      ...selections(),
      mcpServerRefs: [{ serverId: `account:${id(9)}`, configId: 'default' }],
    };
    await project('legacy', { defaultPluginSelections: legacy });
    await project('temporary', { type: 'multi-repo', temporary: true });
    const projects = ['own', 'off', 'legacy', 'temporary'];
    const choice = claim('default');
    const { changed } = await read([choice], { projects });
    expect(changed.sort()).toEqual(['off', 'own']);
    expect(await defaults('own')).toEqual(['acct-c']);
    expect(await defaults('off')).toEqual([]);
    expect(await manifest('legacy')).not.toContain('mcpScopeFills');
    expect(await manifest('temporary')).not.toContain('mcpScopeFills');
  });

  it('goes on after a restart between two projects, and stops for a newer read', async () => {
    await project('one');
    await project('two');
    const choice = claim('default');
    let checks = 0;
    await expect(
      read([choice], {
        projects: ['one', 'two'],
        // For the walk, before the chats and before the write, per project.
        validateCurrent: () =>
          (checks += 1) > 3
            ? Promise.reject(new Error('a newer read'))
            : Promise.resolve(),
      }),
    ).rejects.toThrow('a newer read');
    expect(await defaults('one')).toEqual(['default']);
    expect(await defaults('two')).toEqual([]);
    // Also when it turns stale in the last project, just before its write.
    checks = 0;
    await expect(
      read([choice], {
        projects: ['two'],
        validateCurrent: () =>
          (checks += 1) > 2
            ? Promise.reject(new Error('a newer read'))
            : Promise.resolve(),
      }),
    ).rejects.toThrow('a newer read');
    expect(await defaults('two')).toEqual([]);
    const one = await manifest('one');
    await restart();
    await expect(
      read([choice], { projects: ['one', 'two'] }),
    ).resolves.toMatchObject({ changed: ['two'] });
    expect(await manifest('one')).toBe(one);
    expect(await defaults('two')).toEqual(['default']);
  });

  it('drops only the filled account when the project changes owner', async () => {
    await read([claim('default')]);
    await updateWorkspaceConfig(PROJECT_ID, (config) => {
      config.defaultPluginSelections?.mcpServerRefs?.push({
        serverId: 'notion',
        configId: 'default',
      });
    });
    const move = (
      owner: WorkspaceConfigFile['owner'],
    ): ReturnType<typeof updateWorkspaceOwnership> =>
      updateWorkspaceOwnership(PROJECT_ID, () => ({ owner }));
    const organization = organizationOwner;
    // A writer that only knows the raw file: the read alone must drop it.
    const before = await manifest();
    const raw: unknown = JSON.parse(before);
    if (!isRecord(raw)) throw new Error('Manifest missing');
    await writeFile(
      join(getWorkspaceDir(PROJECT_ID), 'workspace.json'),
      JSON.stringify({ ...raw, owner: organization }),
    );
    await restart();
    const servers = async (): Promise<string[] | undefined> =>
      (
        await readWorkspaceConfig(PROJECT_ID)
      ).defaultPluginSelections?.mcpServerRefs?.map(({ serverId }) => serverId);
    expect(await servers()).toEqual(['notion']);

    await writeFile(
      join(getWorkspaceDir(PROJECT_ID), 'workspace.json'),
      before,
    );
    expect(await servers()).toEqual([SERVER, 'notion']);
    await expect(move(organization)).resolves.toBe('written');
    expect(await servers()).toEqual(['notion']);
    expect(await manifest()).not.toContain(SERVER);
  });

  it('reaches a project that was converted, moved back or rejoined, never one cut off from its organization', async () => {
    const layer = jest
      .spyOn(organizationCapabilities, 'organizationLayerForWorkspace')
      .mockResolvedValue(sharing());
    const become = async (ownership: WorkspaceOwnership): Promise<void> => {
      await expect(
        updateWorkspaceOwnership(PROJECT_ID, () => ownership),
      ).resolves.toBe('written');
    };
    const ownershipTransfer = {
      version: 1 as const,
      previousOwner: { type: 'personal' as const },
      organizationId: ORGANIZATION,
      projectId: organizationOwner.projectId,
      convertedAt: CURRENT_AT,
    };
    const both = [claim('default'), claim('acct-b', `org:${ORGANIZATION}`)];
    await read(both);
    expect(await defaults()).toEqual(['default']);

    // Converted: the Personal account goes at once, the organization's comes.
    await become({ owner: organizationOwner, ownershipTransfer });
    expect(await defaults()).toEqual([]);
    await read(both);
    expect(await defaults()).toEqual(['acct-b']);

    // Moved back, which keeps the record of the conversion.
    const movedBack = { ...ownershipTransfer, movedBackAt: CURRENT_AT };
    await become({ owner: undefined, ownershipTransfer: movedBack });
    expect(await defaults()).toEqual([]);
    await read(both);
    expect(await defaults()).toEqual(['default']);

    // Cut off from its organization: it only looks Personal.
    await become({ owner: organizationOwner, ownershipTransfer });
    const detachedOwner = {
      version: 1 as const,
      owner: organizationOwner,
      reason: 'organization-access-lost' as const,
      detachedAt: CURRENT_AT,
    };
    await become({ owner: undefined, ownershipTransfer, detachedOwner });
    await expect(read(both)).resolves.toEqual({ changed: [], failed: [] });
    expect(await defaults()).toEqual([]);
    expect(await manifest()).not.toContain('mcpScopeFills');

    // Back in the organization, with the record of the cut still there.
    await become({ owner: organizationOwner, ownershipTransfer });
    expect(await manifest()).toContain('detachedOwner');
    await read(both);
    expect(await defaults()).toEqual(['acct-b']);

    // Moved back by the person since: Personal again, and not cut off.
    const since = { ...ownershipTransfer, movedBackAt: LATER_AT };
    await become({ owner: undefined, ownershipTransfer: since });
    await read(both);
    expect(await defaults()).toEqual(['default']);

    // Cut off once more, after that.
    await become({ owner: organizationOwner, ownershipTransfer: since });
    await become({
      owner: undefined,
      ownershipTransfer: since,
      detachedOwner: { ...detachedOwner, detachedAt: LATEST_AT },
    });
    await read(both);
    expect(await defaults()).toEqual([]);
    layer.mockRestore();
  });

  it('counts older chats that were never moved to current storage as shared, until they are', async () => {
    const legacy = async (
      projectId: string,
      path: string[],
      contents: unknown,
    ): Promise<void> => {
      const file = join(getWorkspaceDir(projectId), ...path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(contents));
    };
    const tabsFile = {
      version: 1,
      activeTabId: 'old',
      tabs: [tab('old', {})],
    };
    const history = (
      projectId: string,
      fields: Partial<PersistedChatTab>,
    ): StandaloneArchiveSnapshotFile => ({
      version: 1,
      projectId,
      chatId: 'old',
      archivedAt: CURRENT_AT,
      tab: tab('old', fields),
    });
    await project('open');
    await legacy('open', ['chats', 'task.json'], tabsFile);
    await project('archived');
    await legacy('archived', ['chat-archives', 'task.json'], {
      version: 1,
      archived: [],
    });
    await project('journal');
    await legacy('journal', ['chat-journals', 'task.jsonl'], {});
    await project('backup');
    await legacy('backup', ['chats', 'task.json.bak'], tabsFile);
    await project('history');
    await legacy(
      'history',
      ['chat-history', 'old', 'conversation.json'],
      history('history', {}),
    );
    // Archives already moved answer for themselves.
    await project('history-shared');
    await writeArchiveSnapshot(
      'history-shared',
      'old',
      history('history-shared', {
        sharedRun: {
          externalId: id(61),
          shareScope: 'organization',
          sharedAt: CURRENT_AT,
        },
      }),
    );
    await project('history-plain');
    await writeArchiveSnapshot(
      'history-plain',
      'old',
      history('history-plain', {}),
    );
    const waiting = ['open', 'archived', 'journal', 'backup', 'history'];
    const projects = [...waiting, 'history-shared', 'history-plain'];
    const choice = claim('default');
    await expect(read([choice], { projects })).resolves.toEqual({
      changed: ['history-plain'],
      failed: [],
    });
    for (const projectId of [...waiting, 'history-shared'])
      expect(await manifest(projectId)).not.toContain('mcpScopeFills');
    // Asking moves nothing.
    await expect(
      stat(join(getWorkspaceDir('open'), 'chats', 'task.json')),
    ).resolves.toBeDefined();
    await expect(
      stat(join(getWorkspaceDir('open'), 'chat-storage-manifests')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Opening the task moves its chats, and the next read fills the project,
    // also where the old file stays behind.
    await activeService?.getState({ projectId: 'open', worktreeId: 'task' });
    await activeService?.drain();
    await legacy('open', ['chats', 'task.json'], tabsFile);
    await expect(read([choice], { projects: ['open'] })).resolves.toMatchObject(
      { changed: ['open'] },
    );
  });

  it('follows a Canopy account switch and back, keeping what was turned off', async () => {
    await project('kept');
    await project('off');
    const projects = ['kept', 'off'];
    const first = claim('default');
    await read([first], { projects });
    await updateWorkspacePlugins({
      workspaceId: 'off',
      change: { kind: 'setDefaults', defaultPluginSelections: selections() },
      source: 'project_settings',
    });

    // Another person's account, whose own connection is `default` there too.
    const other = { accountId: 'person-2', connectionIds: [id(70)], projects };
    const theirs = { ...claim('default'), connectionId: id(70) };
    await read([], other);
    expect(await defaults('kept')).toEqual([]);
    await read([theirs], other);
    expect(await defaults('kept')).toEqual(['default']);
    expect(await defaults('off')).toEqual(['default']);
    await expect(read([theirs], other)).resolves.toMatchObject({ changed: [] });
    expect(await defaults('off')).toEqual(['default']);

    await read([first], { projects });
    expect(await defaults('kept')).toEqual(['default']);
    expect(await defaults('off')).toEqual([]);
  });

  it('takes a filled account out once its connection is removed', async () => {
    await read([claim('default')]);
    await read([], { connectionIds: [CONNECTIONS['acct-b']] });
    expect(await defaults()).toEqual([]);
    // The person's own `default` afterwards is theirs.
    await updateWorkspacePlugins({
      workspaceId: PROJECT_ID,
      change: {
        kind: 'setDefaults',
        defaultPluginSelections: selections('default'),
      },
      source: 'project_settings',
    });
    await read([], { connectionIds: [CONNECTIONS['acct-b']] });
    expect(await defaults()).toEqual(['default']);
  });

  it('keeps the fill through a save that does not know it', async () => {
    const stale = await readWorkspaceConfig(PROJECT_ID);
    const choice = claim('default');
    await read([choice]);
    await updateWorkspaceConfig(PROJECT_ID, (config) => {
      Object.assign(config, { ...stale, mcpScopeFills: undefined });
      config.defaultPluginSelections = selections('default');
    });
    await expect(read([choice])).resolves.toMatchObject({ changed: [] });
    await read([claim('acct-b')]);
    expect(await defaults()).toEqual(['acct-b']);
  });

  it('refuses a picker save split against the defaults a fill replaced, answering the filled ones (CAN-9977)', async () => {
    const target = { projectId: PROJECT_ID, worktreeId: 'chats' };
    await read([claim('default')]);
    const shown = selections('default');
    await expect(
      projectDefaultsChangedSince({ ...target, basedOnProjectDefaults: shown }),
    ).resolves.toBeNull();
    // The fill moves the project while the picker is open.
    await read([claim('acct-b')]);
    expect(await defaults()).toEqual(['acct-b']);
    await expect(
      projectDefaultsChangedSince({ ...target, basedOnProjectDefaults: shown }),
    ).resolves.toMatchObject({ mcpServerRefs: refs('acct-b') });
    // A standalone chat is checked against its cowork workspace.
    await expect(
      projectDefaultsChangedSince({
        projectId: STANDALONE_CHAT_PROJECT_ID,
        worktreeId: PROJECT_ID,
        basedOnProjectDefaults: shown,
      }),
    ).resolves.toMatchObject({ mcpServerRefs: refs('acct-b') });
    // Split again against what main answered, the save passes; a save that
    // names no layer is not checked.
    await expect(
      projectDefaultsChangedSince({
        ...target,
        basedOnProjectDefaults: selections('acct-b'),
      }),
    ).resolves.toBeNull();
    await expect(projectDefaultsChangedSince(target)).resolves.toBeNull();
  });

  it('leaves a project holding a shared run alone, with no record', async () => {
    await project('chat-shared');
    await project('archived-shared');
    await project('plain');
    const shared = tab('shared', {
      sharedRun: {
        externalId: id(61),
        shareScope: 'organization',
        sharedAt: CURRENT_AT,
      },
    });
    await seed([shared], [], { projectId: 'chat-shared', worktreeId: 'task' });
    await seed([tab('open', {})], [shared], {
      projectId: 'archived-shared',
      worktreeId: 'task',
    });
    await activeService?.drain();
    const projects = ['chat-shared', 'archived-shared'];
    await expect(
      read([claim('default')], { projects: ['plain'] }),
    ).resolves.toMatchObject({ changed: ['plain'] });
    await expect(read([claim('default')], { projects })).resolves.toEqual({
      changed: [],
      failed: [],
    });
    for (const projectId of projects)
      expect(await manifest(projectId)).not.toContain('mcpScopeFills');
  });

  it('never changes the accounts of a chat that made its own choice', async () => {
    const off = (configId: string): Partial<PersistedChatTab> => ({
      disabledGlobalPluginSelections: { mcpServerRefs: refs(configId) },
    });
    const picked = (...configIds: string[]): Partial<PersistedChatTab> => ({
      pluginSelections: selections(...configIds),
    });
    const older = { inheritedPluginDefaultsVersion: undefined };
    await seed(
      [
        tab('none', {}),
        tab('picked', picked('acct-b')),
        tab('picked-two', picked('default', 'acct-b')),
        tab('picked-deleted', picked('acct-x')),
        tab('off-deleted', off('acct-x')),
        tab('older-picked', { ...picked('acct-b'), ...older }),
        tab('older-none', older),
      ],
      [
        tab('archived-picked', picked('acct-b')),
        tab('archived-off', off('acct-x')),
        tab('archived-none', {}),
      ],
    );
    const own = {
      picked: 'acct-b',
      'picked-two': 'acct-b + default',
      'picked-deleted': 'acct-x',
      'off-deleted': '',
      'older-picked': 'acct-b',
      'archived-picked': 'acct-b',
      'archived-off': '',
    };
    const following = (account: string): Record<string, string> => ({
      none: account,
      'older-none': account,
      'archived-none': account,
    });
    expect(await runs()).toEqual({ ...own, ...following('') });
    await expect(read([claim('default')])).resolves.toMatchObject({
      failed: [],
    });
    expect(await runs()).toEqual({ ...own, ...following('default') });

    // Turned off after the fill: stays off through a switch and a refill.
    await activeService?.updateCompatibilityTab(scope, 'none', (chat) => ({
      ...chat,
      ...off('default'),
    }));
    // An older chat that arrived since, with a turn-off and no account.
    await activeService?.updateCompatibilityTabs(scope, (file) => ({
      ...file,
      tabs: [...file.tabs, tab('older-late', { ...off('acct-x'), ...older })],
    }));
    const later = { ...own, none: '', 'older-late': '' };
    const still = (account: string): Record<string, string> => ({
      ...following(account),
      ...later,
    });
    await read([claim('acct-c')]);
    expect(await runs()).toEqual(still('acct-c'));
    await read([], { connectionIds: [CONNECTIONS.default] });
    expect(await runs()).toEqual(still(''));
    await read([claim('acct-b')]);
    expect(await runs()).toEqual(still('acct-b'));

    const archives = await activeService?.getCompatibilityArchives(scope, {
      chatIds: ['archived-picked', 'archived-off', 'archived-none'],
      fullTranscript: true,
    });
    for (const { tab: chat } of archives?.archived ?? [])
      expect(chat.messages).toEqual([
        expect.objectContaining({
          blocks: [{ type: 'text', text: `words of ${chat.id}` }],
        }),
      ]);
  });

  it('keeps a global default for a chat that chose, and lets the rest follow', async () => {
    await updatePreferencesFile(() => ({
      globalPluginSelections: selections('acct-c'),
    }));
    const off = { mcpServerRefs: refs('acct-x') };
    await seed([
      tab('none', {}),
      tab('chose', { disabledGlobalPluginSelections: off }),
    ]);
    const global = selections('acct-c');
    expect(await runs(global)).toEqual({ none: 'acct-c', chose: 'acct-c' });
    await read([claim('default')]);
    expect(await runs(global)).toEqual({ none: 'default', chose: 'acct-c' });
  });

  it("leaves an organization's project alone while its shared connections are unknown, and keeps one it shares", async () => {
    const owner = organizationOwner;
    await project(PROJECT_ID, { owner });
    const theirs = claim('default', `org:${ORGANIZATION}`);
    await expect(read([theirs])).resolves.toEqual({ changed: [], failed: [] });
    const layer = jest.spyOn(
      organizationCapabilities,
      'organizationLayerForWorkspace',
    );
    // A Personal choice is not this project's, so nothing is even asked.
    await expect(read([claim('default')])).resolves.toMatchObject({
      changed: [],
    });
    expect(layer).not.toHaveBeenCalled();
    layer.mockResolvedValue(sharing(SERVER));
    await expect(read([theirs])).resolves.toMatchObject({
      changed: [PROJECT_ID],
    });
    expect(await defaults()).toEqual([]);
    await project('unshared', { owner });
    layer.mockResolvedValue(sharing('notion'));
    await read([theirs], { projects: ['unshared'] });
    expect(await defaults('unshared')).toEqual(['default']);
    layer.mockRestore();
  });

  it('leaves the project alone when its chats cannot be kept, and fills it later', async () => {
    await seed([
      tab('off', {
        disabledGlobalPluginSelections: { mcpServerRefs: refs('acct-x') },
      }),
    ]);
    const choice = claim('default');
    const service = activeService;
    if (!service) throw new Error('Service missing');
    const failure = jest.spyOn(service, 'updateChatsMetadata');
    // A read that is no longer current never touches a chat.
    let checks = 0;
    await expect(
      read([choice], {
        validateCurrent: () =>
          (checks += 1) > 1
            ? Promise.reject(new Error('a newer read'))
            : Promise.resolve(),
      }),
    ).rejects.toThrow('a newer read');
    expect(failure).not.toHaveBeenCalled();
    failure.mockRejectedValueOnce(new Error('disk full'));
    await expect(read([choice])).resolves.toEqual({
      changed: [],
      failed: [PROJECT_ID],
    });
    failure.mockRestore();
    expect(await defaults()).toEqual([]);
    expect(await manifest()).not.toContain('mcpScopeFills');
    await read([choice]);
    expect(await defaults()).toEqual(['default']);
    expect(await runs()).toEqual({ off: '' });
  });

  it('never gives an automation an account a fill added, and gives it one added by hand (CAN-10104)', async () => {
    const own = { serverId: 'notion', configId: 'default' };
    const setDefaults = (
      ...mcpServerRefs: { serverId: string; configId: string }[]
    ): ReturnType<typeof updateWorkspacePlugins> =>
      updateWorkspacePlugins({
        workspaceId: PROJECT_ID,
        change: {
          kind: 'setDefaults',
          defaultPluginSelections: { ...selections(), mcpServerRefs },
        },
        source: 'project_settings',
      });
    await setDefaults(own);
    const target = (unattended: boolean): ChatPluginOverlayTarget => ({
      projectId: PROJECT_ID,
      worktreeId: 'chats',
      chatId: 'run',
      ...(unattended ? { accountResolution: 'unattended' as const } : {}),
    });
    const names = (picked: ChatTabPluginSelections | undefined): string[] =>
      (picked?.mcpServerRefs ?? [])
        .map(({ serverId, configId }) => `${serverId}:${configId}`)
        .sort();
    /** What a turn's session loads, and what an automation's checks read. */
    const turn = async (unattended: boolean): Promise<string[][]> => [
      names(
        (
          await resolveEffectiveChatPluginContext(
            undefined,
            target(unattended),
            {
              chatTombstones: {},
              inheritsProjectDefaults: true,
            },
          )
        ).selections,
      ),
      names(
        await resolveBackgroundChatPluginSelections(
          selections(),
          target(unattended),
        ),
      ),
      // The automation's own preflight and authorization reads.
      names(
        unattended
          ? await readAutomationProjectDefaults(PROJECT_ID)
          : (await readWorkspaceConfig(PROJECT_ID)).defaultPluginSelections,
      ),
    ];
    const all = (refs: string[]): string[][] => [refs, refs, refs];

    // A run that starts before the fill and goes on after it.
    expect(await turn(true)).toEqual(all(['notion:default']));
    const before = getProjectPluginDefaultsRevision(PROJECT_ID);
    await read([claim('default')]);
    expect(await defaults()).toEqual(['default', 'default']);
    expect(getProjectPluginDefaultsRevision(PROJECT_ID)).toBeGreaterThan(
      before,
    );
    expect(await turn(true)).toEqual(all(['notion:default']));
    expect(await turn(false)).toEqual(
      all([`${SERVER}:default`, 'notion:default']),
    );
    await restart();
    expect(await turn(true)).toEqual(all(['notion:default']));

    // Another account of the connector, added by hand, is the person's own.
    await setDefaults(own, ...refs('default', 'acct-b'));
    expect(await turn(true)).toEqual(
      all([`${SERVER}:acct-b`, 'notion:default']),
    );
    await read([claim('acct-c')]);
    expect(await turn(true)).toEqual(
      all([`${SERVER}:acct-b`, 'notion:default']),
    );
    expect(await turn(false)).toEqual(
      all([`${SERVER}:acct-b`, `${SERVER}:default`, 'notion:default']),
    );
    await restart();
    expect(await turn(true)).toEqual(
      all([`${SERVER}:acct-b`, 'notion:default']),
    );

    // A record that stops calling the account filled hands it over at once.
    const marked = getProjectPluginDefaultsRevision(PROJECT_ID);
    await updateWorkspaceConfig(
      PROJECT_ID,
      (config) => {
        const fill = config.mcpScopeFills?.['person-1']?.[SERVER];
        if (!fill) throw new Error('Fill missing');
        config.mcpScopeFills = {
          'person-1': { [SERVER]: { ...fill, filled: null } },
        };
      },
      { commitAgainstRead: true },
    );
    expect(getProjectPluginDefaultsRevision(PROJECT_ID)).toBeGreaterThan(
      marked,
    );
    expect(await turn(true)).toEqual(
      all([`${SERVER}:acct-b`, `${SERVER}:default`, 'notion:default']),
    );
  });
  describe('from each account list', () => {
    let signedIn: canopyCloud.CanopyCloudCredentialContext;
    const person = (
      accountId: string,
      apiKey = `key-${accountId}`,
    ): canopyCloud.CanopyCloudCredentialContext => ({
      baseUrl: 'https://cloud.test',
      apiKey,
      account: {
        id: accountId,
        name: accountId,
        email: `${accountId}@example.test`,
        role: 'DEVELOPER',
      },
    });
    const listed = Object.values(CONNECTIONS).map((connectionId) => ({
      id: connectionId,
    }));
    /** What one fetch of the list hands the runner. */
    const fetched = (
      claimed: readonly McpScopeClaim[],
      options: {
        accountId?: string;
        rows?: { id: string }[];
        /** Every stored claim, whatever its account's state; none from an older cloud. */
        stored?: readonly (McpScopeClaim & { usable: boolean })[];
      } = {},
    ): ReturnType<typeof accountMcpConnections.mcpScopeAccountsSnapshot> =>
      accountMcpConnections.mcpScopeAccountsSnapshot(
        {
          scopeAccounts: {
            accountId: options.accountId ?? signedIn.account?.id,
            claims: claimed,
            ...(options.stored ? { storedClaims: options.stored } : {}),
          },
        },
        signedIn,
        options.rows ?? listed,
      );
    /**
     * Each fetch of the account list hands the runner what `listing` returns
     * then, as main's fetch does.
     */
    const serveLists = (
      listing: () => ReturnType<typeof fetched>,
    ): jest.SpyInstance =>
      jest
        .spyOn(accountMcpConnections, 'listAccountMcpConnections')
        .mockImplementation(async () => {
          await mcpScopeAccountsRead(listing());
          return [];
        });
    let reloads: jest.SpyInstance;
    const reloaded = (): string[] =>
      reloads.mock.calls
        .filter(
          ([channel]) => channel === IPC_CHANNELS.workspaceWorktreesUpdated,
        )
        .map(
          ([, event]: [string, { workspaceId: string }]) => event.workspaceId,
        )
        .sort();

    beforeEach(async () => {
      signedIn = person('person-1');
      jest
        .spyOn(canopyCloud, 'resolveCanopyCloudCredentialContext')
        .mockImplementation(() => Promise.resolve(signedIn));
      reloads = jest.spyOn(windowSend, 'sendToAllWindows');
      jest
        .mocked(prepareScopeExclusionsInDaemon)
        .mockReset()
        .mockImplementation(
          async ({ projectIds, scopeKey, serverKey, claimId }, accountId) => ({
            projects: await Promise.all(
              projectIds.map(async (projectId) => {
                const previous = (await readWorkspaceConfig(projectId))
                  .mcpScopeFills?.[accountId]?.[serverKey];
                return {
                  projectId,
                  previous,
                  stamp: {
                    claimId,
                    scopeKey,
                    filled: previous?.filled ?? null,
                  },
                };
              }),
            ),
          }),
        );
      // Nothing carries over from another test's list.
      await mcpScopeAccountsRead(null);
      reloads.mockClear();
    });
    afterEach(async () => {
      // What a write queued ends before this test's data folder goes.
      await mcpScopeAccountsRead(null);
      jest.restoreAllMocks();
    });

    it('gives nothing for an older server, an unknown account or another one', () => {
      const claims = [claim('default')];
      expect(
        accountMcpConnections.mcpScopeAccountsSnapshot({}, signedIn, listed),
      ).toBeNull();
      expect(
        accountMcpConnections.mcpScopeAccountsSnapshot(
          { scopeAccounts: { accountId: 'person-1', claims: 'all' } },
          signedIn,
          listed,
        ),
      ).toBeNull();
      expect(
        accountMcpConnections.mcpScopeAccountsSnapshot(
          { scopeAccounts: { accountId: 'person-1', claims } },
          { ...signedIn, account: undefined },
          listed,
        ),
      ).toBeNull();
      expect(fetched(claims, { accountId: 'person-2' })).toBeNull();
      expect(fetched(claims)).toMatchObject({
        accountId: 'person-1',
        claims,
        connectionIds: Object.values(CONNECTIONS),
      });
    });

    it('fills every project once per list content, and reloads each it changed', async () => {
      await project('two');
      const first = claim('default');
      await mcpScopeAccountsRead(fetched([first]));
      expect(await defaults()).toEqual(['default']);
      expect(await defaults('two')).toEqual(['default']);
      expect(reloaded()).toEqual([PROJECT_ID, 'two'].sort());

      // The same content, in another order, is not walked again.
      reloads.mockClear();
      await project('unseen');
      await mcpScopeAccountsRead(
        fetched([first], { rows: [...listed].reverse() }),
      );
      expect(await defaults('unseen')).toEqual([]);
      expect(reloaded()).toEqual([]);

      // Another choice is.
      await mcpScopeAccountsRead(fetched([claim('acct-b')]));
      expect(await defaults('unseen')).toEqual(['acct-b']);
      expect(await defaults()).toEqual(['acct-b']);

      // An older server's list leaves every project as it is.
      reloads.mockClear();
      await mcpScopeAccountsRead(null);
      expect(await defaults()).toEqual(['acct-b']);
      expect(reloaded()).toEqual([]);
    });

    it('stops when the account changes mid-walk, and reloads only what landed', async () => {
      await project('two');
      reloads.mockImplementation(() => {
        signedIn = person('person-2');
      });
      await mcpScopeAccountsRead(fetched([claim('default')]));
      const landed = reloaded();
      expect(landed).toHaveLength(1);
      const untouched = [PROJECT_ID, 'two'].filter(
        (projectId) => !landed.includes(projectId),
      );
      expect(await defaults(landed[0])).toEqual(['default']);
      expect(await defaults(untouched[0])).toEqual([]);
    });

    it('retries a project that failed alone, at the next list', async () => {
      await seed([
        tab('off', {
          disabledGlobalPluginSelections: { mcpServerRefs: refs('acct-x') },
        }),
      ]);
      await project('two');
      const service = activeService;
      if (!service) throw new Error('Service missing');
      const failure = jest
        .spyOn(service, 'updateChatsMetadata')
        .mockRejectedValueOnce(new Error('disk full'));
      const choice = claim('default');
      await mcpScopeAccountsRead(fetched([choice]));
      expect(await defaults()).toEqual([]);
      expect(await defaults('two')).toEqual(['default']);
      failure.mockRestore();

      // A walk would fill this one too; the retry doesn't.
      await project('quiet');
      reloads.mockClear();
      await mcpScopeAccountsRead(fetched([choice]));
      expect(await defaults()).toEqual(['default']);
      expect(await defaults('quiet')).toEqual([]);
      expect(reloaded()).toEqual([PROJECT_ID]);
    });

    it('ends with the newest list after a walk cut off by it, even content walked before', async () => {
      await project('two');
      const first = [claim('default')];
      await mcpScopeAccountsRead(fetched(first));
      let interrupted = false;
      reloads.mockImplementation(() => {
        if (interrupted) return;
        interrupted = true;
        void mcpScopeAccountsRead(fetched(first));
      });
      await mcpScopeAccountsRead(fetched([claim('acct-b')]));
      await mcpScopeAccountsRead(fetched(first));
      expect(interrupted).toBe(true);
      expect(await defaults()).toEqual(['default']);
      expect(await defaults('two')).toEqual(['default']);
    });

    it('reads the list again first when it is over a minute old, and not without claims', async () => {
      let now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const choice = claim('default');
      const list = jest
        .spyOn(accountMcpConnections, 'listAccountMcpConnections')
        .mockImplementation(() => {
          // As the list hands each fetch on: without waiting for the runner.
          void mcpScopeAccountsRead(fetched([choice]));
          return Promise.resolve([]);
        });
      await mcpScopeAccountsRead(fetched([choice]));
      await project('stale');
      now += 61_000;
      await updateWorkspaceConfig('stale', (config) => {
        config.alwaysShow = true;
      });
      await mcpScopeAccountsRead(fetched([choice]));
      expect(list).toHaveBeenCalledTimes(1);
      expect(await defaults('stale')).toEqual(['default']);

      list.mockClear();
      await mcpScopeAccountsRead(fetched([]));
      await project('idle');
      now += 61_000;
      await updateWorkspaceConfig('idle', (config) => {
        config.alwaysShow = true;
      });
      await mcpScopeAccountsRead(fetched([]));
      expect(list).not.toHaveBeenCalled();
    });

    it("fills a project announced during a returning chat's save only after the save", async () => {
      const choice = claim('default');
      await mcpScopeAccountsRead(fetched([choice]));
      await project('back');
      let during: string[] = [];
      await saveReturningChats('back', undefined, async () => {
        // Announced from inside the lock-free step: the fill waits for it.
        projectPluginDefaultsWritten({
          configPath: join(getWorkspaceDir('back'), 'workspace.json'),
          workspaceId: 'back',
          layerChanged: false,
        });
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setImmediate(resolve));
        during = await defaults('back');
      });
      await mcpScopeAccountsRead(fetched([choice]));
      expect(during).toEqual([]);
      expect(await defaults('back')).toEqual(['default']);
    });

    // What mcp-servers:exclude-scope-claim-projects runs (CAN-8553).
    it('leaves out the projects a save names before its claim, holding other claims back until it is listed or refused (CAN-8553)', async () => {
      const stored = async (projectId = PROJECT_ID): Promise<unknown> =>
        (await readWorkspaceConfig(projectId)).mcpScopeFills?.['person-1']?.[
          SERVER
        ];
      let listedClaims: McpScopeClaim[] = [];
      serveLists(() => fetched(listedClaims));
      const leaveOut = (
        claimId: string,
        projects: { projectId: string; storedFill: unknown }[],
        accountId = 'person-1',
      ): Promise<void> =>
        excludeMcpScopeClaimProjects({
          accountId,
          scopeKey: 'personal',
          serverKey: SERVER,
          claimId,
          expectedClaimId: listedClaims[0]?.claimId ?? null,
          projects,
        });
      // Another account is used in all projects, and the project took it.
      const old = claim('acct-b');
      listedClaims = [old];
      await mcpScopeAccountsRead(fetched([old]));
      expect(await defaults()).toEqual(['acct-b']);
      // A save replacing it leaves the project out. The record's own write
      // starts a fill of the old claim, which must not answer it again.
      const next = claim('default');
      await leaveOut(next.claimId, [
        { projectId: PROJECT_ID, storedFill: await stored() },
      ]);
      await mcpScopeAccountsRead(fetched([old]));
      expect(await stored()).toMatchObject({ claimId: next.claimId });
      // The claim is listed: the project keeps its account.
      listedClaims = [next];
      await mcpScopeAccountsRead(fetched([next]));
      expect(await defaults()).toEqual(['acct-b']);
      expect(await stored()).toMatchObject({ claimId: next.claimId });

      // A record read before a fill moved it is refused, and so is another
      // signed-in account; neither leaves anything behind.
      await project('two');
      const third = claim('acct-c');
      await expect(
        leaveOut(third.claimId, [
          { projectId: 'two', storedFill: { claimId: old.claimId } },
        ]),
      ).rejects.toThrow('A project changed');
      signedIn = person('person-2');
      await expect(
        leaveOut(third.claimId, [{ projectId: 'two', storedFill: undefined }]),
      ).rejects.toThrow('another account');
      signedIn = person('person-1');
      expect(await stored('two')).toBeUndefined();

      // A save whose claim is refused: until it says so, the listed claim
      // doesn't reach the project it left out; then it does.
      await leaveOut(third.claimId, [
        { projectId: 'two', storedFill: undefined },
      ]);
      await mcpScopeAccountsRead(fetched([next]));
      expect(await stored('two')).toMatchObject({ claimId: third.claimId });
      releaseMcpScopeClaimHold({
        scopeKey: 'personal',
        serverKey: SERVER,
        claimId: third.claimId,
      });
      await mcpScopeAccountsRead(fetched([next]));
      expect(await stored('two')).toEqual({
        claimId: next.claimId,
        scopeKey: 'personal',
        filled: null,
      });
      expect(await defaults('two')).toEqual([]);
    });

    // What mcp-servers:read-scope-projects runs (CAN-8553).
    it("reads a scope's stored claim whatever its account's state, so a save names the claim it replaces (CAN-8553)", async () => {
      const stored = async (): Promise<unknown> =>
        (await readWorkspaceConfig(PROJECT_ID)).mcpScopeFills?.['person-1']?.[
          SERVER
        ];
      // The scope's claim names an account since disconnected or turned off:
      // the list doesn't fill from it, yet it is still stored.
      const old = claim('acct-b');
      let listing = fetched([], { stored: [{ ...old, usable: false }] });
      serveLists(() => listing);
      const request = {
        serverKey: SERVER,
        scopeKey: 'personal',
        projectIds: [PROJECT_ID],
        fresh: true,
      };
      jest.mocked(readScopeProjectsInDaemon).mockResolvedValue({
        projects: [{ projectId: PROJECT_ID, otherChoice: false }],
      });
      const read = await readMcpScopeProjects(request);
      expect(readScopeProjectsInDaemon).toHaveBeenCalledWith(
        {
          serverKey: SERVER,
          scopeKey: 'personal',
          projectIds: [PROJECT_ID],
        },
        'person-1',
      );
      expect(read?.claim).toEqual({ ...old, usable: false });
      expect(await defaults()).toEqual([]);

      // A save of All projects names it, and leaves the project out first;
      // one that names no claim is refused before anything is written.
      const next = claim('default');
      const leftOut = {
        accountId: 'person-1',
        scopeKey: 'personal',
        serverKey: SERVER,
        claimId: next.claimId,
        projects: [
          { projectId: PROJECT_ID, storedFill: read?.projects[0]?.storedFill },
        ],
      };
      await expect(
        excludeMcpScopeClaimProjects({ ...leftOut, expectedClaimId: null }),
      ).rejects.toThrow('changed');
      expect(await stored()).toBeUndefined();
      expect(prepareScopeExclusionsInDaemon).not.toHaveBeenCalled();
      const save = { ...leftOut, expectedClaimId: old.claimId };
      jest
        .mocked(prepareScopeExclusionsInDaemon)
        .mockRejectedValueOnce(new Error('offline'));
      await expect(excludeMcpScopeClaimProjects(save)).rejects.toThrow(
        'offline',
      );
      expect(await stored()).toBeUndefined();
      jest.mocked(prepareScopeExclusionsInDaemon).mockResolvedValueOnce({
        projects: [
          {
            projectId: PROJECT_ID,
            previous: {
              claimId: old.claimId,
              scopeKey: 'personal',
              filled: null,
            },
            stamp: {
              claimId: next.claimId,
              scopeKey: 'personal',
              filled: null,
            },
          },
        ],
      });
      await expect(excludeMcpScopeClaimProjects(save)).rejects.toThrow(
        'A project changed',
      );
      expect(await stored()).toBeUndefined();
      await excludeMcpScopeClaimProjects(save);
      expect(prepareScopeExclusionsInDaemon).toHaveBeenLastCalledWith(
        {
          serverKey: SERVER,
          scopeKey: 'personal',
          projectIds: [PROJECT_ID],
          claimId: next.claimId,
        },
        'person-1',
      );
      expect(await stored()).toMatchObject({ claimId: next.claimId });

      // An older cloud lists no stored claims: the listed one is the scope's.
      listing = fetched([old]);
      expect((await readMcpScopeProjects(request))?.claim).toEqual({
        ...old,
        usable: true,
      });
    });

    it('fills a project written later on its own', async () => {
      const choice = claim('default');
      await mcpScopeAccountsRead(fetched([choice]));
      await project('later');
      reloads.mockClear();
      await updateWorkspaceConfig('later', (config) => {
        config.alwaysShow = true;
      });
      // Queued behind the write's own fill.
      await mcpScopeAccountsRead(fetched([choice]));
      expect(await defaults('later')).toEqual(['default']);
      expect(reloaded()).toEqual(['later']);
    });

    it('hands on only the newest account list, never one a change made stale', async () => {
      const listener = jest.fn();
      accountMcpConnections.subscribeMcpScopeAccounts(listener);
      jest
        .spyOn(canopyCloud, 'assertCanopyCloudCapability')
        .mockResolvedValue(undefined);
      const answers: ((payload: unknown) => void)[] = [];
      jest.spyOn(canopyCloud, 'requestCanopyCloudJson').mockImplementation(
        () =>
          new Promise((resolve) => {
            answers.push(resolve);
          }),
      );
      const page = (claimed: McpScopeClaim[]): unknown => ({
        connections: [],
        scopeAccounts: { accountId: 'person-1', claims: claimed },
      });
      try {
        accountMcpConnections.invalidateAccountMcpConnections();
        const older = accountMcpConnections.listAccountMcpConnections();
        await new Promise((resolve) => setImmediate(resolve));
        // A claim ends meanwhile, and the list is read again.
        accountMcpConnections.invalidateAccountMcpConnections();
        const newer = accountMcpConnections.listAccountMcpConnections();
        await new Promise((resolve) => setImmediate(resolve));
        answers[1](page([]));
        await newer;
        answers[0](page([claim('default')]));
        await older;
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith(
          expect.objectContaining({ claims: [] }),
        );
      } finally {
        accountMcpConnections.subscribeMcpScopeAccounts(() => undefined);
        accountMcpConnections.invalidateAccountMcpConnections();
      }
    });
  });

  it('lets the main window, and only it, claim and end through the web core', () => {
    for (const method of [
      'core.integration.mcpAccount.claimScope',
      'core.integration.mcpAccount.releaseScope',
    ] as const) {
      expect(webCoreRelayAllows('main', 'instruction', method)).toBe(true);
      expect(webCoreRelayAllows('app-advisor', 'instruction', method)).toBe(
        false,
      );
      // Not a cloud chat: the cloud chats flag doesn't gate it.
      expect(webCoreRelayRefuseCall(method, () => false)).toBeNull();
      expect(WEB_CORE_RELAY_DEFINITIONS.instructions[method]).toBe(
        CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS[method],
      );
    }
  });

  // Slice 3b: a chat that comes back after a fill missed the fill's chat step.
  describe('chats that come back', () => {
    const off = (configId: string): Partial<PersistedChatTab> => ({
      disabledGlobalPluginSelections: { mcpServerRefs: refs(configId) },
    });
    const picked = (...configIds: string[]): Partial<PersistedChatTab> => ({
      pluginSelections: selections(...configIds),
    });
    const task = (id: string): ChatScopeKey => ({
      projectId: PROJECT_ID,
      worktreeId: id,
    });
    /** Archives the task holding the seeded chats, as deleting it does. */
    const archive = async (): Promise<void> => {
      await writeFile(
        getWorkspaceWorkEntriesFilePath(PROJECT_ID),
        JSON.stringify({
          version: 1,
          entries: [{ id: scope.worktreeId, createdAt: CURRENT_AT }],
        }),
      );
      await captureWorkEntryArchivedContainer({
        workspaceId: PROJECT_ID,
        entryId: scope.worktreeId,
        entryTitle: 'Archived task',
        entryCreatedAt: CURRENT_AT,
        retentionDays: 7,
      });
    };
    const restore = async (): Promise<ChatScopeKey> => {
      const restored = await restoreArchivedContainer(
        PROJECT_ID,
        scope.worktreeId,
      );
      if (restored.kind !== 'work-entry' || !restored.restoredEntryId)
        throw new Error('Not a task');
      return task(restored.restoredEntryId);
    };
    const containerFile = (): string =>
      getArchivedContainerManifestPath(PROJECT_ID, scope.worktreeId);
    beforeEach(async () => {
      await writeFile(
        join(getWorkspacesRootDir(), 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: PROJECT_ID,
              name: 'Chat project',
              type: 'cowork',
              color: '#38BDF8',
            },
          ],
        }),
      );
      await readAllSidebarItems();
    });
    const service = (): ChatStateService => {
      if (!activeService) throw new Error('Service missing');
      return activeService;
    };
    /** Starts a fill while `method` saves, and gives it time to win. */
    const fillDuring = (
      method: 'importStorageScope' | 'copyStorageChats',
      choice: McpScopeClaim,
    ): { settled: () => Promise<unknown> } => {
      let fill: Promise<unknown> | undefined;
      const target = service();
      const save = target[method].bind(target);
      jest
        .spyOn(target, method)
        .mockImplementationOnce(async (...args: unknown[]) => {
          // Another caller's fill, not part of this save.
          fill = outsideW5LockFreeStep(() => read([choice]));
          await Promise.race([
            fill,
            new Promise((resolve) => setTimeout(resolve, 250)),
          ]);
          await Reflect.apply(save, target, args);
        });
      return {
        settled: () => fill ?? Promise.reject(new Error('Nothing was saved')),
      };
    };

    it('keeps the accounts of chats restored after a first fill', async () => {
      await seed(
        [
          tab('none', {}),
          tab('picked', picked('acct-b')),
          tab('off', off('acct-x')),
        ],
        [tab('archived-off', off('acct-x')), tab('archived-none', {})],
      );
      await archive();
      await read([claim('default')]);
      expect(await runs(undefined, await restore())).toEqual({
        none: 'default',
        picked: 'acct-b',
        off: '',
        'archived-off': '',
        'archived-none': 'default',
      });
    });

    it('keeps the earlier account a restored chat ran beside its own choice', async () => {
      await read([claim('default')]);
      await seed([tab('none', {}), tab('chose', off('acct-x'))]);
      expect(await runs()).toEqual({ none: 'default', chose: 'default' });
      await archive();
      await read([claim('acct-b')]);
      expect(await runs(undefined, await restore())).toEqual({
        none: 'acct-b',
        chose: 'default',
      });
    });

    it('never takes another connection for the account a restored chat ran', async () => {
      await read([claim('default')]);
      await seed([tab('none', {}), tab('chose', off('acct-x'))]);
      await archive();
      // Removed and added again: the same ref, another account.
      await read([], { connectionIds: [] });
      const again = { ...claim('default'), connectionId: id(9) };
      await read([again], { connectionIds: [id(9)] });
      expect(await defaults()).toEqual(['default']);
      expect(await runs(undefined, await restore())).toEqual({
        none: 'default',
        chose: '',
      });
    });

    it('turns the filled account off for a chat whose older archive has no record', async () => {
      await seed([tab('none', {}), tab('off', off('acct-x'))]);
      await archive();
      const saved: unknown = JSON.parse(
        await readFile(containerFile(), 'utf8'),
      );
      if (!isRecord(saved)) throw new Error('Archive missing');
      delete saved.projectMcpServers;
      await writeFile(containerFile(), JSON.stringify(saved));
      await read([claim('default')]);
      expect(await runs(undefined, await restore())).toEqual({
        none: 'default',
        off: '',
      });
    });

    it('rolls back a restore whose commit fails, and restores again with the rule after a fill', async () => {
      await seed([tab('off', off('acct-x'))]);
      await archive();
      const fill = fillDuring('importStorageScope', claim('default'));
      const commitArchive = archivedContainers.commitArchivedContainer;
      let failed = false;
      // Only the restore's own commit, the one that saves `restoredTo`.
      const commit = jest
        .spyOn(archivedContainers, 'commitArchivedContainer')
        .mockImplementation((manifest) => {
          if (manifest.restoredTo && !failed) {
            failed = true;
            return Promise.reject(new Error('crashed before the commit'));
          }
          return commitArchive(manifest);
        });
      await expect(restore()).rejects.toThrow('crashed before the commit');
      commit.mockRestore();
      await fill.settled();
      expect(await defaults()).toEqual(['default']);
      expect(await runs(undefined, await restore())).toEqual({ off: '' });
    });

    it("saves an agent's branch and fork through the same step", async () => {
      const chose = tab('off', off('acct-x'));
      await seed([chose]);
      const before = await readMcpServersBefore(PROJECT_ID);
      await read([claim('default')]);
      const target = service();
      const copy = { ...chose, id: 'agent-branch', messages: [] };
      await saveReturningChats(PROJECT_ID, before, (keep) =>
        target.copyStorageChats(
          scope,
          task('agent-branch'),
          { version: 1, tabs: [keep(copy)], activeTabId: copy.id },
          { version: 1, archived: [] },
          { [copy.id]: chose.id },
          undefined,
          undefined,
          undefined,
          undefined,
          'fork',
        ),
      );
      expect(await runs(undefined, task('agent-branch'))).toEqual({
        'agent-branch': '',
      });
      const forked = await saveReturningChats(PROJECT_ID, before, (keep) =>
        service().command({
          schemaVersion: 1,
          commandId: 'agent-fork-command',
          projectId: PROJECT_ID,
          worktreeId: scope.worktreeId,
          command: {
            type: 'chat.fork_tab',
            sourceTabId: chose.id,
            targetTabId: 'agent-fork',
            destinationTab: keep({ ...chose, id: 'agent-fork', messages: [] }),
          },
        }),
      );
      expect(forked.outcome).toBe('applied');
      expect((await runs())['agent-fork']).toBe('');
    });

    it('refuses a lock taken while chats are saved, instead of waiting on itself', async () => {
      await seed([tab('off', off('acct-x'))]);
      await archive();
      const target = service();
      jest
        .spyOn(target, 'importStorageScope')
        .mockImplementationOnce(() =>
          updateWorkspaceConfig(PROJECT_ID, () => undefined),
        );
      await expect(restore()).rejects.toThrow("can't be taken while");
      expect(await runs(undefined, await restore())).toEqual({ off: '' });
    });

    it('lets a fill that waited for a restore keep the restored chats', async () => {
      await seed([tab('none', {}), tab('off', off('acct-x'))]);
      await archive();
      const fill = fillDuring('importStorageScope', claim('default'));
      const restored = await restore();
      await fill.settled();
      expect(await runs(undefined, restored)).toEqual({
        none: 'default',
        off: '',
      });
    });

    const branch = (
      destination: string,
      options: {
        chat?: PersistedChatTab;
        remoteCaller?: boolean;
        meanwhile?: () => Promise<unknown>;
      } = {},
    ): Promise<unknown> =>
      forkOpenWorktreeTabs(
        {
          projectId: PROJECT_ID,
          sourceWorktreeId: scope.worktreeId,
          destinationWorktreeId: destination,
          forkPanelLayout: false,
          ...(options.chat
            ? {
                selectedTab: {
                  sourceTabId: options.chat.id,
                  destinationTab: {
                    ...options.chat,
                    id: 'branched',
                    messages: [],
                  },
                },
                remoteCaller: options.remoteCaller,
              }
            : {}),
        },
        {
          nextId: () => 'branched',
          resolveCwd: () => getWorkspaceDir(PROJECT_ID),
          // Runs between the read of the source and the save.
          getCurrentBranch: async () => {
            await options.meanwhile?.();
            return 'main';
          },
        },
      );

    it('keeps the choice of a chat branched while a fill runs', async () => {
      const chose = tab('off', off('acct-x'));
      await seed([chose]);
      await branch('copied', { meanwhile: () => read([claim('default')]) });
      expect(await defaults()).toEqual(['default']);
      expect(await runs(undefined, task('copied'))).toEqual({ branched: '' });

      const fill = fillDuring('copyStorageChats', claim('acct-b'));
      await branch('waited');
      await fill.settled();
      expect(await defaults()).toEqual(['acct-b']);
      expect(await runs(undefined, task('waited'))).toEqual({ branched: '' });
    });

    it("takes a branch's choices from its source, not from a window's older copy", async () => {
      const chose = tab('off', off('acct-x'));
      await seed([chose]);
      await read([claim('default')]);
      await branch('window', { chat: chose });
      expect(await runs(undefined, task('window'))).toEqual({ branched: '' });
      // Another computer may choose picks, never bring back a turned off one.
      await branch('remote', {
        chat: { ...chose, ...picked('acct-b') },
        remoteCaller: true,
      });
      expect(await runs(undefined, task('remote'))).toEqual({
        branched: 'acct-b',
      });
    });

    it("keeps the choice of a chat resumed from a Chat project's older archive", async () => {
      for (const chat of [tab('old-off', off('acct-x')), tab('old-none', {})])
        await writeArchiveSnapshot(PROJECT_ID, chat.id, {
          version: 1,
          projectId: PROJECT_ID,
          chatId: chat.id,
          archivedAt: CURRENT_AT,
          tab: chat,
        });
      await seed([tab('starter', {})]);
      await read([claim('default')]);
      registerStandaloneChatHandlers();
      const resume = registeredHandler(
        IPC_CHANNELS.standaloneChatResumeArchive,
      );
      for (const [chatId, expected] of [
        ['old-off', ''],
        ['old-none', 'default'],
      ]) {
        const answer = await resume(undefined, {
          projectId: PROJECT_ID,
          chatId,
          mode: 'resume',
          destinationEntryId: scope.worktreeId,
        });
        const resumed =
          isRecord(answer) && isRecord(answer.tab) && answer.tab.id;
        if (typeof resumed !== 'string') throw new Error('Nothing resumed');
        expect((await runs())[resumed]).toBe(expected);
      }
    });

    it("leaves a Chat project's defaults alone unless its preset's plugins change", async () => {
      const preset = (configId: string): StandaloneProjectPreset => ({
        id: 'preset',
        name: 'Preset',
        pluginSelections: {
          ...selections(configId),
          mcpServerRefs: [{ serverId: 'notion', configId }],
        },
      });
      const save = (
        request: Omit<UpdateChatProjectRequest, 'projectId'>,
      ): Promise<void> =>
        updateCoworkWorkspace({ projectId: PROJECT_ID, ...request });
      const chosen = async (): Promise<string[]> =>
        (
          (await readWorkspaceConfig(PROJECT_ID)).defaultPluginSelections
            ?.mcpServerRefs ?? []
        ).map(({ serverId, configId }) => `${serverId}:${configId}`);
      await save({ presets: [preset('default')], defaultPresetId: 'preset' });
      expect(await chosen()).toEqual(['notion:default']);
      await read([claim('default')]);
      expect(await chosen()).toEqual(['notion:default', 'linear:default']);
      await save({ description: 'Only words' });
      expect(await chosen()).toEqual(['notion:default', 'linear:default']);
      // Sent again unchanged, beside an edit made by hand.
      await save({
        presets: [preset('default')],
        defaultPluginSelections: selections('acct-b'),
      });
      expect(await chosen()).toEqual(['linear:acct-b']);
      await save({ description: 'More words' });
      expect(await chosen()).toEqual(['linear:acct-b']);
      await save({ presets: [preset('acct-c')] });
      expect(await chosen()).toEqual(['notion:acct-c']);
    });

    /**
     * chat-project:update's explicit defaults (CAN-10263), decided by a daemon
     * that writes only them over the stored document, as setDefaults does.
     */
    const daemonDefaults = async (
      defaultPluginSelections: ChatTabPluginSelections,
    ): Promise<void> => {
      const preimages: unknown[] = [];
      const unregisterRoute = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              manifest: {
                has: (_kind: string, operation: string) =>
                  operation === 'core.workspace.plugins.update',
              },
              instruction: (async (
                _operation: string,
                params: { change: { defaultPluginSelections: unknown } },
                call: { metadata: { pluginDefaultsPreimage?: string } },
              ) => {
                const raw = await manifest();
                preimages.push(
                  call.metadata.pluginDefaultsPreimage ===
                    createHash('sha256').update(raw).digest('hex'),
                );
                const document: unknown = JSON.parse(raw);
                if (!isRecord(document)) throw new Error('Manifest missing');
                await writeFile(
                  join(getWorkspaceDir(PROJECT_ID), 'workspace.json'),
                  JSON.stringify({
                    ...document,
                    defaultPluginSelections:
                      params.change.defaultPluginSelections,
                  }),
                );
                return { workspaceId: PROJECT_ID, written: true };
              }) as never,
            } as never),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await projectedWorkspaceGuardedCommands({
          dispatcher: {
            instruction: () => Promise.reject(new Error('Decided in process.')),
          } as never,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:1',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: [],
          },
        }).admitCoworkDefaultPlugins({
          workspaceId: PROJECT_ID,
          defaultPluginSelections,
        })();
      } finally {
        unregisterRoute();
      }
      expect(preimages).toEqual([true]);
    };

    // CAN-10263: chat-project:update's explicit defaults are decided by the
    // daemon. Main normalizes the chats once, against the defaults the save
    // replaces, so every chat keeps the accounts the in-process save left.
    it("keeps each chat's accounts when the daemon saves a Chat project's explicit defaults", async () => {
      // Older chats, which still inherit the defaults being replaced.
      const older = { inheritedPluginDefaultsVersion: undefined };
      const chats = [
        tab('inherits', {}),
        tab('older', older),
        tab('older-turned-off', { ...older, ...off('default') }),
        tab('chose', picked('acct-c')),
      ];
      await seed(chats);
      await read([claim('default')]);
      const filled = await manifest();
      await updateCoworkWorkspace({
        projectId: PROJECT_ID,
        defaultPluginSelections: selections('acct-b'),
      });
      const inProcess = { defaults: await defaults(), runs: await runs() };

      await writeFile(
        join(getWorkspaceDir(PROJECT_ID), 'workspace.json'),
        filled,
      );
      await seed(chats);
      expect(await runs()).not.toEqual(inProcess.runs);
      await daemonDefaults(selections('acct-b'));
      expect({ defaults: await defaults(), runs: await runs() }).toEqual(
        inProcess,
      );
    });

    // CAN-10263's stored difference: the daemon writes only the defaults, so
    // another scope's fill stays stored until main next writes the manifest,
    // where the in-process save pruned it. Reads drop it, so the defaults read
    // the same, and main resolves a legacy account ref the same for both.
    it("keeps another scope's fill stored when the daemon saves a Chat project's explicit defaults, with the same defaults read", async () => {
      mockAccountMcpConnections = Object.entries(CONNECTIONS).map(
        ([configId, connectionId]) => ({
          id: connectionId,
          serverKey: SERVER,
          configId,
          displayName: configId,
          status: 'CONNECTED',
          routeId: connectionId,
          enabledTools: null,
          kind: 'CURATED',
        }),
      );
      await read([claim('default')]);
      const personal: unknown = JSON.parse(await manifest());
      if (!isRecord(personal) || !isRecord(personal.mcpScopeFills))
        throw new Error('Fill missing');
      // The same fill, made while the project was an organization's.
      const foreignFills = Object.fromEntries(
        Object.entries(personal.mcpScopeFills).map(([accountId, byServer]) => [
          accountId,
          Object.fromEntries(
            Object.entries(isRecord(byServer) ? byServer : {}).map(
              ([serverKey, fill]) => [
                serverKey,
                {
                  ...(isRecord(fill) ? fill : {}),
                  scopeKey: `org:${ORGANIZATION}`,
                },
              ],
            ),
          ),
        ]),
      );
      const foreign = JSON.stringify({
        ...personal,
        mcpScopeFills: foreignFills,
      });
      const write = (raw: string): Promise<void> =>
        writeFile(join(getWorkspaceDir(PROJECT_ID), 'workspace.json'), raw);
      const stored = async (): Promise<Record<string, unknown>> => {
        const parsed: unknown = JSON.parse(await manifest());
        if (!isRecord(parsed)) throw new Error('Manifest missing');
        return parsed;
      };
      const legacyAcctB = {
        serverId: `account:${CONNECTIONS['acct-b']}`,
        configId: 'acct-b',
      };
      const request = {
        ...selections(),
        mcpServerRefs: [...refs('acct-c'), legacyAcctB],
      };
      const readDefaults = async (): Promise<unknown> =>
        (await readWorkspaceConfig(PROJECT_ID)).defaultPluginSelections;

      let inProcess: { read: unknown; stored: Record<string, unknown> };
      let daemon: typeof inProcess;
      try {
        await write(foreign);
        expect(await defaults()).toEqual([]);
        await updateCoworkWorkspace({
          projectId: PROJECT_ID,
          defaultPluginSelections: request,
        });
        inProcess = { read: await readDefaults(), stored: await stored() };

        await write(foreign);
        await daemonDefaults(request);
        daemon = { read: await readDefaults(), stored: await stored() };
      } finally {
        mockAccountMcpConnections = undefined;
      }

      expect(daemon.read).toEqual(inProcess.read);
      expect(await defaults()).toEqual(['acct-c', 'acct-b']);
      expect(daemon.stored.defaultPluginSelections).toEqual(
        inProcess.stored.defaultPluginSelections,
      );
      expect(JSON.stringify(daemon.stored)).not.toContain('account:');
      expect(inProcess.stored).not.toHaveProperty('mcpScopeFills');
      expect(daemon.stored.mcpScopeFills).toEqual(foreignFills);
    });
  });
});

describe('CAN-9199 S39 chat:read-archive', () => {
  let searchUpdates:
    | jest.SpiedFunction<typeof daemonSearchRoute.followDaemonSearchUpdates>
    | undefined;

  // A plain worktree scope: the fixture's own workspace holds Work Entries,
  // so it is a cowork workspace and keeps the in-process read.
  const request = {
    projectId: 'archive-route-workspace',
    worktreeId: 'archive-route-worktree',
    chatId: ARCHIVE_ID,
    fullTranscript: true,
  };
  const daemonTab: PersistedChatTab = {
    id: ARCHIVE_ID,
    title: 'Daemon archive',
    createdAt: CURRENT_AT,
    messages: [message('daemon-prompt', 'Archived prompt', 'user')],
  };
  const localTab: PersistedChatTab = {
    ...daemonTab,
    title: 'Local archive',
  };

  function routeTo(
    route: 'daemon' | 'in_process',
    platform: 'darwin' | 'linux' | 'win32' = 'darwin',
    // Off registers with no runtime, so no caller resolves: the mark-read
    // pins and the caller-less in-process archive read.
    archiveReader = true,
  ): {
    query: jest.Mock<Promise<unknown>, [string, unknown]>;
    get: jest.Mock;
    local: jest.SpyInstance;
  } {
    const query = jest
      .fn<Promise<unknown>, [string, unknown]>()
      .mockResolvedValue({ tab: daemonTab });
    const get = jest.fn().mockResolvedValue({ client: { query } });
    jest.spyOn(agentHostRoute, 'selectAgentHostRoute').mockReturnValue(route);
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue(platform);
    jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'archive-authority',
        canonicalDataRoot: '/unused',
      });
    jest
      .spyOn(daemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({ get, acquire: jest.fn(), dispose: jest.fn() });
    const local = jest
      .spyOn(ChatStateService.prototype, 'readCompatibilityArchive')
      .mockResolvedValue({
        tab: localTab,
        archivedAt: CURRENT_AT,
        turnCount: 1,
      });
    jest.mocked(registerIpcHandler).mockClear();
    // Main's window for sender 1: the daemon archive read is served to it
    // only (CAN-9199 read admission).
    if (!archiveReader) registerChatPersistenceHandlers();
    else
      registerChatPersistenceHandlers(undefined, {
        resolveCaller: (event: { sender: { id: number } }) =>
          windowCaller(event.sender.id),
      } as never);
    return { query, get, local };
  }

  function windowCaller(senderId: number): {
    principalId: string;
    clientInstanceId: string;
    authorityId: string;
    interfaceKind: 'desktop';
    grants: ['core.chat.read'];
  } {
    return {
      principalId: 'local-desktop-user',
      clientInstanceId: `electron-web-contents:${String(senderId)}`,
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.chat.read'],
    };
  }

  /** The fixture plus a served manifest for the plain route workspace. */
  async function prepareRouteFixture(
    type: unknown = 'single-repo',
  ): Promise<void> {
    await prepareFixture({ newerManifest: false });
    await writeWorkspaceManifest(request.projectId, {
      version: 1,
      type,
      repos: [],
    });
  }
  async function writeWorkspaceManifest(
    projectId: string,
    document: unknown,
  ): Promise<void> {
    const root = getWorkspaceDir(projectId);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, 'workspace.json'),
      typeof document === 'string' ? document : JSON.stringify(document),
      'utf8',
    );
  }

  afterEach(async () => {
    for (const result of searchUpdates?.mock.results ?? []) {
      if (result.type === 'return') result.value();
    }
    searchUpdates = undefined;
    jest.restoreAllMocks();
    registerWorkspaceTypes(new Map());
    await cleanupFixture();
  });

  it('keeps the restore pre-read and command on the daemon for a local window with a cold registry', async () => {
    const restored = jest
      .spyOn(ChatSearchService.prototype, 'worktreeChatRestored')
      .mockImplementation(() => undefined);

    await prepareRouteFixture();
    const { query, local } = routeTo('daemon');
    // #13487 review run 1: the routed restore answers the committed live
    // tab (saved image path and settings kept), not the archive viewer's
    // portable projection.
    const liveTab: PersistedChatTab = {
      ...daemonTab,
      title: 'Restored live tab',
      planMode: true,
      pinned: true,
      messages: [
        ...daemonTab.messages,
        {
          ...message('daemon-image', 'Saved image', 'assistant'),
          blocks: [
            { type: 'image', path: '/host/images/saved-shot.png', alt: 'shot' },
          ],
        },
      ],
    };
    const committed = jest
      .spyOn(ChatStateService.prototype, 'getCompatibilityTabsAt')
      .mockResolvedValue({
        version: 1,
        activeTabId: ARCHIVE_ID,
        tabs: [liveTab],
      });
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    registerWorkspaceTypes(new Map());
    const write = jest.fn(({ params }: { params: { commandId: string } }) =>
      Promise.resolve({
        commandId: params.commandId,
        revision: 1,
        outcome: 'applied' as const,
      }),
    );
    const { setChatStateCommandPort } = await import('../ipc/chat-state');
    const { getChatStateService } =
      await import('../services/chat-state-service');
    setChatStateCommandPort(getChatStateService());
    const dispatcher = createDesktopRuntime({
      chatLifecycleRoute: {
        route: () => 'daemon',

        daemon: { write },
      },
    });
    try {
      jest.mocked(registerIpcHandler).mockClear();
      registerChatPersistenceHandlers(undefined, {
        dispatcher,
        resolveCaller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
        resolveRelaySurface: jest.fn(),
      });
      await expect(
        registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).resolves.toEqual({ tab: liveTab });
      // Run 2: read at the daemon's committed revision.
      expect(committed).toHaveBeenCalledWith(
        { projectId: request.projectId, worktreeId: request.worktreeId },
        1,
        { chatIds: [request.chatId], pageOnly: true },
      );
      // The daemon's commit listener indexes the restored chat; Electron
      // main queues no second search-index write for a routed restore.
      expect(restored).not.toHaveBeenCalled();
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          message: 'Missing archive.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).rejects.toThrow('Archived chat not found');
      expect(write).toHaveBeenCalledTimes(1);
      expect(local).not.toHaveBeenCalled();
      expect(query.mock.calls[0][0]).toBe('core.chat.archive.get');
      expect(write.mock.calls[0][0]).toMatchObject({
        operation: 'core.chat.archive',
        params: {
          action: {
            type: 'chat.restore_archive',
            archiveEntryId: request.chatId,
          },
        },
      });
      const bridge = await import('../remote-control/host/bridge-window');
      jest.spyOn(bridge, 'isRemoteBridgeSender').mockReturnValue(true);
      const command = jest
        .spyOn(ChatStateService.prototype, 'command')
        .mockResolvedValue({
          outcome: 'applied',
          commandId: 'restore',
          revision: 2,
        });
      await expect(
        registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).resolves.toMatchObject({ tab: localTab });
      expect(local).toHaveBeenCalledTimes(1);
      // Only the in-process restore records its own search-index write.
      expect(restored).toHaveBeenCalledTimes(1);
      expect(committed).toHaveBeenCalledTimes(1);
      expect(command).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      setChatStateCommandPort(null);
      await dispatcher.shutdown();
    }
  });

  it('answers a routed restore with the daemon-committed tab while main holds the scope resident', async () => {
    // #13487 review run 2: main's resident scope predates the daemon's
    // commit. The reply must still carry the restored live tab with its
    // saved image path, settings and provider session, read from the files.
    jest
      .spyOn(ChatSearchService.prototype, 'worktreeChatRestored')
      .mockImplementation(() => undefined);
    await prepareRouteFixture();
    // The archive pre-read goes to the daemon; main's own copy stays real.
    routeTo('daemon').local.mockRestore();
    const scope = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const archivedTab: PersistedChatTab = {
      id: ARCHIVE_ID,
      title: 'Restored live tab',
      createdAt: CURRENT_AT,
      providerType: 'claude',
      planMode: true,
      pinned: true,
      sdkSessionId: 'sdk-session-restored',
      messages: [
        message('daemon-prompt', 'Archived prompt', 'user'),
        {
          ...message('daemon-image', 'Saved image', 'assistant'),
          blocks: [
            { type: 'image', path: '/host/images/saved-shot.png', alt: 'shot' },
          ],
        },
      ],
    };
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    const { setChatStateCommandPort } = await import('../ipc/chat-state');
    const { getChatStateService } =
      await import('../services/chat-state-service');
    const main = getChatStateService();
    await main.replaceCompatibilityTabs(
      scope,
      {
        version: 1,
        activeTabId: 'kept-live',
        tabs: [
          {
            id: 'kept-live',
            title: 'Kept live',
            createdAt: CURRENT_AT,
            providerType: 'claude',
            messages: [],
          },
        ],
      },
      { authoritative: true },
    );
    await main.replaceCompatibilityArchives(
      scope,
      {
        version: 1,
        archived: [{ tab: archivedTab, archivedAt: CURRENT_AT, turnCount: 1 }],
      },
      { authoritative: true },
    );
    // Resident in main with the chat still archived.
    expect(
      (await main.getCompatibilityTabs(scope)).tabs.map(({ id }) => id),
    ).toEqual(['kept-live']);
    // The daemon chat host commits through its own store over the same files.
    const daemonSide = new ChatStateService();
    const write = jest.fn(
      async ({ params }: { params: { commandId: string } }) => {
        const committed = await daemonSide.command({
          schemaVersion: 1,
          commandId: params.commandId,
          ...scope,
          command: { type: 'chat.restore_archive', archiveEntryId: ARCHIVE_ID },
        });
        if (committed.outcome !== 'applied')
          throw new Error(`The daemon restore was ${committed.outcome}`);
        return {
          commandId: committed.commandId,
          revision: committed.revision,
          outcome: 'applied' as const,
        };
      },
    );
    registerWorkspaceTypes(new Map());
    setChatStateCommandPort(main);
    const dispatcher = createDesktopRuntime({
      chatLifecycleRoute: { route: () => 'daemon', daemon: { write } },
    });
    try {
      jest.mocked(registerIpcHandler).mockClear();
      registerChatPersistenceHandlers(undefined, {
        dispatcher,
        resolveCaller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
        resolveRelaySurface: jest.fn(),
      });
      const reply = await registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
        { sender: { id: 1 } },
        request,
      );
      expect(write).toHaveBeenCalledTimes(1);
      expect(reply).toMatchObject({
        tab: {
          id: ARCHIVE_ID,
          title: 'Restored live tab',
          planMode: true,
          pinned: true,
          sdkSessionId: 'sdk-session-restored',
          messages: [
            { id: 'daemon-prompt' },
            {
              id: 'daemon-image',
              blocks: [
                {
                  type: 'image',
                  path: '/host/images/saved-shot.png',
                  alt: 'shot',
                },
              ],
            },
          ],
        },
      });
      // Main's resident scope now shows the daemon's restore too.
      expect(
        (await main.getCompatibilityTabs(scope)).tabs.map(({ id }) => id),
      ).toEqual(expect.arrayContaining(['kept-live', ARCHIVE_ID]));
    } finally {
      setChatStateCommandPort(null);
      await dispatcher.shutdown();
      await daemonSide.drain().catch(() => undefined);
    }
  });

  it.each([
    IPC_CHANNELS.chatMarkArchiveRead,
    IPC_CHANNELS.chatMarkAllArchivesRead,
  ])('Batch 1 pins %s and its refresh to the same host', async (channel) => {
    await prepareRouteFixture();
    const { query } = routeTo('daemon', 'darwin', false);
    query.mockResolvedValue({ archives: [] });
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    const { setChatStateCommandPort } = await import('../ipc/chat-state');
    const { getChatStateService } =
      await import('../services/chat-state-service');
    const bridge = await import('../remote-control/host/bridge-window');
    const remote = jest
      .spyOn(bridge, 'isRemoteBridgeSender')
      .mockReturnValue(false);
    const command = jest
      .spyOn(ChatStateService.prototype, 'command')
      .mockResolvedValue({
        outcome: 'applied',
        commandId: 'read',
        revision: 1,
      });
    const summaries = jest
      .spyOn(ChatStateService.prototype, 'getCompatibilityArchives')
      .mockResolvedValue({ version: 1, archived: [] });
    const write = jest.fn(({ params }: { params: { commandId: string } }) =>
      Promise.resolve({
        outcome: 'applied' as const,
        commandId: params.commandId,
        revision: 1,
      }),
    );
    const invoke = (): Promise<unknown> =>
      registeredHandler(channel)({ sender: { id: 1 } }, request);
    await invoke();
    expect(command).toHaveBeenCalledTimes(1);
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
    setChatStateCommandPort(getChatStateService());
    const dispatcher = createDesktopRuntime({
      chatLifecycleRoute: { route: () => 'daemon', daemon: { write } },
    });
    try {
      jest.mocked(registerIpcHandler).mockClear();
      registerChatPersistenceHandlers(undefined, {
        dispatcher,
        resolveCaller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
        resolveRelaySurface: jest.fn(),
      });
      registerWorkspaceTypes(new Map([[request.projectId, 'cowork']]));
      await invoke();
      expect(write).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][0]).toBe('core.chat.archives.list');
      remote.mockReturnValue(true);
      registerWorkspaceTypes(new Map([[request.projectId, 'single-repo']]));
      await invoke();
      expect(command).toHaveBeenCalledTimes(2);
      expect(summaries).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      setChatStateCommandPort(null);
      await dispatcher.shutdown();
    }
  });

  it('CAN-9908 archives, auto-archives, restores and marks read through main while the chat rows are legacy', async () => {
    await prepareRouteFixture();
    routeTo('in_process').local.mockRestore();
    const scope = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const { setChatStateCommandPort } = await import('../ipc/chat-state');
    const { getChatStateService } =
      await import('../services/chat-state-service');
    const session = await import('@canopy/core-runtime/node/agent/session');
    const main = getChatStateService();
    const tab = (id: string): PersistedChatTab => ({
      id,
      title: id,
      createdAt: CURRENT_AT,
      providerType: 'claude',
      messages: [message(`${id}-prompt`, 'Prompt', 'user')],
    });
    await main.replaceCompatibilityTabs(
      scope,
      {
        version: 1,
        activeTabId: 'kept',
        tabs: [tab('kept'), tab('manual'), tab('auto'), tab('closed')],
      },
      { authoritative: true },
    );
    registerWorkspaceTypes(new Map([[request.projectId, 'single-repo']]));
    setChatStateCommandPort(main);
    const write = jest.fn();
    const dispatcher = createDesktopRuntime({
      chatLifecycleRoute: { daemon: { write } },
    });
    const caller = {
      ...windowCaller(1),
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.chat.write' as const],
    };
    // An in-process archive never asked who its sender is, so a sender main
    // cannot place (a bridge going away) must not start refusing it.
    const resolveCaller = jest.fn(() => caller);
    const ids = async (): Promise<{ open: string[]; archived: string[] }> => ({
      open: (await main.getCompatibilityTabs(scope)).tabs.map(({ id }) => id),
      archived: (await main.getCompatibilityArchives(scope)).archived
        .map((entry) => entry.tab.id)
        .sort(),
    });
    try {
      jest.mocked(registerIpcHandler).mockClear();
      registerChatPersistenceHandlers(undefined, {
        dispatcher,
        resolveCaller,
        resolveRelaySurface: jest.fn(),
      });
      const invoke = (channel: string, req: object): Promise<unknown> =>
        registeredHandler(channel)(
          { sender: { id: 1 } },
          {
            ...scope,
            ...req,
          },
        );
      // A running turn does not refuse a manual archive in process.
      jest
        .spyOn(session.agentSessionRuntime(), 'getActiveChatIds')
        .mockReturnValueOnce(['manual']);
      resolveCaller.mockImplementationOnce(() => {
        throw new Error('Untrusted desktop IPC sender.');
      });
      await expect(
        invoke(IPC_CHANNELS.chatArchiveTab, { tabId: 'manual', unread: true }),
      ).resolves.toMatchObject([{ chatId: 'manual', unread: true }]);
      resolveCaller.mockReset().mockReturnValue(caller);
      await invoke(IPC_CHANNELS.chatArchiveTab, {
        tabId: 'auto',
        keepSession: true,
        unread: true,
      });
      await expect(ids()).resolves.toEqual({
        open: ['kept', 'closed'],
        archived: ['auto', 'manual'],
      });

      await invoke(IPC_CHANNELS.chatMarkArchiveRead, { chatId: 'manual' });
      await invoke(IPC_CHANNELS.chatMarkAllArchivesRead, {});
      expect(
        (await main.getCompatibilityArchives(scope)).archived.filter(
          (entry) => entry.unread,
        ),
      ).toEqual([]);
      await expect(
        invoke(IPC_CHANNELS.chatRestoreArchive, { chatId: 'manual' }),
      ).resolves.toMatchObject({ tab: { id: 'manual' } });

      const { createChatCommandDispatchOptions, dispatchTrustedChatCommand } =
        await import('../canopy-runtime/core-chat-command-adapter');
      for (const command of [
        { type: 'chat.close_tab', tabId: 'closed', mode: 'archive' },
        {
          type: 'chat.close_tabs',
          targets: [{ tabId: 'manual', mode: 'archive' }],
        },
      ] as const)
        await expect(
          dispatchTrustedChatCommand(
            {
              schemaVersion: 1,
              commandId: `legacy-${command.type}`,
              ...scope,
              command: command as never,
            },
            createChatCommandDispatchOptions(main, dispatcher, caller),
          ),
        ).resolves.toMatchObject({ outcome: 'applied' });
      await expect(ids()).resolves.toEqual({
        open: ['kept'],
        archived: ['auto', 'closed', 'manual'],
      });
      expect(write).not.toHaveBeenCalled();
    } finally {
      setChatStateCommandPort(null);
      await dispatcher.shutdown();
    }
  });

  it.each(['enabled', 'archive disabled', 'command disabled'] as const)(
    'CAN-9908 daemon-owned restore and mark-read with routing %s',
    async (routing) => {
      await prepareRouteFixture();
      const { local } = routeTo(
        routing === 'archive disabled' ? 'in_process' : 'daemon',
      );
      // This suite normally unlists the agent namespaces to keep main admitted.
      // Hand every one to the daemon after seeding, whatever the compiled rows
      // say, dropping any fixture singleton.
      resetChatStateServiceForTests();
      const storage = await import('@canopy/core-runtime/storage');
      const { AGENT_HOST_NAMESPACES } =
        await import('@canopy/core-runtime/node/agent/hosting');
      const agentHost: ReadonlySet<string> = new Set(AGENT_HOST_NAMESPACES);
      jest.spyOn(storage, 'STORAGE_OWNERSHIP', 'get').mockReturnValue([
        ...storage.STORAGE_OWNERSHIP.filter((row) => !agentHost.has(row.id)),
        ...AGENT_HOST_NAMESPACES.map(
          (id): StorageOwnershipRow => ({
            id,
            transitionOwner: 'daemon',
            currentWriters: ['daemon'],
            schemaVersion: 1,
            backupPolicy: 'required_before_flip',
          }),
        ),
      ] as unknown as typeof storage.STORAGE_OWNERSHIP);
      const { getAdmittedChatStateService } =
        await import('../services/chat-state-service');
      expect(getAdmittedChatStateService()).toBeNull();
      const { createDesktopRuntime } =
        await import('../canopy-runtime/desktop-runtime');
      const bridge = await import('../remote-control/host/bridge-window');
      jest.spyOn(bridge, 'isRemoteBridgeSender').mockReturnValue(false);
      const command = jest.spyOn(ChatStateService.prototype, 'command');
      const committed = jest.spyOn(
        ChatStateService.prototype,
        'getCompatibilityTabsAt',
      );
      const write = jest.fn(({ params }: DaemonRoutedLifecycle) =>
        Promise.resolve({
          outcome: 'applied' as const,
          commandId: params.commandId,
          revision: 3,
        }),
      );
      const dispatcher = createDesktopRuntime({
        chatStateReadRoute: { route: () => 'daemon' },
        chatLifecycleRoute: {
          route: () => (routing === 'enabled' ? 'daemon' : 'in_process'),
          daemon: { write },
        },
      });
      try {
        const port = dispatcher.daemonChatStatePort;
        if (!port) throw new Error('Expected the daemon chat state port');
        const fallback = jest.spyOn(port, 'command');
        const snapshot = jest.spyOn(port, 'getState');
        jest.mocked(registerIpcHandler).mockClear();
        registerChatPersistenceHandlers(undefined, {
          dispatcher,
          resolveCaller: () => ({
            ...windowCaller(1),
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            grants: ['core.chat.write'],
          }),
          resolveRelaySurface: jest.fn(),
        });
        const invoke = (channel: string): Promise<unknown> =>
          registeredHandler(channel)({ sender: { id: 1 } }, request);
        if (routing === 'enabled') {
          const scope = {
            projectId: request.projectId,
            worktreeId: request.worktreeId,
          };
          const live = {
            ...daemonTab,
            title: 'Committed tab',
            messages: [],
            pinned: true,
          };
          const state = {
            schemaVersion: 1 as const,
            ...scope,
            revision: 3,
            archives: [],
            runtimeByChatId: {},
            queue: [],
          };
          snapshot
            .mockResolvedValueOnce({
              ...state,
              tabsFile: { version: 1, activeTabId: ARCHIVE_ID, tabs: [live] },
            })
            .mockResolvedValueOnce({
              ...state,
              revision: 4,
              tabsFile: {
                version: 1,
                activeTabId: 'other',
                tabs: [{ ...live, id: 'other' }],
              },
            });
          await expect(
            invoke(IPC_CHANNELS.chatRestoreArchive),
          ).resolves.toEqual({ tab: live });
          await expect(invoke(IPC_CHANNELS.chatRestoreArchive)).rejects.toThrow(
            'Archived chat could not be restored',
          );
          expect(write).toHaveBeenCalledTimes(2);
          expect(snapshot.mock.calls).toEqual([[scope], [scope]]);
          expect(write.mock.invocationCallOrder[0]).toBeLessThan(
            snapshot.mock.invocationCallOrder[0],
          );
        } else {
          const refusal =
            routing === 'archive disabled'
              ? {
                  name: 'StorageWriteRefusedError',
                  namespaceId: 'chat_storage_v2',
                  writer: 'electron_main',
                  reason: 'daemon_owned',
                }
              : { payload: { kind: 'capability_unavailable' } };
          for (const channel of [
            IPC_CHANNELS.chatRestoreArchive,
            IPC_CHANNELS.chatMarkArchiveRead,
            IPC_CHANNELS.chatMarkAllArchivesRead,
          ])
            await expect(invoke(channel)).rejects.toMatchObject(refusal);
          expect(write).not.toHaveBeenCalled();
          expect(snapshot).not.toHaveBeenCalled();
        }
        expect(fallback).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(local).not.toHaveBeenCalled();
        expect(committed).not.toHaveBeenCalled();
      } finally {
        await dispatcher.shutdown();
      }
    },
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'CAN-9908 routes restore-archive and archive mark-read through core-daemon on %s with zero in-process fallback',
    async (platform) => {
      await prepareRouteFixture();
      const { query, local } = routeTo('daemon', platform, false);
      const liveTab: PersistedChatTab = {
        ...daemonTab,
        title: `Restored on ${platform}`,
      };
      const committed = jest
        .spyOn(ChatStateService.prototype, 'getCompatibilityTabsAt')
        .mockResolvedValue({
          version: 1,
          activeTabId: ARCHIVE_ID,
          tabs: [liveTab],
        });
      const command = jest
        .spyOn(ChatStateService.prototype, 'command')
        .mockResolvedValue({
          outcome: 'applied',
          commandId: 'local-fallback',
          revision: 99,
        });
      const summaries = jest
        .spyOn(ChatStateService.prototype, 'getCompatibilityArchives')
        .mockResolvedValue({ version: 1, archived: [] });
      const { createDesktopRuntime } =
        await import('../canopy-runtime/desktop-runtime');
      const { LOCAL_DESKTOP_AUTHORITY_ID } =
        await import('../canopy-runtime/desktop-runtime-identity');
      const { setChatStateCommandPort } = await import('../ipc/chat-state');
      const { getChatStateService } =
        await import('../services/chat-state-service');
      const bridge = await import('../remote-control/host/bridge-window');
      jest.spyOn(bridge, 'isRemoteBridgeSender').mockReturnValue(false);
      const write = jest.fn(({ params }: DaemonRoutedLifecycle) =>
        Promise.resolve({
          outcome: 'applied' as const,
          commandId: params.commandId,
          revision: 3,
        }),
      );
      setChatStateCommandPort(getChatStateService());
      const dispatcher = createDesktopRuntime({
        chatLifecycleRoute: { platform: () => platform, daemon: { write } },
      });
      try {
        jest.mocked(registerIpcHandler).mockClear();
        registerChatPersistenceHandlers(undefined, {
          dispatcher,
          resolveCaller: () => ({
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:1',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          }),
          resolveRelaySurface: jest.fn(),
        });
        registerWorkspaceTypes(new Map());

        query.mockResolvedValueOnce({ tab: daemonTab });
        await expect(
          registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
            { sender: { id: 1 } },
            request,
          ),
        ).resolves.toEqual({ tab: liveTab });
        expect(committed).toHaveBeenCalledTimes(1);

        query.mockResolvedValueOnce({ archives: [] });
        await expect(
          registeredHandler(IPC_CHANNELS.chatMarkArchiveRead)(
            { sender: { id: 1 } },
            request,
          ),
        ).resolves.toEqual([]);

        query.mockResolvedValueOnce({ archives: [] });
        await expect(
          registeredHandler(IPC_CHANNELS.chatMarkAllArchivesRead)(
            { sender: { id: 1 } },
            request,
          ),
        ).resolves.toEqual([]);

        expect(
          write.mock.calls.map(([routed]) => [
            routed.operation,
            routed.params.action.type,
          ]),
        ).toEqual([
          ['core.chat.archive', 'chat.restore_archive'],
          ['core.chat.update', 'chat.mark_archive_read'],
          ['core.chat.update', 'chat.mark_all_archives_read'],
        ]);

        // Daemon failure on each channel fails closed with zero in-process fallback.
        const daemonDown = new CanopyClientError({
          kind: 'unavailable',
          message: 'Daemon offline.',
          retry: { kind: 'never' },
        });
        query.mockResolvedValueOnce({ tab: daemonTab });
        write.mockRejectedValueOnce(daemonDown);
        await expect(
          registeredHandler(IPC_CHANNELS.chatRestoreArchive)(
            { sender: { id: 1 } },
            request,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

        write.mockRejectedValueOnce(daemonDown);
        await expect(
          registeredHandler(IPC_CHANNELS.chatMarkArchiveRead)(
            { sender: { id: 1 } },
            request,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

        write.mockRejectedValueOnce(daemonDown);
        await expect(
          registeredHandler(IPC_CHANNELS.chatMarkAllArchivesRead)(
            { sender: { id: 1 } },
            request,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

        expect(local).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(summaries).not.toHaveBeenCalled();
      } finally {
        setChatStateCommandPort(null);
        await dispatcher.shutdown();
      }
    },
  );

  it('Batch 1 confines memory sessions to the local tool and expires caller-bound matches', async () => {
    await prepareRouteFixture();
    const { query, get } = routeTo('daemon');
    const { routeMemoryChats } =
      await import('../canopy-runtime/daemon-memory-chats-route');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    const matchId = '11111111-1111-4111-8111-111111111111';
    get.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    const local = jest.fn().mockResolvedValue({ hits: [] });
    const handlers = routeMemoryChats({
      'core.memory.chats.search': local,
      'core.memory.chats.excerpt': jest.fn(),
    });
    const caller = {
      principalId: 'desktop-agent-memory',
      clientInstanceId: 'desktop-main',
      interfaceKind: 'mcp' as const,
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.memory.read' as const],
    };
    const context = {
      caller,
      requestId: 'test',
      signal: new AbortController().signal,
      metadata: {},
    };
    const scope = {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: 'test',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    };
    const search = handlers['core.memory.chats.search'];
    const excerpt = handlers['core.memory.chats.excerpt'];
    const params = { scope, query: 'needle', limit: 1 };
    for (const override of [
      { authorityId: 'remote' },
      { principalId: 'other' },
      { clientInstanceId: 'other' },
      { interfaceKind: 'desktop' as const },
    ]) {
      await search(params, { ...context, caller: { ...caller, ...override } });
    }
    await search(
      { ...params, scope: { ...scope, workspaceId: 'app-advisor' } },
      context,
    );
    expect(local).toHaveBeenCalledTimes(5);
    expect(get).not.toHaveBeenCalled();
    query
      .mockResolvedValueOnce({ hits: [{ matchId }] })
      .mockResolvedValueOnce({ excerpt: 'match' });
    await search(params, context);
    expect(query.mock.calls[0][1]).toEqual({
      ...params,
      scope: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: 'test',
      },
    });
    await expect(
      excerpt({ matchId, scope: { ...scope, chatId: 'other' } }, context),
    ).rejects.toMatchObject({
      payload: { code: 'core.memory.chats.matchUnavailable' },
    });
    await expect(excerpt({ scope, matchId }, context)).resolves.toMatchObject({
      excerpt: 'match',
    });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    await expect(excerpt({ scope, matchId }, context)).rejects.toMatchObject({
      payload: { code: 'core.memory.chats.matchUnavailable' },
    });
    expect(query).toHaveBeenCalledTimes(2);
    query.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'permission_denied',
        message: 'Denied',
        retry: { kind: 'never' },
      }),
    );
    await expect(search(params, context)).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
  });

  it('Batch 1 stages only local tool visuals and reports a disconnected write as unknown', async () => {
    await prepareRouteFixture();
    const { get } = routeTo('daemon');
    const { createCoreChatVisualStageAdapter } =
      await import('../canopy-runtime/core-chat-visual-stage-adapter');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    const controller = new AbortController();
    const instruction = jest.fn(() => {
      controller.abort();
      return Promise.reject(new Error('disconnected'));
    });
    get.mockResolvedValue({
      client: { instruction, signal: controller.signal },
    });
    const caller = {
      principalId: 'desktop-agent-visuals',
      clientInstanceId: 'desktop-main',
      interfaceKind: 'mcp' as const,
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.chat.write' as const],
    };
    const metadata = { idempotencyKey: 'visual' };
    const context = {
      caller,
      requestId: 'test',
      signal: new AbortController().signal,
      metadata,
    };
    const params = {
      recipient: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: 'visual-chat',
      },
      visual: {
        visualId: 'vis_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        title: 'Preview',
        html: '<html>Preview</html>',
        maxHeight: 400,
      },
      _meta: metadata,
    };
    const stage =
      createCoreChatVisualStageAdapter().instructions?.[
        'core.chat.visual.stage'
      ];
    if (!stage) throw new Error('Missing visual handler');
    const local = jest
      .spyOn(ChatStateService.prototype, 'stageVisual')
      .mockRejectedValue(new Error('local'));
    await expect(
      stage(params, {
        ...context,
        caller: { ...caller, principalId: 'other' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    expect(local).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    await expect(stage(params, context)).rejects.toBeInstanceOf(
      CanopyOutcomeUnknownError,
    );
    expect(instruction).toHaveBeenCalledTimes(1);
  });

  it('Batch 1 reads only settled transcripts on the daemon and preserves access refusals', async () => {
    await prepareRouteFixture();
    const { get, query } = routeTo('daemon');
    get.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    const { readAuditTranscriptOnDaemon } =
      await import('../canopy-runtime/daemon-observability-read-route');
    const startedAt = '2026-12-10T12:00:00.000Z';
    const input = {
      id:
        'chat:' +
        request.projectId +
        '/' +
        request.worktreeId +
        '/chat-1:' +
        startedAt,
      startedAt,
      eventType: 'worktree_chat' as const,
    };
    const local = jest.fn().mockResolvedValue({ type: 'not_available' });
    const state = { pendingWrites: true, generation: 1 };
    const read = (): Promise<unknown> =>
      readAuditTranscriptOnDaemon(input, () => ({ ...state }), local);
    await read();
    expect(get).not.toHaveBeenCalled();
    state.pendingWrites = false;
    const { getElectronDaemonHealth } =
      await import('../canopy-runtime/electron-daemon-health');
    const latched = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(true);
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(get).not.toHaveBeenCalled();
    latched.mockReturnValue(false);
    query.mockImplementationOnce(() => {
      state.generation++;
      return Promise.resolve({ type: 'success' });
    });
    await expect(read()).resolves.toEqual({ type: 'not_available' });
    query.mockResolvedValueOnce({ type: 'success', lines: ['entry'] });
    await expect(read()).resolves.toMatchObject({ type: 'success' });
    expect(query.mock.calls[0][0]).toBe(
      'core.observability.audit.transcript.get',
    );
    query.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'permission_denied',
        message: 'Denied',
        retry: { kind: 'never' },
      }),
    );
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    const { createCoreObservabilityAdapter } =
      await import('../canopy-runtime/core-observability-adapter');
    const { LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../canopy-runtime/desktop-runtime-identity');
    const { getObservabilityService } = await import('../observability');
    jest
      .spyOn(getObservabilityService(), 'readRouteState')
      .mockReturnValue(state);
    query.mockResolvedValueOnce({ type: 'success', lines: ['entry'] });
    await expect(
      createCoreObservabilityAdapter().queries[
        'core.observability.audit.transcript.get'
      ](input, {
        requestId: 'audit',
        metadata: {},
        signal: new AbortController().signal,
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'local-memory-usefulness',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.observability.read'],
        },
      }),
    ).resolves.toMatchObject({ type: 'success' });
    expect(query).toHaveBeenCalledTimes(4);
    expect(local).toHaveBeenCalledTimes(2);
  });

  it('Batch 1 gates standalone history on legacy ownership and keeps bridge Work Entry lookups local', async () => {
    await prepareRouteFixture();
    const { query } = routeTo('daemon');
    const storage = await import('@canopy/core-runtime/storage');
    const bridge = await import('../remote-control/host/bridge-window');
    const remote = jest
      .spyOn(bridge, 'isRemoteBridgeSender')
      .mockReturnValue(false);
    const runtime = await import('../canopy-runtime/desktop-runtime');
    const { registerWorkEntryHandlers } = await import('../ipc/work-entries');
    const dispatcher = runtime.createDesktopRuntime();
    try {
      jest
        .spyOn(runtime, 'getActiveDesktopRuntime')
        .mockReturnValue(dispatcher);
      registerStandaloneChatHandlers();
      registerWorkEntryHandlers();
      const bot = 'app-advisor';
      const event = { sender: { id: 1 } };
      const list = registeredHandler(IPC_CHANNELS.standaloneChatList);
      const decide = storage.evaluateStorageWrite;
      let owned = false;
      jest
        .spyOn(storage, 'evaluateStorageWrite')
        .mockImplementation((id, writer, rows) =>
          id === 'chat_history_legacy' && writer === 'daemon'
            ? owned
              ? { allowed: true }
              : { allowed: false, reason: 'unlisted_writer' }
            : decide(id, writer, rows),
        );
      await list(event, bot);
      expect(query).not.toHaveBeenCalled();
      owned = true;
      query.mockResolvedValueOnce({ chats: [] });
      await expect(list(event, bot)).resolves.toEqual({ chats: [] });
      expect(query.mock.calls[0].slice(0, 2)).toEqual([
        'core.chat.history.list',
        { projectId: bot, worktreeId: 'global' },
      ]);
      await list(event, PROJECT_ID);
      const locate = (): Promise<unknown> =>
        registeredHandler(IPC_CHANNELS.workEntriesResolveChat)(event, {
          projectId: bot,
          chatId: 'test',
        });
      query.mockResolvedValueOnce({
        worktreeId: 'found',
        archivedInWorktreeId: null,
      });
      await expect(locate()).resolves.toEqual({
        entryId: 'found',
        archivedInEntryId: null,
      });
      expect(query.mock.calls[1][0]).toBe('core.chat.locate');
      remote.mockReturnValue(true);
      const entries = await import('../lib/cowork-work-entries');
      const lookup = jest
        .spyOn(entries, 'resolveWorkEntryForChat')
        .mockResolvedValue({ entryId: null, archivedInEntryId: 'local' });
      await expect(locate()).resolves.toEqual({
        entryId: null,
        archivedInEntryId: 'local',
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('Batch 1 sends only admitted palette inputs and preserves both IPC responses', async () => {
    await prepareRouteFixture();
    const { query } = routeTo('daemon', 'win32');
    searchUpdates = jest.spyOn(daemonSearchRoute, 'followDaemonSearchUpdates');
    const { registerChatSearchHandlers } = await import('../ipc/chat-search');
    const contexts = await import('../lib/workspace-context-service');
    jest.spyOn(contexts, 'getWorkspaceScopingContext').mockReturnValue({
      kind: 'organization',
      organizationId: '11111111-1111-4111-8111-111111111111',
    });
    const { getChatSearchService } = await import('../chat-search/service');
    const service = getChatSearchService();
    jest
      .spyOn(service, 'ensureInitialScan')
      .mockImplementation(() => undefined);
    const rows = (
      ['live', 'cowork-archive', 'plan', 'archived-container'] as const
    ).map((source, index) => ({
      source,
      docId: 'doc-' + index,
      projectId: index === 0 ? 'app-advisor' : PROJECT_ID,
      worktreeId: 'home',
      chatId: 'chat-1',
      title: source,
      updatedAt: 10 - index,
      messageCount: 1,
    }));
    const hits = rows.map((row) => ({
      ...row,
      snippet: 'global',
      matchRanges: [],
    }));
    const localCatalog = jest
      .spyOn(service, 'getCatalogScoped')
      .mockResolvedValue(rows);
    const localQuery = jest
      .spyOn(service, 'queryResponsive')
      .mockResolvedValue(hits);
    registerChatSearchHandlers();
    const event = { sender: { id: 1 } };
    const hints = {
      linkedPersonalWorkspaceIds: ['linked', '', '../unsafe'],
      chatIds: ['chat-1', '../unsafe'],
    };
    // CAN-9199 B2 (Ruling 13:52 Q1 = B): under the daemon route the daemon
    // is the index's only writer, so both IPC channels read only the daemon.
    query
      .mockResolvedValueOnce({ entries: rows })
      .mockResolvedValueOnce({
        hits: [],
        results: [],
        nextCursor: null,
        indexRevision: 4,
      })
      .mockResolvedValueOnce({ entries: rows })
      .mockResolvedValueOnce({
        hits: [],
        results: hits,
        nextCursor: null,
        indexRevision: 5,
      });
    await expect(
      registeredHandler(IPC_CHANNELS.chatSearchCatalog)(event, hints),
    ).resolves.toEqual({ entries: rows });
    await expect(
      registeredHandler(IPC_CHANNELS.chatSearchQuery)(event, {
        ...hints,
        query: 'needle',
        limit: 500,
        projectId: request.projectId,
      }),
    ).resolves.toEqual({ results: [] });
    const scope = { organizationId: '11111111-1111-4111-8111-111111111111' };
    expect(query.mock.calls[0].slice(0, 2)).toEqual([
      'core.search.catalog',
      { scope, linkedPersonalWorkspaceIds: ['linked'], chatIds: ['chat-1'] },
    ]);
    expect(query.mock.calls[1].slice(0, 2)).toEqual([
      'core.search.query',
      expect.objectContaining({
        scope: { ...scope, workspaceId: request.projectId },
        query: 'needle',
        limit: 100,
        palette: { linkedPersonalWorkspaceIds: ['linked'] },
      }),
    ]);
    await expect(
      registeredHandler(IPC_CHANNELS.chatSearchQuery)(event, {
        projectId: '../unsafe',
        query: 'needle',
      }),
    ).rejects.toThrow();
    await expect(
      registeredHandler(IPC_CHANNELS.chatSearchCatalog)(event, {}),
    ).resolves.toEqual({ entries: rows });
    await expect(
      registeredHandler(IPC_CHANNELS.chatSearchQuery)(event, {
        query: 'global',
      }),
    ).resolves.toEqual({ results: hits });
    expect(query.mock.calls[2].slice(0, 2)).toEqual([
      'core.search.catalog',
      { scope, linkedPersonalWorkspaceIds: [] },
    ]);
    expect(query.mock.calls[3].slice(0, 2)).toEqual([
      'core.search.query',
      expect.objectContaining({ scope, query: 'global' }),
    ]);
    expect(localCatalog).not.toHaveBeenCalled();
    expect(localQuery).not.toHaveBeenCalled();
    const { routeCoreSearchQueries } =
      await import('../canopy-runtime/daemon-search-route');
    const routed = routeCoreSearchQueries(
      { queries: { 'core.search.query': jest.fn() } },
      { route: () => 'daemon' },
    );
    await expect(
      routed.queries['core.search.query'](
        {
          scope,
          query: 'needle',
          limit: 10,
          cursor: null,
          sources: ['live_chat'],
          palette: { linkedPersonalWorkspaceIds: ['linked'] },
        },
        {
          requestId: 'request',
          signal: new AbortController().signal,
          metadata: {},
          caller: {
            principalId: 'ordinary',
            authorityId: 'local',
            clientInstanceId: 'test',
            interfaceKind: 'desktop',
            grants: ['core.search.read'],
          },
        },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    // Both catalogs and both palette queries went to the daemon (B2).
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('Batch 1 loads archive summaries through the selected host after verifying the workspace', async () => {
    await prepareRouteFixture();
    const { query } = routeTo('daemon');
    query.mockResolvedValueOnce({ archives: [] });
    const { projectId, worktreeId } = request;
    await expect(
      registeredHandler(IPC_CHANNELS.chatLoadArchives)(
        { sender: { id: 1 } },
        { projectId, worktreeId },
      ),
    ).resolves.toEqual([]);
    expect(query.mock.calls[0].slice(0, 2)).toEqual([
      'core.chat.archives.list',
      { projectId, worktreeId },
    ]);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'reads the archived tab from core.chat.archive.get on %s',
    async (platform) => {
      await prepareRouteFixture();
      const { query, local } = routeTo('daemon', platform);
      const result = await registeredHandler(IPC_CHANNELS.chatReadArchive)(
        { sender: { id: 1 } },
        request,
      );
      expect(query).toHaveBeenCalledTimes(1);
      const [operation, params] = query.mock.calls[0];
      expect(operation).toBe('core.chat.archive.get');
      expect(params).toEqual(request);
      expect(local).not.toHaveBeenCalled();
      expect(result).toEqual({ tab: daemonTab });
    },
  );

  // The in-process read takes no caller: it is served with and without one.
  it.each([
    ['an admitted window caller', true],
    ['no resolved caller', false],
  ] as const)(
    'keeps the in-process read when the agent host is in process, for %s',
    async (_label, archiveReader) => {
      await prepareRouteFixture();
      const { get, local } = routeTo('in_process', 'darwin', archiveReader);
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).resolves.toEqual({ tab: localTab });
      expect(get).not.toHaveBeenCalled();
      expect(local).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      projectId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    },
    { projectId: 'pipeline-editor', worktreeId: 'archive-route-worktree' },
    { projectId: PROJECT_ID, worktreeId: SCOPE_ID },
    // Bots: the default Bot (the Orchestrator) and a custom Bot. The daemon
    // answers bot_scope_unserved, so their archive viewer reads in process.
    { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'archive-route-worktree' },
    {
      projectId: `${BOT_PROJECT_ID_PREFIX}archive-bot`,
      worktreeId: 'archive-route-worktree',
    },
  ])(
    'keeps scope $projectId/$worktreeId, which the daemon does not serve, in process',
    async (scope) => {
      await prepareRouteFixture();
      // The fixture writes a cowork workspace.json; register it as a sidebar
      // read would, so this case does not depend on an earlier test's read.
      registerWorkspaceTypes(new Map([[PROJECT_ID, 'cowork']]));
      const { get, local } = routeTo('daemon');
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          { ...request, ...scope },
        ),
      ).resolves.toEqual({ tab: localTab });
      expect(get).not.toHaveBeenCalled();
      expect(local).toHaveBeenCalledTimes(1);
    },
  );

  // A real core.chat.archive.get reply: the daemon projection removes image
  // paths and file mention paths, so the stored-tab validator would refuse it.
  const portableReply = CoreChatArchiveGetResultSchema.parse({
    tab: {
      id: ARCHIVE_ID,
      title: 'Daemon archive',
      createdAt: CURRENT_AT,
      messages: [
        {
          id: 'daemon-prompt',
          role: 'user',
          timestamp: 1,
          blocks: [
            { type: 'text', text: 'See the attachment' },
            {
              type: 'file_references',
              references: [{ repoName: 'Attachments', kind: 'attachment' }],
            },
          ],
        },
        {
          id: 'daemon-image',
          role: 'assistant',
          timestamp: 2,
          blocks: [{ type: 'image', alt: 'Screenshot' }],
        },
      ],
      transcriptWindow: {
        totalMessages: 2,
        transcriptRevision: 2,
        latestHumanMessage: {
          id: 'daemon-prompt',
          role: 'user',
          timestamp: 1,
          blocks: [
            {
              type: 'file_references',
              references: [{ repoName: 'Attachments', kind: 'attachment' }],
            },
          ],
        },
      },
    },
  });

  it('shows a projected archive with images and file mentions, with no host path', async () => {
    await prepareRouteFixture();
    const { query, local } = routeTo('daemon');
    query.mockResolvedValue(portableReply);
    const result = await registeredHandler(IPC_CHANNELS.chatReadArchive)(
      { sender: { id: 1 } },
      request,
    );
    expect(local).not.toHaveBeenCalled();
    const emptyReference = {
      displayPath: '',
      absolutePath: '',
      repoName: 'Attachments',
      kind: 'attachment',
    };
    expect(result).toMatchObject({
      tab: {
        id: ARCHIVE_ID,
        messages: [
          {
            id: 'daemon-prompt',
            blocks: [
              { type: 'text', text: 'See the attachment' },
              { type: 'file_references', references: [emptyReference] },
            ],
          },
          {
            id: 'daemon-image',
            blocks: [{ type: 'image', path: '', alt: 'Screenshot' }],
          },
        ],
        transcriptWindow: {
          latestHumanMessage: {
            blocks: [{ type: 'file_references', references: [emptyReference] }],
          },
        },
      },
    });
    // Copy and Summarize skip the pathless stand-ins (run 3 finding 6).
    const { tab } = result as { tab: PersistedChatTab };
    expect(userMessageCopyText({ blocks: tab.messages[0]?.blocks ?? [] })).toBe(
      'See the attachment',
    );
    expect(buildHandoffConversationText(tab.messages)).toBe(
      'User: See the attachment',
    );
  });

  it('answers a missing daemon archive as the in-process read does, without falling back', async () => {
    await prepareRouteFixture();
    const { query, local } = routeTo('daemon');
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.chat.archive.get.notFound',
        message: 'The archived chat was not found.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      registeredHandler(IPC_CHANNELS.chatReadArchive)(
        { sender: { id: 1 } },
        request,
      ),
    ).rejects.toThrow(/^Archived chat not found$/);
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.chat.archive.get.invalidState',
        message: 'The archived chat could not be loaded.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      registeredHandler(IPC_CHANNELS.chatReadArchive)(
        { sender: { id: 1 } },
        request,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    expect(local).not.toHaveBeenCalled();
  });

  describe('Run 3 workspace type from the manifest (finding 3)', () => {
    const coworkEntry = {
      projectId: PROJECT_ID,
      worktreeId: ENTRY_ID,
      chatId: ENTRY_ARCHIVE_ID,
    };
    it.each([
      { cache: 'cold', types: new Map<string, WorkspaceType>() },
      {
        cache: 'stale single-repo',
        types: new Map<string, WorkspaceType>([[PROJECT_ID, 'single-repo']]),
      },
      {
        cache: 'stale multi-repo',
        types: new Map<string, WorkspaceType>([[PROJECT_ID, 'multi-repo']]),
      },
    ])(
      'reads a Cowork Work Entry archive in process with a $cache cache',
      async ({ types }) => {
        await prepareRouteFixture();
        registerWorkspaceTypes(types);
        const { get, query, local } = routeTo('daemon');
        await expect(
          registeredHandler(IPC_CHANNELS.chatReadArchive)(
            { sender: { id: 1 } },
            coworkEntry,
          ),
        ).resolves.toEqual({ tab: localTab });
        expect(get).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(local).toHaveBeenCalledTimes(1);
        expect(local).toHaveBeenCalledWith(
          { projectId: PROJECT_ID, worktreeId: ENTRY_ID },
          ENTRY_ARCHIVE_ID,
          false,
        );
        // The archive listing that follows still lists in process.
        await registeredHandler(IPC_CHANNELS.chatLoadArchives)(
          { sender: { id: 1 } },
          { projectId: PROJECT_ID, worktreeId: ENTRY_ID },
        );
        await registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          coworkEntry,
        );
        expect(get).not.toHaveBeenCalled();
      },
    );

    it('reads the real Cowork Work Entry archive with a cold cache', async () => {
      await prepareRouteFixture();
      registerWorkspaceTypes(new Map());
      const { get, local } = routeTo('daemon');
      local.mockRestore();
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          coworkEntry,
        ),
      ).resolves.toMatchObject({
        tab: { id: ENTRY_ARCHIVE_ID, title: 'Expired Work Entry archive' },
      });
      expect(get).not.toHaveBeenCalled();
    });

    it.each(
      (['darwin', 'linux', 'win32'] as const).flatMap((platform) =>
        (['single-repo', 'multi-repo'] as const).flatMap((type) =>
          [
            new Map<string, WorkspaceType>(),
            new Map<string, WorkspaceType>([[request.projectId, 'cowork']]),
          ].map((types) => ({
            platform,
            type,
            types,
            cache: types.size ? 'stale cowork' : 'cold',
          })),
        ),
      ),
    )(
      'sends a $type workspace to the daemon on $platform with a $cache cache',
      async ({ platform, type, types }) => {
        await prepareRouteFixture(type);
        registerWorkspaceTypes(types);
        const { query, local } = routeTo('daemon', platform);
        await expect(
          registeredHandler(IPC_CHANNELS.chatReadArchive)(
            { sender: { id: 1 } },
            request,
          ),
        ).resolves.toEqual({ tab: daemonTab });
        expect(query).toHaveBeenCalledTimes(1);
        expect(local).not.toHaveBeenCalled();
      },
    );

    it.each([
      { metadata: 'absent', manifest: undefined },
      { metadata: 'malformed', manifest: '{"version":1,' },
      {
        metadata: 'unknown-type',
        manifest: { version: 1, type: 'galaxy', repos: [] },
      },
      { metadata: 'untyped', manifest: { version: 1, repos: [] } },
      {
        metadata: 'unknown-version',
        manifest: { version: 2, type: 'single-repo' },
      },
    ])(
      'refuses a workspace with $metadata metadata before either reader',
      async ({ manifest }) => {
        await prepareFixture({ newerManifest: false });
        if (manifest !== undefined)
          await writeWorkspaceManifest(request.projectId, manifest);
        const { get, local } = routeTo('daemon');
        await expect(
          registeredHandler(IPC_CHANNELS.chatReadArchive)(
            { sender: { id: 1 } },
            request,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        expect(get).not.toHaveBeenCalled();
        expect(local).not.toHaveBeenCalled();
      },
    );

    it('refuses when the manifest read throws, and validates before any read', async () => {
      await prepareRouteFixture();
      const { get, local } = routeTo('daemon');
      const read = jest
        .spyOn(getWorkspaceManifestRepository(), 'read')
        .mockRejectedValue(new Error('disk gone'));
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      expect(get).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
      read.mockClear();
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          { ...request, chatId: '../archive' },
        ),
      ).rejects.toThrow('Invalid chatId');
      expect(read).not.toHaveBeenCalled();
    });

    it('keeps the daemon refusal final when the type changes after the check', async () => {
      await prepareRouteFixture();
      const { query, local } = routeTo('daemon');
      query.mockRejectedValue(
        new CanopyClientError({
          kind: 'failed_precondition',
          message: 'Cowork chat scopes are not served by the daemon.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      expect(query).toHaveBeenCalledTimes(1);
      expect(local).not.toHaveBeenCalled();
    });
  });

  it('keeps two same-copy archive refusals distinct across preload (run 3 finding 7)', async () => {
    // Stable builds, which show catalog copy instead of the message.
    jest.doMock('../ipc/app-error-policy', () => ({
      ipcShowsRawErrorDetail: (): boolean => false,
    }));
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const preload = await import('../../preload/ipc-app-errors');
    await prepareRouteFixture();
    const { query, local } = routeTo('daemon');
    const channel = IPC_CHANNELS.chatReadArchive;
    const failures = [
      {
        kind: 'failed_precondition' as const,
        code: 'core.chat.archive.get.invalidState' as const,
        message: 'S39R3RAW the archive is broken',
        retry: { kind: 'never' as const },
      },
      {
        kind: 'unavailable' as const,
        message: 'S39R3RAW the daemon is busy',
        retry: { kind: 'same_request' as const, delayMs: 250 },
      },
      {
        kind: 'unavailable' as const,
        message: 'S39R3RAW the daemon is still busy',
        retry: { kind: 'same_request' as const, delayMs: 900 },
      },
    ];
    for (const failure of failures)
      query.mockRejectedValueOnce(new CanopyClientError(failure));
    // Every refusal is thrown before the renderer resolves any of them. One
    // call at a time: each takes the next queued refusal, so refusal i is
    // call i. Concurrent calls reached the daemon query in whatever order
    // their route work finished, and swapped refusals under load (CAN-9907).
    const thrown: unknown[] = [];
    for (let call = 0; call < failures.length; call += 1)
      thrown.push(
        await registeredHandler(channel)({ sender: { id: 1 } }, request).then(
          () => {
            throw new Error('Expected a refusal');
          },
          (error: unknown) => error,
        ),
      );
    expect(local).not.toHaveBeenCalled();
    const wrapped = thrown.map(
      (error) =>
        `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
    );
    // Stable copy: the legacy text the preload keys its lookup by collides.
    const legacy = wrapped.map((message) => decodeIpcAppError(message)?.legacy);
    expect(new Set(legacy).size).toBe(1);
    const restored = wrapped.map((message) => {
      try {
        preload.restoreIpcAppError(new Error(message));
      } catch (error) {
        if (error instanceof Error) return error;
      }
      throw new Error('Expected a restored rejection');
    });
    expect(new Set(restored.map((error) => error.message)).size).toBe(3);
    for (const index of [2, 1, 0]) {
      const message = restored[index]?.message;
      expect(message).not.toContain('S39R3RAW');
      expect(preload.resolveIpcOperationFailure(message)).toEqual({
        status: failures[index]?.kind,
        ...(index === 0 ? { code: 'core.chat.archive.get.invalidState' } : {}),
        retry: failures[index]?.retry,
      });
    }
    // Other channels keep their same-message conflict guard.
    const other = (retry: object): Error => {
      try {
        preload.restoreIpcAppError(
          new Error(
            `Error invoking remote method 'chat:load-archives': ${String(
              toIpcRejection(
                'chat:load-archives',
                new CanopyClientError({
                  kind: 'unavailable',
                  message: 'busy',
                  retry: retry as { kind: 'never' },
                }),
              ),
            )}`,
          ),
        );
      } catch (error) {
        if (error instanceof Error) return error;
      }
      throw new Error('Expected a restored rejection');
    };
    const first = other({ kind: 'never' });
    const second = other({ kind: 'same_request' });
    expect(first.message).toBe(second.message);
    expect(preload.resolveIpcOperationFailure(second.message)).toBeUndefined();
    // CAN-8617: the renderer reads that miss as a conflict through
    // appErrors.hasConflictingOperationFailures, so the shared banner's retry
    // gate fails closed, while an attributable directive keeps its own advice.
    const renderer = await import('../../renderer/src/lib/ipc-app-error');
    const { operationAllowsTryAgain, operationRetryAdviceFor } =
      await import('@canopy/protocol/app-errors');
    const hadWindow = Reflect.has(globalThis, 'window');
    const originalWindow = Reflect.get(globalThis, 'window');
    Reflect.set(globalThis, 'window', {
      appErrors: {
        resolve: preload.resolveIpcAppError,
        resolveOperationFailure: preload.resolveIpcOperationFailure,
        hasConflictingOperationFailures: preload.hasIpcOperationFailureConflict,
      },
    });
    try {
      const resolved = renderer.resolveIpcAppError(second);
      const conflicted = operationRetryAdviceFor(resolved);
      expect(conflicted).toEqual({ retry: 'unknown' });
      expect(conflicted && operationAllowsTryAgain(conflicted)).toBe(false);
      expect(
        operationRetryAdviceFor(renderer.resolveIpcAppError(restored[0])),
      ).toEqual({ retry: 'never' });
      // The shared banner withholds Try again for it; the same error without
      // the advice (a spread drops it) still offers it, as before CAN-8617.
      if (!resolved) throw new Error('Expected a resolved AppError');
      const { createElement } = await import('react');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { ErrorBanner } = await import('@canopy/ui-shared/components');
      const banner = (error: typeof resolved): string =>
        renderToStaticMarkup(
          createElement(ErrorBanner, {
            error,
            errorSource: 'chat-archives-load',
            className: '',
            onRetry: () => undefined,
          }),
        );
      expect(banner(resolved)).not.toContain('Try again');
      expect(banner({ ...resolved })).toContain('Try again');
    } finally {
      if (hadWindow) Reflect.set(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('refuses an invalid chat ID before any read', async () => {
    await prepareFixture({ newerManifest: false });
    const { get, local } = routeTo('daemon');
    await expect(
      registeredHandler(IPC_CHANNELS.chatReadArchive)(
        { sender: { id: 1 } },
        { ...request, chatId: '../archive' },
      ),
    ).rejects.toThrow('Invalid chatId');
    expect(get).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it('refuses a bridge-replayed or non-window archive read on the daemon route before any daemon session opens (CAN-9199 read admission)', async () => {
    await prepareRouteFixture();
    const { get, query, local } = routeTo('daemon');
    const files = jest.mocked(daemonAccess.getElectronDaemonFilesContext);
    const unserved = {
      payload: {
        kind: 'capability_unavailable',
        message: 'This chat read is not served to this caller.',
      },
    };
    const bridge = await import('../remote-control/host/bridge-window');
    const replayed = jest
      .spyOn(bridge, 'isRemoteBridgeSender')
      .mockReturnValue(true);
    try {
      // A Remote Control bridge replaying chat:read-archive.
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).rejects.toMatchObject(unserved);
    } finally {
      replayed.mockRestore();
    }
    // A paired controller's caller, another window's caller, and a sender
    // main resolves no caller for.
    for (const resolveCaller of [
      (): ReturnType<typeof windowCaller> => ({
        principalId: 'remote-device:phone-1',
        clientInstanceId: 'remote-bridge:1',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read'],
      }),
      (): ReturnType<typeof windowCaller> => windowCaller(2),
      (): never => {
        throw new Error('Untracked sender.');
      },
    ]) {
      jest.mocked(registerIpcHandler).mockClear();
      registerChatPersistenceHandlers(undefined, { resolveCaller } as never);
      await expect(
        registeredHandler(IPC_CHANNELS.chatReadArchive)(
          { sender: { id: 1 } },
          request,
        ),
      ).rejects.toMatchObject(unserved);
    }
    expect(get).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });
});

describe('CAN-9199 S37 shared standalone history archive read', () => {
  const operation = 'core.chat.history.archive.get';
  const UNIFIED_ID = 'unified-archive';

  function definition(): (typeof CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS)[typeof operation] {
    return CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS[operation];
  }

  async function readArchiveChannel(chatId: string): Promise<unknown> {
    jest.mocked(registerIpcHandler).mockClear();
    registerStandaloneChatHandlers();
    return registeredHandler(IPC_CHANNELS.standaloneChatReadArchive)(
      { sender: { id: 1 } },
      { projectId: PROJECT_ID, chatId },
    );
  }

  afterEach(cleanupFixture);

  it('defines a closed, spec-first read query that mirrors the desktop response', () => {
    // Not served yet: no runtime registry composes it before the flip.
    expect(Object.keys(CANOPY_QUERY_DEFINITIONS)).not.toContain(operation);
    const query = definition();
    expect(query.requiredGrants).toEqual(['core.chat.read']);
    const params = { projectId: PROJECT_ID, chatId: ARCHIVE_ID };
    expect(query.params.parse(params)).toEqual(params);
    for (const invalid of [
      { projectId: PROJECT_ID },
      { ...params, worktreeId: COWORK_HOME_WORKTREE_ID },
      { ...params, chatId: '' },
    ])
      expect(query.params.safeParse(invalid).success).toBe(false);
    const tab = {
      id: ARCHIVE_ID,
      title: 'Archive',
      createdAt: CURRENT_AT,
      messages: [message('prompt', 'Archived prompt', 'user')],
    };
    const result = {
      snapshot: {
        version: 1,
        projectId: PROJECT_ID,
        chatId: ARCHIVE_ID,
        archivedAt: CURRENT_AT,
        tab,
      },
      transcriptScope: {
        projectId: PROJECT_ID,
        worktreeId: COWORK_HOME_WORKTREE_ID,
        chatId: ARCHIVE_ID,
        standaloneHistory: true,
      },
      summary: 'Summary',
      legacySummaryOnly: false,
    };
    expect(query.result.parse(result)).toEqual(result);
    // Host-local paths never cross the wire.
    for (const leaked of [
      { ...tab, filePath: join(tmpdir(), 'chat.md') },
      {
        ...tab,
        messages: [
          {
            ...tab.messages[0],
            attachmentPaths: [join(tmpdir(), 'secret.txt')],
          },
        ],
      },
    ])
      expect(
        query.result.safeParse({
          ...result,
          snapshot: { ...result.snapshot, tab: leaked },
        }).success,
      ).toBe(false);
  });

  it('keeps the desktop summary layout and never reads outside it', async () => {
    const target = await prepareFixture({ newerManifest: false });
    const root = getWorkspacesRootDir();
    expect(standaloneHistorySummaryFilePath(root, PROJECT_ID, ARCHIVE_ID)).toBe(
      getWorkspaceChatHistorySummaryFilePath(PROJECT_ID, ARCHIVE_ID),
    );
    expect(
      await readStandaloneHistorySummary(root, PROJECT_ID, ARCHIVE_ID),
    ).toBe(STANDALONE_HISTORY_SUMMARY_UNAVAILABLE);
    await writeFile(join(target.historyScopeRoot, 'summary.md'), 'Saved');
    expect(
      await readStandaloneHistorySummary(root, PROJECT_ID, ARCHIVE_ID),
    ).toBe('Saved');
    // A summary beside the history root is not reachable by `..`.
    await writeFile(
      join(getWorkspaceChatHistoryRootDir(PROJECT_ID), 'summary.md'),
      'Outside',
    );
    for (const chatId of ['..', '.', `${ARCHIVE_ID}/..`, ''])
      expect(await readStandaloneHistorySummary(root, PROJECT_ID, chatId)).toBe(
        STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
      );
  });

  it('reads the legacy snapshot with its summary through the shared reader', async () => {
    const target = await prepareFixture({ newerManifest: false });
    await writeFile(
      join(target.historyScopeRoot, 'summary.md'),
      'Legacy summary',
    );
    const result = await readArchiveChannel(ARCHIVE_ID);
    const legacyTab: unknown = expect.objectContaining({
      id: ARCHIVE_ID,
      title: 'Expired archive',
      messages: [],
    });
    expect(result).toEqual({
      snapshot: {
        version: 1,
        projectId: PROJECT_ID,
        chatId: ARCHIVE_ID,
        archivedAt: EXPIRED_AT,
        tab: legacyTab,
      },
      transcriptScope: {
        projectId: PROJECT_ID,
        worktreeId: COWORK_HOME_WORKTREE_ID,
        chatId: ARCHIVE_ID,
        standaloneHistory: true,
      },
      summary: 'Legacy summary',
      legacySummaryOnly: false,
    });
  });

  it('falls back to the unified archive, then to the summary alone', async () => {
    const target = await prepareFixture({ newerManifest: false });
    const repository = makeRepository(target);
    await repository.transact(
      { projectId: PROJECT_ID, worktreeId: COWORK_HOME_WORKTREE_ID },
      [
        {
          type: 'archive.upserted',
          entry: {
            archivedAt: LATER_AT,
            turnCount: 1,
            tab: {
              id: UNIFIED_ID,
              title: 'Unified archive',
              description: 'Unified description',
              createdAt: CURRENT_AT,
              messages: [],
            },
          },
        },
      ],
      { source: 'import', mutationId: 'seed-unified-archive' },
    );
    await repository.drainAll();
    installFreshService(target);
    const unified = await readArchiveChannel(UNIFIED_ID);
    const unifiedTab: unknown = expect.objectContaining({ id: UNIFIED_ID });
    expect(unified).toEqual({
      transcriptScope: {
        projectId: PROJECT_ID,
        worktreeId: COWORK_HOME_WORKTREE_ID,
        chatId: UNIFIED_ID,
      },
      snapshot: {
        version: 1,
        projectId: PROJECT_ID,
        chatId: UNIFIED_ID,
        archivedAt: LATER_AT,
        tab: unifiedTab,
      },
      summary: 'Unified description',
      legacySummaryOnly: false,
    });

    const missing = await readArchiveChannel('missing-archive');
    expect(missing).toEqual({
      transcriptScope: {
        projectId: PROJECT_ID,
        worktreeId: COWORK_HOME_WORKTREE_ID,
        chatId: 'missing-archive',
      },
      snapshot: null,
      summary: STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
      legacySummaryOnly: true,
    });
  });
});

// CAN-9199 B2: core-daemon is the only chat search index writer.
registerChatSearchDaemonWriterSuite();
