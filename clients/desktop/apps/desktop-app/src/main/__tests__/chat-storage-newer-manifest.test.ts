import { standIn } from '@canopy/core-runtime/platform/testing';
import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { createHash } from 'node:crypto';
import { promises as files } from 'node:fs';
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
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_COWORK_WORKSPACE_ID,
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
import { removePlanExploreChat } from '../lib/plan-explore-cleanup';
import * as liveCleanup from '../lib/worktree-live-cleanup';
import { ChatSearchService } from '../chat-search/service';
import {
  MEMORY_BOT_PROJECT,
  MEMORY_DELETED_BOT_PROJECT,
  MEMORY_ORG_COWORK,
  MEMORY_REPO_PROJECT,
  registerChatSearchDaemonWriterSuite,
  startAdvisorSearchEngine,
  startChatMemorySearch,
} from './chat-search-daemon-writer-suite';
import * as daemonSearchIndexRoute from '../canopy-runtime/daemon-search-index-route';
import * as localMemoryPolicy from '../memory/local/policy';
import {
  MARKETPLACE_REMOVED_CHATS_INCOMPLETE,
  pruneMarketplaceFromSavedChats,
  rewriteSavedChatSelections,
} from '../plugins/saved-chat-selections';
import {
  mergeAgentChatPluginSelections,
  stripAgentOnlyChatPluginSelections,
} from '../../renderer/src/lib/chatPluginSelections';
import {
  resolveAgentAttachmentsDir,
  sharedBotAttachmentsDirCandidates,
} from '../lib/agent-attachments';
import { createDaemonPluginWriteRoute } from '../lib/daemon-plugin-write-route';
import { respondToInstalledItemHostRequest } from '../installed-items/installed-item-host-handlers';
import * as chatStateServiceModule from '../services/chat-state-service';
import * as constructionGate from '../services/chat-state-construction-gate';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import * as instrumentation from '@canopy/desktop-instrumentation/node';
import {
  canopyPermissionDeniedError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import * as botEntryGuard from '../bots/bot-entry-guard';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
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
import * as chatScopeRoute from '../canopy-runtime/daemon-chat-scope-route';
import * as daemonSearchRoute from '../canopy-runtime/daemon-search-route';
import { registerStandaloneChatHandlers } from '../ipc/standalone-chat';
import {
  flushMarketplaceSelectionPruneForTests,
  pruneSelectionRefsForInstalledItem,
  pruneSelectionRefsForRemovedMarketplace,
  scheduleSelectionRefsPruneForMarketplace,
} from '../plugins/plugin-service';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { projectDefaultsChangedSince } from '../plugins/picker-defaults-base';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import { ChatStorageNewerFormatError } from '../lib/chat-delta-journal/format';
import '../lib/chat-storage-host-ports';
import {
  ChatDeltaJournalWriter,
  demoteFromDeltaJournal,
  promoteToDeltaJournal,
  removeStrayDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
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
  CoreChatSelectionsRewriteResultSchema,
  UNREADABLE_ARCHIVED_CHATS_ID,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import {
  STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
  readStandaloneHistorySummary,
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
} from '../canopy-runtime/renderer-relay/web-core-relay-definitions';

import { registerChatPersistenceHandlers } from '../ipc/chat-persistence';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type * as DesktopRuntimeModule from '../canopy-runtime/desktop-runtime';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';

import { buildHandoffConversationText } from '@canopy/agent-transcript/lib/handoff-summary';
import { userMessageCopyText } from '../../renderer/src/components/chat/user-message-presentation';
import { CanopyClientError } from '@canopy/core-client';
import { CoreChatArchiveGetResultSchema } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { registerDamagedPreferencesMemorySuite } from './damaged-preferences-memory-suite';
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
import { openMigratedStandaloneHistory } from '@canopy/core-runtime/node/chat/history-archive-open';
import { storedAttachmentsOf } from '@canopy/core-runtime/node/chat/stored-attachments';
import { returningChatFiles } from '../../../../core-daemon/src/chat-host-returning-chats';
import * as historyReads from '../canopy-runtime/daemon-chat-history-reads';
import * as daemonHealth from '../canopy-runtime/electron-daemon-health';
import * as daemonSelectionRoute from '../canopy-runtime/daemon-chat-selection-route';
import { daemonOutageError } from '../lib/daemon-mcp-curated-route';
import * as daemonChatPorts from '../../../../core-daemon/src/chat-host-ports';
import { createDaemonWorkspacePortS3Members } from '../../../../core-daemon/src/chat-workspace-port';
import { historyDaemonForGolden } from './helpers/chat-history-daemon';
import { iterateAsync } from '@canopy/core-runtime/node/chat/storage/cooperative-json';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  readWorkEntryChatCatalog,
  summarySourcePath,
} from '../lib/cowork-work-entries';
import {
  getArchivedContainerManifestPath,
  getChatWorkspaceRootDir,
  getWorkspaceChatHistoryConversationFilePath,
  getWorkspaceChatHistoryRootDir,
  getWorkspaceDir,
  getWorkspaceWorkEntriesFilePath,
  getWorkspacesRootDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import * as archivedContainers from '../lib/archived-containers';
import { captureWorkEntryArchivedContainer } from '../lib/archived-container-capture';
import { restoreArchivedContainer } from '../lib/archived-container-restore';
import { forkOpenWorktreeTabs } from '../lib/worktree-open-tabs-fork';
import {
  keepWorkspaceMcpServerChoices,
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
import type * as StorageModule from '@canopy/core-runtime/storage';
import {
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof StorageModule>(
    '@canopy/core-runtime/storage',
  );
  let inProcess: readonly StorageOwnershipRow[] | undefined;
  return {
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
jest.mock('../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('./helpers/desktop-archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));

import type * as MutationPeer from '../plugins/__tests__/plugin-mutation-peer';
jest.mock('../lib/daemon-plugin-mutation-route', () =>
  jest
    .requireActual<typeof MutationPeer>(
      '../plugins/__tests__/plugin-mutation-peer',
    )
    .pluginMutationPeer(),
);

import {
  prepareScopeExclusionsInDaemon,
  readScopeProjectsInDaemon,
} from '../lib/daemon-mcp-management-route';

const anyOf = (type: unknown): unknown => expect.any(type);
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

async function writeArchiveSnapshot(
  projectId: string,
  chatId: string,
  snapshot: StandaloneArchiveSnapshotFile,
): Promise<void> {
  const filePath = getWorkspaceChatHistoryConversationFilePath(
    resolveCoworkWorkspaceId(projectId),
    chatId,
  );
  const opened = await openMigratedStandaloneHistory(chatId, filePath);
  if (opened.kind !== 'migrated') {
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
  await new ChatStateV2Backend(opened.store).transact(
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

function stub<T>(value: unknown): T;
function stub(value: unknown): unknown {
  return value;
}
const textWith = (text: string): unknown => expect.stringContaining(text);
const listWith = (item: object): unknown =>
  expect.arrayContaining([expect.objectContaining(item)]);
const PROJECT_ID = 'manifest-v4-workspace';
const SCOPE_ID = 'scope-v4';
const ENTRY_ID = 'entry-v4';
const ARCHIVE_ID = 'archive-v4';
const ENTRY_ARCHIVE_ID = 'expired-entry-archive';
const EXPIRED_AT = '2000-01-01T00:00:00.000Z';
const CURRENT_AT = '2026-10-01T00:00:00.000Z';
const LATER_AT = '2026-10-02T00:00:00.000Z';
const LATEST_AT = '2026-10-03T00:00:00.000Z';
const PREVIOUS_DATA_DIR = process.env.CANOPY_DATA_DIR;

interface Fixture {
  dataDir: string;
  workspaceRoot: string;
  historyScopeRoot: string;
  scope: ChatScopeKey;
  entryScope: ChatScopeKey;
}

let fixture: Fixture | undefined;
let activeService: ChatStateService | undefined;
const current = (): Fixture => {
  if (!fixture) throw new Error('Fixture missing');
  return fixture;
};
const service = (): ChatStateService => {
  if (!activeService) throw new Error('Service missing');
  return activeService;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readRecord(file: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!isRecord(parsed)) throw new Error(`${file} is not an object`);
  return parsed;
}

async function writeJson(file: string, contents: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(contents));
}

const manifestFile = (root: string, scopeId: string): string =>
  join(root, 'chat-storage-manifests', `${scopeId}.json`);
const markNewer = async (file: string): Promise<void> =>
  writeJson(file, { ...(await readRecord(file)), version: 5 });

async function snapshotFiles(root: string): Promise<Record<string, string>> {
  const names = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = names
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(root, 'agent-observability')))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path): Promise<[string, string]> => [
        path,
        `${String((await stat(path)).mtimeMs)} ${await readFile(path, 'base64')}`,
      ]),
    ),
  );
}

async function expectNoStorageChanges(
  root: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  const before = await snapshotFiles(root);
  await operation();
  expect(await snapshotFiles(root)).toEqual(before);
}

const pathsOf = ({ projectId, worktreeId }: ChatScopeKey): ScopePaths => {
  const root = isCustomBotProject(projectId)
    ? getChatWorkspaceRootDir(projectId)
    : getWorkspaceDir(projectId);
  return {
    tabs: join(root, 'chats', `${worktreeId}.json`),
    archives: join(root, 'chat-archives', `${worktreeId}.json`),
    journal: join(root, 'chat-journals', `${worktreeId}.jsonl`),
  };
};

function newRepository(): ChatStateV2Repository {
  return new ChatStateV2Repository({
    deltaJournalIdleCheckpointMs: 3_600_000,
    resolvePaths: pathsOf,
  });
}

let daemonRepository: ChatStateV2Repository | undefined;
async function serveChats(): Promise<
  ReturnType<typeof historyDaemonForGolden>
> {
  await daemonRepository?.drainAll();
  daemonRepository = newRepository();
  const client = historyDaemonForGolden(current().dataDir, daemonRepository);
  jest
    .spyOn(daemonChatPorts, 'resolveDaemonChatTabsFilePath')
    .mockImplementation(
      (projectId, worktreeId) => pathsOf({ projectId, worktreeId }).tabs,
    );
  jest.spyOn(agentHostRoute, 'selectAgentHostRoute').mockReturnValue('daemon');
  jest.spyOn(daemonAccess, 'getElectronDaemonFilesContext').mockResolvedValue({
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    canonicalDataRoot: current().dataDir,
  });
  jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
    get: jest.fn().mockResolvedValue({ client }),
    acquire: jest.fn(),
    dispose: jest.fn(),
  });
  jest
    .spyOn(daemonHealth.getElectronDaemonHealth(), 'isLatched')
    .mockReturnValue(false);
  return client;
}

let mainRepository: ChatStateV2Repository;
function installFreshService(): ChatStateV2Repository {
  const repository = newRepository();
  mainRepository = repository;
  activeService = new ChatStateService({ repository });
  resetChatStateServiceForTests(activeService);
  return repository;
}

async function prepareFixture(
  saved: 'today' | 'format 4' | 'newer' = 'today',
): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), 'chat-manifest-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
  resetChatStateServiceForTests();
  resetChatHistoryScanForTests();
  const workspaceRoot = getWorkspaceDir(PROJECT_ID);
  const historyScopeRoot = join(
    getWorkspaceChatHistoryRootDir(PROJECT_ID),
    ARCHIVE_ID,
  );
  const scope = { projectId: PROJECT_ID, worktreeId: SCOPE_ID };
  const entryScope = { projectId: PROJECT_ID, worktreeId: ENTRY_ID };
  fixture = { dataDir, workspaceRoot, historyScopeRoot, scope, entryScope };
  const repository = newRepository();
  for (const at of [scope, entryScope]) {
    const id = `${at.worktreeId}-chat`;
    const messages = [message(`${id}-reader`, 'saved words', 'user')];
    await repository.replaceCompatibilityTabs(
      at,
      {
        version: 1,
        activeTabId: id,
        tabs: [
          {
            id,
            title: 'Manifest fixture',
            createdAt: CURRENT_AT,
            providerType: 'claude',
            messages,
          },
        ],
      },
      { authoritative: true },
    );
  }
  await writeJson(join(workspaceRoot, 'workspace.json'), {
    version: 1,
    type: 'cowork',
    repos: [],
    cowork: { archiveRetentionDays: 1 },
  });
  await writeJson(getWorkspaceWorkEntriesFilePath(PROJECT_ID), {
    version: 1,
    entries: [{ id: ENTRY_ID, createdAt: CURRENT_AT }],
  });
  const archived = (id: string, title: string): PersistedChatTab => ({
    id,
    title,
    createdAt: CURRENT_AT,
    messages: [],
  });
  const snapshot: StandaloneArchiveSnapshotFile = {
    version: 1,
    projectId: PROJECT_ID,
    chatId: ARCHIVE_ID,
    archivedAt: EXPIRED_AT,
    tab: archived(ARCHIVE_ID, 'Expired archive'),
  };
  await writeJson(join(historyScopeRoot, 'conversation.json'), snapshot);
  await writeArchiveSnapshot(PROJECT_ID, ARCHIVE_ID, snapshot);
  await writeJson(join(historyScopeRoot, 'meta.json'), {
    version: 1,
    id: ARCHIVE_ID,
    title: 'Expired archive',
    createdAt: CURRENT_AT,
    archived: true,
    archivedAt: EXPIRED_AT,
  });
  await repository.transact(
    entryScope,
    [
      {
        type: 'archive.upserted',
        entry: {
          tab: archived(ENTRY_ARCHIVE_ID, 'Expired Work Entry archive'),
          archivedAt: EXPIRED_AT,
          turnCount: 1,
        },
      },
    ],
    { source: 'import', mutationId: 'seed-expired-entry-archive' },
  );
  await repository.drainAll();
  for (const family of [
    `chats/${SCOPE_ID}.json`,
    `chat-archives/${SCOPE_ID}.json`,
    `chat-journals/${SCOPE_ID}.jsonl`,
  ]) {
    await mkdir(dirname(join(workspaceRoot, family)), { recursive: true });
    await writeFile(join(workspaceRoot, family), 'legacy sentinel');
  }
  for (const [root, scopeId] of [
    [workspaceRoot, SCOPE_ID],
    [workspaceRoot, ENTRY_ID],
    [historyScopeRoot, ARCHIVE_ID],
  ]) {
    if (saved === 'newer') await markNewer(manifestFile(root, scopeId));
    if (saved !== 'format 4') continue;
    const backend = new ChatStateV2Backend(new ChatStorageV2(root, scopeId), {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.promoteToDeltaJournal();
    await backend.promoteToFormat4();
    await backend.flush();
    backend.releaseJournal();
  }
  return fixture;
}

async function cleanupFixture(): Promise<void> {
  await activeService?.drain();
  await daemonRepository?.drainAll();
  daemonRepository = undefined;
  await drainOpenRepositories();
  activeService = undefined;
  resetChatStateServiceForTests();
  resetChatHistoryScanForTests();
  registerWorkspaceTypes(new Map());
  if (fixture)
    await rm(fixture.dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  fixture = undefined;
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = PREVIOUS_DATA_DIR;
  resetResolvedCanopyDataDirForTests();
}

function invoke(channel: string, ...request: unknown[]): Promise<unknown> {
  const handler = jest
    .mocked(registerIpcHandler)
    .mock.calls.findLast(([registered]) => registered === channel)?.[1];
  if (typeof handler !== 'function')
    throw new Error(`No handler registered for ${channel}`);
  return Promise.resolve(
    Reflect.apply(handler, undefined, [{ sender: { id: 1 } }, ...request]),
  );
}

const openChatProject = async (): Promise<void> => {
  registerStandaloneChatHandlers();
  await invoke(IPC_CHANNELS.standaloneChatInit, PROJECT_ID);
};

describe('chats saved by another version of the app', () => {
  jest.setTimeout(60_000);
  beforeEach(() => jest.clearAllMocks());
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupFixture();
  });

  const refuses = (read: Promise<unknown>): Promise<void> =>
    expect(read).rejects.toThrow(ChatStorageNewerFormatError);
  const scopeStore = (): ChatStorageV2 =>
    new ChatStorageV2(current().workspaceRoot, SCOPE_ID);
  const archiveListing = async (): Promise<unknown> =>
    (
      await historyReads
        .historyRecords(PROJECT_ID, 'listing', ARCHIVE_ID)
        .next()
    ).value;
  const rewrite = {
    from: [{ serverId: 'old-server' }],
    to: { serverId: 'custom:new', configId: 'default' },
  };
  const interruptedWork = (): ReturnType<typeof scanInterruptedWork> =>
    scanInterruptedWork(
      [getWorkspacesRootDir()],
      join(current().dataDir, 'executions'),
    );

  it.each<[string, (repository: ChatStateV2Repository) => Promise<void>]>([
    [
      'opening the chats',
      async (repository): Promise<void> => {
        const { scope } = current();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const error: unknown = await repository
            .getState(scope)
            .catch((reason: unknown) => reason);
          if (!(error instanceof ChatStateRepositoryLoadError)) throw error;
          expect(error.cause).toBeInstanceOf(ChatStorageNewerFormatError);
          expect(error.message).toContain('newer version of the app');
        }
        expect(repository.getLifecycle(scope)).toBe('recovery_error');
        expect(repository.getStorageDiagnostics(scope)).toContainEqual(
          expect.objectContaining({ kind: 'delta_journal_newer_format' }),
        );
      },
    ],
    [
      'finding the chats',
      (): Promise<void> =>
        refuses(
          readChatStorageDiscoveryIndex(current().workspaceRoot, SCOPE_ID),
        ),
    ],
    [
      'looking for interrupted work',
      async (): Promise<void> => {
        const { chatScopes, errors } = await interruptedWork();
        expect(chatScopes).toEqual(
          expect.arrayContaining([current().scope, current().entryScope]),
        );
        expect(errors).toHaveLength(2);
        expect(errors.join()).toContain('newer version of the app');
      },
    ],
    [
      "keeping the project's plugin defaults",
      (): Promise<void> =>
        expect(
          normalizeWorkspaceChatsForInheritedPluginDefaults(
            PROJECT_ID,
            undefined,
          ),
        ).rejects.toThrow(
          `Could not normalize 2 chat scopes of workspace ${PROJECT_ID}`,
        ),
    ],
    [
      'moving an MCP server while the background service is down, then again once it is up,',
      async (repository): Promise<void> => {
        const daemon = jest
          .spyOn(daemonMcpRoute, 'rewriteMcpRefsInDaemon')
          .mockRejectedValue(daemonOutageError());
        await expect(rewriteMcpServerRefs(rewrite)).rejects.toThrow(
          MCP_SERVER_REF_REWRITE_INCOMPLETE,
        );
        for (const at of [current().scope, current().entryScope]) {
          expect(daemon).toHaveBeenCalledWith({
            ...rewrite,
            scope: { workspaceId: at.projectId, worktreeId: at.worktreeId },
          });
          expect(repository.getLifecycle(at)).toBe('unloaded');
        }
        daemon.mockResolvedValue(1);
        await expect(rewriteMcpServerRefs(rewrite)).resolves.toMatchObject({
          chats: 2,
        });
      },
    ],
    [
      'removing a marketplace',
      async (repository): Promise<void> => {
        scheduleSelectionRefsPruneForMarketplace('acme/plugins', undefined);
        await flushMarketplaceSelectionPruneForTests();
        expect(repository.getLifecycle(current().scope)).toBe('unloaded');
      },
    ],
    [
      'checking for any sent message',
      (): Promise<void> =>
        expect(hasEverSentChatMessage()).resolves.toBe(false),
    ],
    [
      'listing an archived chat',
      (): Promise<void> =>
        expect(archiveListing()).resolves.toEqual({
          chatId: ARCHIVE_ID,
          unreadable: true,
          newerFormat: true,
        }),
    ],
    [
      "listing a task's chats",
      (): Promise<void> =>
        refuses(readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID)),
    ],
    [
      'summarizing a task',
      (): Promise<void> => refuses(summarySourcePath(PROJECT_ID, ENTRY_ID)),
    ],
    ['cleaning up expired archives', openChatProject],
    [
      'moving legacy chat files',
      (): Promise<void> =>
        refuses(
          scopeStore().migrate(() =>
            Promise.reject(new Error('The legacy chats must not be read')),
          ),
        ),
    ],
    [
      'opening the journal',
      (): Promise<void> => refuses(ChatDeltaJournalWriter.open(scopeStore())),
    ],
    [
      'starting a journal',
      (): Promise<void> => refuses(promoteToDeltaJournal(scopeStore())),
    ],
    [
      'ending a journal',
      (): Promise<void> => refuses(demoteFromDeltaJournal(scopeStore())),
    ],
    [
      'removing a stray journal',
      (): Promise<void> => refuses(removeStrayDeltaJournal(scopeStore())),
    ],
  ])('%s leaves chats from a newer app as they are', async (_name, use) => {
    const { workspaceRoot } = await prepareFixture('newer');
    const repository = installFreshService();
    await serveChats();
    await expectNoStorageChanges(workspaceRoot, () => use(repository));
  });

  it('reads chats in storage format 4 everywhere', async () => {
    const { workspaceRoot, scope, entryScope } =
      await prepareFixture('format 4');
    for (const { worktreeId } of [scope, entryScope]) {
      const backend = new ChatStateV2Backend(
        new ChatStorageV2(workspaceRoot, worktreeId),
        { deltaJournal: {} },
      );
      await backend.transact(
        () => [
          {
            type: 'runtime.patched',
            chatId: `${worktreeId}-chat`,
            runtime: { status: 'streaming', queuedMessageIds: ['queued'] },
          },
        ],
        { source: 'provider' },
      );
      await backend.flush();
      backend.releaseJournal();
    }
    await serveChats();
    const work = await interruptedWork();
    expect(work.chatScopes).toEqual(
      expect.arrayContaining([scope, entryScope]),
    );
    expect(work.errors).toEqual([]);
    const live = [expect.objectContaining({ id: `${SCOPE_ID}-chat` })];
    expect(
      (await readChatStorageDiscoveryIndex(workspaceRoot, SCOPE_ID)).tabs,
    ).toEqual(live);
    await expect(hasEverSentChatMessage()).resolves.toBe(true);
    await expect(archiveListing()).resolves.toMatchObject({
      chatId: ARCHIVE_ID,
      listing: {
        archivedAt: EXPIRED_AT,
        title: 'Expired archive',
        messageCount: 0,
      },
    });
    await expect(
      readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID),
    ).resolves.toMatchObject({
      liveChatIds: [`${ENTRY_ID}-chat`],
      archives: [{ chatId: ENTRY_ARCHIVE_ID, archivedAt: EXPIRED_AT }],
    });
    const summarized = await summarySourcePath(PROJECT_ID, ENTRY_ID);
    expect(summarized).toContain(join('chat-storage-v2', ENTRY_ID));
    await expect(stat(summarized)).resolves.toBeDefined();
    const repository = installFreshService();
    expect((await repository.getState(scope)).tabsFile.tabs).toEqual(live);
    await normalizeWorkspaceChatsForInheritedPluginDefaults(
      PROJECT_ID,
      undefined,
    );
    const result = await rewriteMcpServerRefs(rewrite);
    expect(result).toBeDefined();
    expect(result).not.toBeNull();
    expect(result).not.toMatchObject({
      error: MCP_SERVER_REF_REWRITE_INCOMPLETE,
    });
    expect(repository.getLifecycle(scope)).not.toBe('recovery_error');
  });

  it("removes this version's expired archives when the project opens", async () => {
    const { historyScopeRoot } = await prepareFixture();
    const expired = { chatId: ENTRY_ARCHIVE_ID, archivedAt: EXPIRED_AT };
    const archives = async (): Promise<unknown> =>
      (await readWorkEntryChatCatalog(PROJECT_ID, ENTRY_ID)).archives;
    expect(await archives()).toEqual([expired]);
    await serveChats();
    await openChatProject();
    await expect(stat(historyScopeRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await archives()).toEqual([]);
  });

  async function savedChat(
    root: string,
    scopeId: string,
    chatId: string,
    newer: boolean,
  ): ReturnType<ChatStateV2Backend['state']> {
    const { store, backend } = await format4Scope(
      root,
      scopeId,
      scopeSource([
        { id: chatId, messages: [message('saved-body', 'exact saved body')] },
      ]),
      {},
      'electron_main',
    );
    const state = await backend.state();
    await backend.demoteFromDeltaJournal();
    backend.releaseJournal();
    if (newer) await markNewer(store.manifestPath);
    return state;
  }

  it("deletes a closed plan's chat, and keeps one from a newer app", async () => {
    const { dataDir, scope } = await prepareFixture('format 4');
    registerWorkspaceTypes(new Map([[PROJECT_ID, 'cowork']]));
    activeService = new ChatStateService({ recordDiagnostic: jest.fn() });
    resetChatStateServiceForTests(activeService);
    jest
      .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
      .mockResolvedValue(undefined);
    jest
      .spyOn(ChatSearchService.prototype, 'deleteWorktreeDocs')
      .mockResolvedValue(undefined);
    const plan = async (planId: string, newer: boolean): Promise<string> => {
      const store = ChatStorageV2.fromLegacyPaths({
        tabs: resolveChatTabsFilePath(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
        archives: resolveChatArchivesFilePath(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
        ),
        journal: resolveChatJournalFilePath(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
        ),
      });
      const at = store.descriptor();
      await savedChat(at.workspaceRoot, at.scopeId, 'plan-chat', newer);
      return store.manifestPath;
    };
    const closed = await plan('closed-plan', false);
    expect(await removePlanExploreChat('closed-plan', scope)).toEqual([]);
    await expect(stat(closed)).rejects.toMatchObject({ code: 'ENOENT' });
    await plan('newer-plan', true);
    await expectNoStorageChanges(dataDir, async () => {
      expect(await removePlanExploreChat('newer-plan', scope)).toEqual([
        expect.stringContaining('newer version of the app'),
      ]);
    });
  });

  describe('legacy chat files, when a plugin is removed', () => {
    const plugin = { marketplaceId: 'acme/plugins', pluginName: 'shared' };
    const keep = { marketplaceId: 'other/plugins', pluginName: 'shared' };
    const original = JSON.stringify({
      tabs: [{ title: 'Private title', pluginRefs: [plugin, keep] }],
    });
    let file: string;
    let closeStore: () => Promise<void>;
    beforeEach(async () => {
      const { workspaceRoot } = await prepareFixture();
      closeStore = await installRoutedW5GoldenStore();
      resetPreferencesLoadErrorForTests();
      file = join(workspaceRoot, 'chats', 'legacy.json');
      await writeFile(file, original, { mode: 0o600 });
    });
    afterEach(() => closeStore());
    const remove = (validateCurrent?: () => Promise<void>): Promise<unknown> =>
      pruneSelectionRefsForInstalledItem(
        { kind: 'plugin', ...plugin },
        { strictWorkspaceDiscovery: false, validateCurrent },
      );

    it('lose only that plugin, and keep their permissions', async () => {
      await remove();
      expect(await readRecord(file)).toEqual({
        tabs: [{ title: 'Private title', pluginRefs: [keep] }],
      });
      expect((await stat(file)).mode % 0o1000).toBe(0o600);
    });

    it('keep a save made meanwhile', async () => {
      const saved = original.replace('Private title', 'Saved meanwhile');
      await remove(() => writeFile(file, saved));
      expect(await readFile(file, 'utf8')).toBe(saved);
    });

    it('survive a write that stops partway, with nothing private in the log', async () => {
      const { open, writeFile: write } = files;
      let interrupted = false;
      const direct = jest
        .spyOn(files, 'writeFile')
        .mockImplementation(async (target, data, options) => {
          if (target !== file) return write(target, data, options);
          await write(target, '{"tabs":');
          interrupted = true;
          throw new Error(original);
        });
      const staged = jest
        .spyOn(files, 'open')
        .mockImplementation(async (target, flags, mode) => {
          const handle = await open(target, flags, mode);
          if (String(target).includes('.legacy.json.') && flags === 'wx')
            jest.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
              await handle.write('{"tabs":');
              interrupted = true;
              throw new Error(original);
            });
          return handle;
        });
      const log = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        scheduleSelectionRefsPruneForMarketplace(
          plugin.marketplaceId,
          undefined,
        );
        await flushMarketplaceSelectionPruneForTests();
        expect(interrupted).toBe(true);
        expect(await readFile(file, 'utf8')).toBe(original);
        const output = log.mock.calls.map(([text]) => String(text)).join('');
        expect(output).toContain('[plugins]');
        expect(output).not.toContain('Private title');
        expect(output).not.toContain(file);
      } finally {
        log.mockRestore();
        staged.mockRestore();
        direct.mockRestore();
      }
    });

    it('say when a project with damaged settings kept a removed marketplace, and finish it on the next try', async () => {
      const settings = join(current().workspaceRoot, 'workspace.json');
      const intact = await readRecord(settings);
      const warnings = jest
        .spyOn(process.stderr, 'write')
        .mockReturnValue(true);
      const removeAll = (): Promise<boolean> =>
        pruneSelectionRefsForRemovedMarketplace(plugin.marketplaceId);
      await writeFile(settings, '{ damaged');
      await expect(removeAll()).resolves.toBe(false);
      expect(await readFile(settings, 'utf8')).toBe('{ damaged');
      expect(warnings.mock.calls.join('')).toContain(PROJECT_ID);
      await writeJson(settings, {
        ...intact,
        defaultPluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [plugin, keep],
        },
      });
      await expect(removeAll()).resolves.toBe(true);
      expect(
        (await readWorkspaceConfig(PROJECT_ID)).defaultPluginSelections
          ?.pluginRefs,
      ).toEqual([keep]);
    });
  });

  it('keeps a tool that still waits for its sign-in when another plugin is added', () => {
    const waiting = {
      kind: 'mcp' as const,
      sourceId: 'curated/cloud',
      catalogId: 'linear',
      name: 'Linear',
    };
    const none = { collectionIds: [], skillRefs: [], pluginRefs: [] };
    const saved = { ...none, unresolvedCapabilities: [waiting] };
    const added = { marketplaceId: 'acme/plugins', pluginName: 'added' };
    const agent = { ...none, pluginRefs: [{ ...added, pluginName: 'own' }] };
    for (const ofAgent of [undefined, agent]) {
      const shown = mergeAgentChatPluginSelections(saved, ofAgent);
      if (!shown) throw new Error('Selections missing');
      expect(
        stripAgentOnlyChatPluginSelections(
          { ...shown, pluginRefs: [...shown.pluginRefs, added] },
          ofAgent,
          saved,
        ),
      ).toMatchObject({
        pluginRefs: [added],
        unresolvedCapabilities: [waiting],
      });
    }
  });
});

registerDamagedPreferencesMemorySuite();

describe('saved chats the background service holds, when their plugins or accounts change', () => {
  jest.setTimeout(60_000);
  const plugin = (
    pluginName: string,
    marketplaceId = 'acme/plugins',
  ): { marketplaceId: string; pluginName: string } => ({
    marketplaceId,
    pluginName,
  });
  const selected = (
    ...pluginRefs: ReturnType<typeof plugin>[]
  ): ChatTabPluginSelections => ({
    collectionIds: [],
    skillRefs: [],
    pluginRefs,
    mcpServerRefs: [{ serverId: 'old-server', configId: 'default' }],
  });
  const chat = (id: string): PersistedChatTab => ({
    id,
    title: id,
    createdAt: CURRENT_AT,
    providerType: 'claude',
    messages: [message(`${id}-1`, `words of ${id}`, 'user')],
    pluginSelections: selected(plugin('gone'), plugin('kept')),
  });
  const bot: ChatScopeKey = {
    projectId: `${BOT_PROJECT_ID_PREFIX}01jabcdefghjkmnpqrstvwxyz0`,
    worktreeId: 'home',
  };
  const seed = async (
    at: ChatScopeKey,
    mutations: Parameters<ChatStateV2Repository['transact']>[1],
  ): Promise<void> => {
    const repository = newRepository();
    await repository.transact(at, mutations, {
      source: 'import',
      mutationId: 'seed-selections',
    });
    await repository.drainAll();
  };

  let inThisApp: jest.SpyInstance;
  beforeEach(async () => {
    const { scope } = await prepareFixture();
    await seed(scope, [
      { type: 'tab.created', tab: chat('open') },
      {
        type: 'archive.upserted',
        entry: { tab: chat('archived'), archivedAt: CURRENT_AT, turnCount: 1 },
      },
    ]);
    await serveChats();
    inThisApp = jest
      .spyOn(chatStateServiceModule, 'getChatStateService')
      .mockImplementation(() => {
        throw new StorageWriteRefusedError(
          'chat_storage_v2',
          'electron_main',
          'daemon_owned',
        );
      });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupFixture();
  });

  const expectChats = async (
    plugins: string[],
    at = current().scope,
    version?: number,
  ): Promise<void> => {
    const indexes = await readCommittedChatIndexes(pathsOf(at));
    const tabs = [
      ...(indexes?.live.tabs ?? []),
      ...(indexes?.archive.archived ?? []).map((entry) => entry.tab),
    ].filter(({ id }) => !id.endsWith('-chat'));
    expect(tabs).toHaveLength(at === current().scope ? 2 : 1);
    for (const tab of tabs) {
      expect(
        tab.pluginSelections?.pluginRefs.map(({ pluginName }) => pluginName),
      ).toEqual(plugins);
      expect(tab.pluginSelections?.mcpServerRefs).toMatchObject([
        { serverId: 'old-server' },
      ]);
      if (version) expect(tab.inheritedPluginDefaultsVersion).toBe(version);
    }
  };

  it('lose an uninstalled plugin, archived and Bot chats too, and the uninstall says when one could not be read', async () => {
    jest.spyOn(botEntryGuard, 'guardBotStorage').mockResolvedValue(undefined);
    const uninstall = (): Promise<unknown> =>
      respondToInstalledItemHostRequest(
        stub({
          requestId: 'prune-1',
          initiator: 'window',
          request: {
            kind: 'selectionPrune',
            ref: { kind: 'plugin', ...plugin('gone') },
            strictWorkspaceDiscovery: true,
          },
        }),
        () => Promise.resolve(),
      );
    const damaged = manifestFile(current().workspaceRoot, ENTRY_ID);
    const intact = await readFile(damaged, 'utf8');
    await writeFile(damaged, '{ damaged');
    await expect(uninstall()).resolves.toMatchObject({ ok: false });
    await expectChats(['kept']);
    expect(await readFile(damaged, 'utf8')).toBe('{ damaged');
    await writeFile(damaged, intact);
    await serveChats();
    const done = { ok: true, valueJson: 'null' };
    await expect(uninstall()).resolves.toEqual(done);

    const botFolder = join(
      getChatWorkspaceRootDir(bot.projectId),
      'chat-storage-manifests',
    );
    await mkdir(dirname(botFolder), { recursive: true });
    await writeFile(botFolder, 'not a folder');
    await expect(
      rewriteSavedChatSelections(bot.projectId, {
        kind: 'pruneItem',
        ref: { kind: 'plugin', ...plugin('gone') },
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.chat.selections.scopesUnreadable' },
    });
    await expect(uninstall()).resolves.toMatchObject({ ok: false });
    await rm(botFolder);
    await seed(bot, [{ type: 'tab.created', tab: chat('of-the-bot') }]);
    await expect(uninstall()).resolves.toEqual(done);
    await expectChats(['kept'], bot);
    await expectChats(['kept']);
  });

  it.each<[string, string[], () => Promise<void>]>([
    [
      'a project default changes',
      ['gone'],
      (): Promise<void> =>
        normalizeWorkspaceChatsForInheritedPluginDefaults(
          PROJECT_ID,
          { ...selected(plugin('kept')), mcpServerRefs: [] },
          { pluginRefs: [plugin('elsewhere')] },
        ),
    ],
    [
      'an "All projects" account is filled in',
      ['gone', 'kept'],
      async (): Promise<void> => {
        const config = await readWorkspaceConfig(PROJECT_ID);
        await keepWorkspaceMcpServerChoices(
          PROJECT_ID,
          config,
          {
            ...config,
            defaultPluginSelections: {
              ...selected(),
              mcpServerRefs: [{ serverId: 'old-server', configId: 'account' }],
            },
          },
          ['old-server'],
        );
      },
    ],
  ])(
    'keep their own choices when %s, and are left alone until the background service is up',
    async (_when, plugins, change) => {
      const down = jest
        .fn()
        .mockRejectedValue(new Error('core-daemon is down'));
      jest
        .mocked(daemonAccess.getElectronDaemonConnections)
        .mockReturnValueOnce({
          get: down,
          acquire: jest.fn(),
          dispose: jest.fn(),
        });
      await expectNoStorageChanges(current().workspaceRoot, () =>
        expect(change()).rejects.toHaveProperty('payload.kind'),
      );
      expect(down).toHaveBeenCalled();
      await change();
      await expectChats(plugins, undefined, 1);
      expect(inThisApp).not.toHaveBeenCalled();
    },
  );

  it("lose a removed marketplace's plugins, by a second removal when the first could not reach them all", async () => {
    const removed = {
      success: true as const,
      data: {
        marketplaceId: 'acme/plugins',
        marketplace: null,
        removedProviders: ['claude' as const],
        providerOutcomes: {
          claude: { removed: true, alreadyAbsent: false },
          codex: { removed: false, alreadyAbsent: true },
        },
      },
    };
    const instruction = jest
      .fn()
      .mockResolvedValueOnce(removed)
      .mockResolvedValueOnce({
        success: false,
        error: 'Marketplace "acme/plugins" not found.',
      });
    const route = createDaemonPluginWriteRoute({
      platform: 'linux',
      reachable: () => true,
      session: () =>
        Promise.resolve(
          stub({
            instruction,
            signal: new AbortController().signal,
            manifest: { has: () => true, schemaRevisions: new Map() },
          }),
        ),
      savedChats: {
        check: () => Promise.resolve(),
        prune: pruneMarketplaceFromSavedChats,
      },
    });
    const remove = async (): Promise<unknown> =>
      (
        await route.removeMarketplace({ id: 'acme/plugins' }, () =>
          Promise.reject(new Error('never in process')),
        )
      ).result;
    const damaged = manifestFile(current().workspaceRoot, SCOPE_ID);
    const intact = await readFile(damaged, 'utf8');
    await writeFile(damaged, '{ damaged');
    await expect(remove()).resolves.toEqual({
      success: false,
      error: MARKETPLACE_REMOVED_CHATS_INCOMPLETE,
    });
    await writeFile(damaged, intact);
    await expectChats(['gone', 'kept']);
    await serveChats();
    await expect(remove()).resolves.toEqual(removed);
    await expectChats([]);
  });
});

describe('All projects accounts on this computer', () => {
  jest.setTimeout(60_000);
  const SERVER = 'linear';
  const ORGANIZATION = '0d3c8f52-6a51-4a3e-9d0f-1f6d2f1c7a01';
  const id = (n: number): string =>
    `0d3c8f52-6a51-4a3e-9d0f-${String(n).padStart(12, '0')}`;
  const CONNECTIONS: Record<string, string> = {
    default: id(1),
    'acct-b': id(2),
    'acct-c': id(3),
  };
  const scope = { projectId: PROJECT_ID, worktreeId: 'chats' };
  const refs = (
    ...configIds: string[]
  ): { serverId: string; configId: string }[] =>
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
  const cutOffAfter = (reads: number) => (): Promise<void> =>
    (reads -= 1) < 0
      ? Promise.reject(new Error('a newer read'))
      : Promise.resolve();
  const restart = async (): Promise<void> => {
    await activeService?.drain();
    installFreshService();
  };
  const manifestPath = (projectId = PROJECT_ID): string =>
    join(getWorkspaceDir(projectId), 'workspace.json');
  const manifest = (projectId = PROJECT_ID): Promise<string> =>
    readFile(manifestPath(projectId), 'utf8');
  const project = (
    projectId: string,
    config: Partial<WorkspaceConfigFile> = {},
  ): Promise<void> =>
    writeJson(manifestPath(projectId), {
      version: 1,
      type: 'cowork',
      repos: [],
      ...config,
    });
  const servers = async (projectId = PROJECT_ID): Promise<string[]> =>
    (
      (await readWorkspaceConfig(projectId)).defaultPluginSelections
        ?.mcpServerRefs ?? []
    ).map(({ serverId, configId }) => `${serverId}:${configId}`);
  const defaults = async (projectId?: string): Promise<string[]> =>
    (await servers(projectId)).map((ref) => ref.split(':')[1]);
  const choose = (
    chosen: ChatTabPluginSelections,
    workspaceId = PROJECT_ID,
  ): ReturnType<typeof updateWorkspacePlugins> =>
    updateWorkspacePlugins({
      workspaceId,
      change: { kind: 'setDefaults', defaultPluginSelections: chosen },
      source: 'project_settings',
    });
  const off = (configId: string): Partial<PersistedChatTab> => ({
    disabledGlobalPluginSelections: { mcpServerRefs: refs(configId) },
  });
  const picked = (...configIds: string[]): Partial<PersistedChatTab> => ({
    pluginSelections: selections(...configIds),
  });
  const older = { inheritedPluginDefaultsVersion: undefined };
  const shared = {
    sharedRun: {
      externalId: id(61),
      shareScope: 'organization' as const,
      sharedAt: CURRENT_AT,
    },
  };
  const tab = (
    chatId: string,
    fields: Partial<PersistedChatTab> = {},
  ): PersistedChatTab => ({
    id: chatId,
    title: chatId,
    createdAt: CURRENT_AT,
    providerType: 'claude',
    messages: [message(`${chatId}-1`, `words of ${chatId}`, 'user')],
    inheritedPluginDefaultsVersion: 1,
    ...fields,
  });
  const snapshot = (
    projectId: string,
    chat: PersistedChatTab,
  ): StandaloneArchiveSnapshotFile => ({
    version: 1,
    projectId,
    chatId: chat.id,
    archivedAt: CURRENT_AT,
    tab: chat,
  });
  const seed = async (
    open: PersistedChatTab[],
    archived: PersistedChatTab[] = [],
    at: ChatScopeKey = scope,
  ): Promise<void> => {
    await service().updateCompatibilityTabs(at, () => ({
      version: 1,
      activeTabId: open[0].id,
      tabs: open,
    }));
    if (archived.length > 0)
      await service().replaceCompatibilityArchives(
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
  const runs = async (
    global?: ChatTabPluginSelections,
    at: ChatScopeKey = scope,
  ): Promise<Record<string, string>> => {
    await restart();
    const { tabsFile } = await service().getState(at);
    const { archived } = await service().getCompatibilityArchives(at);
    const config = await readWorkspaceConfig(PROJECT_ID);
    return Object.fromEntries(
      [...tabsFile.tabs, ...archived.map((entry) => entry.tab)].map((chat) => [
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
  const owner = {
    type: 'organization' as const,
    organizationId: ORGANIZATION,
    projectId: id(50),
    instanceId: id(51),
    bindingGeneration: 1,
  };
  const sharing = (
    ...serverIds: string[]
  ): organizationCapabilities.OrganizationLayer => {
    const layer = {
      ...selections(),
      mcpServerRefs: serverIds.map((serverId) => ({
        serverId,
        configId: 'shared',
      })),
    };
    return {
      layer,
      allowed: { organizationId: ORGANIZATION, selections: layer },
      items: [],
    };
  };
  let closeStore: (() => Promise<void>) | undefined;
  let rewriteChats: jest.SpyInstance;
  beforeEach(async () => {
    jest.clearAllMocks();
    await prepareFixture();
    closeStore = await installRoutedW5GoldenStore();
    resetPreferencesLoadErrorForTests();
    const { dataDir } = current();
    const { resolveChatTabsFilePath: tabsPath } =
      createDaemonWorkspacePortS3Members({ dataRoot: dataDir });
    jest
      .spyOn(daemonChatPorts, 'resolveDaemonChatTabsFilePath')
      .mockImplementation(tabsPath);
    rewriteChats = jest
      .spyOn(daemonSelectionRoute, 'rewriteSavedChatSelectionsOnDaemon')
      .mockImplementation(async (workspaceId, change) =>
        CoreChatSelectionsRewriteResultSchema.parse(
          await historyDaemonForGolden(dataDir, mainRepository).instruction(
            'core.chat.selections.rewrite',
            { workspaceId, change },
          ),
        ),
      );
    jest
      .spyOn(historyReads, 'historyMayHoldSharedRun')
      .mockImplementation(async (projectId) => {
        const answer = await historyDaemonForGolden(dataDir).query(
          'core.chat.history.sharedRun.check',
          { scope: historyReads.historyScope(projectId) },
        );
        return isRecord(answer) && answer.mayHoldSharedRun !== false;
      });
    await project(PROJECT_ID);
    await restart();
    registerChatPersistenceHandlers();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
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
    await choose(selections());
    await read([second]);
    await read([claim('acct-c')]);
    expect(await defaults()).toEqual([]);
  });

  it("keeps a project's own account, turn-off and legacy ref", async () => {
    await project('own', { defaultPluginSelections: selections('acct-c') });
    await project('off', {
      disabledGlobalPluginSelections: { mcpServerRefs: refs('default') },
    });
    await project('legacy', {
      defaultPluginSelections: {
        ...selections(),
        mcpServerRefs: [{ serverId: `account:${id(9)}`, configId: 'default' }],
      },
    });
    await project('temporary', { type: 'multi-repo', temporary: true });
    const projects = ['own', 'off', 'legacy', 'temporary'];
    const { changed } = await read([claim('default')], { projects });
    expect(changed.sort()).toEqual(['off', 'own']);
    expect(await defaults('own')).toEqual(['acct-c']);
    expect(await defaults('off')).toEqual([]);
    for (const untouched of ['legacy', 'temporary'])
      expect(await manifest(untouched)).not.toContain('mcpScopeFills');
  });

  it('goes on after a restart between two projects, and stops for a newer read', async () => {
    await project('one');
    await project('two');
    const choice = claim('default');
    for (const [projects, reads] of [
      [['one', 'two'], 3],
      [['two'], 2],
    ] as const)
      await expect(
        read([choice], {
          projects: [...projects],
          validateCurrent: cutOffAfter(reads),
        }),
      ).rejects.toThrow('a newer read');
    expect(await defaults('one')).toEqual(['default']);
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
    const before = await readRecord(manifestPath());
    await writeJson(manifestPath(), { ...before, owner });
    await restart();
    expect(await servers()).toEqual(['notion:default']);
    await writeJson(manifestPath(), before);
    expect(await servers()).toEqual(['linear:default', 'notion:default']);
    await updateWorkspaceOwnership(PROJECT_ID, () => ({ owner }));
    expect(await servers()).toEqual(['notion:default']);
    expect(await manifest()).not.toContain(SERVER);
  });

  it('reaches a project that was converted, moved back or rejoined, never one cut off from its organization', async () => {
    jest
      .spyOn(organizationCapabilities, 'organizationLayerForWorkspace')
      .mockResolvedValue(sharing());
    const both = [claim('default'), claim('acct-b', `org:${ORGANIZATION}`)];
    const become = async (
      ownership: WorkspaceOwnership,
      filled: string[],
    ): Promise<void> => {
      await expect(
        updateWorkspaceOwnership(PROJECT_ID, () => ownership),
      ).resolves.toBe('written');
      expect(await defaults()).toEqual([]);
      await read(both);
      expect(await defaults()).toEqual(filled);
    };
    const converted = {
      version: 1 as const,
      previousOwner: { type: 'personal' as const },
      organizationId: ORGANIZATION,
      projectId: owner.projectId,
      convertedAt: CURRENT_AT,
    };
    const cutOff = (detachedAt: string): WorkspaceOwnership => ({
      owner: undefined,
      detachedOwner: {
        version: 1,
        owner,
        reason: 'organization-access-lost',
        detachedAt,
      },
    });
    const personal = (movedBackAt: string): WorkspaceOwnership => ({
      owner: undefined,
      ownershipTransfer: { ...converted, movedBackAt },
    });
    await read(both);
    expect(await defaults()).toEqual(['default']);
    await become({ owner, ownershipTransfer: converted }, ['acct-b']);
    await become(personal(CURRENT_AT), ['default']);
    await become({ owner, ownershipTransfer: converted }, ['acct-b']);
    await become({ ...cutOff(CURRENT_AT), ownershipTransfer: converted }, []);
    expect(await manifest()).not.toContain('mcpScopeFills');
    await become({ owner, ownershipTransfer: converted }, ['acct-b']);
    await become(personal(LATER_AT), ['default']);
    const { ownershipTransfer } = personal(LATER_AT);
    await become({ owner, ownershipTransfer }, ['acct-b']);
    await become({ ...cutOff(LATEST_AT), ownershipTransfer }, []);
  });

  it('counts older chats that were never moved to current storage as shared, until they are', async () => {
    const legacy = (
      projectId: string,
      file: string,
      contents: unknown,
    ): Promise<void> =>
      writeJson(join(getWorkspaceDir(projectId), file), contents);
    const tabsFile = { version: 1, activeTabId: 'old', tabs: [tab('old')] };
    const waiting: Record<string, [string, unknown]> = {
      open: ['chats/task.json', tabsFile],
      archived: ['chat-archives/task.json', { version: 1, archived: [] }],
      journal: ['chat-journals/task.jsonl', {}],
      backup: ['chats/task.json.bak', tabsFile],
      history: [
        'chat-history/old/conversation.json',
        snapshot('history', tab('old')),
      ],
    };
    for (const [projectId, [file, contents]] of Object.entries(waiting)) {
      await project(projectId);
      await legacy(projectId, file, contents);
    }
    for (const [projectId, fields] of [
      ['history-shared', shared],
      ['history-plain', {}],
    ] as const) {
      await project(projectId);
      const chat = snapshot(projectId, tab('old', fields));
      await writeArchiveSnapshot(projectId, 'old', chat);
    }
    const left = [...Object.keys(waiting), 'history-shared'];
    const choice = claim('default');
    await expect(
      read([choice], { projects: [...left, 'history-plain'] }),
    ).resolves.toEqual({ changed: ['history-plain'], failed: [] });
    for (const projectId of left)
      expect(await manifest(projectId)).not.toContain('mcpScopeFills');
    const open = getWorkspaceDir('open');
    expect(await readRecord(join(open, 'chats/task.json'))).toMatchObject({
      activeTabId: 'old',
    });
    await expect(
      stat(join(open, 'chat-storage-manifests')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await service().getState({ projectId: 'open', worktreeId: 'task' });
    await service().drain();
    await legacy('open', 'chats/task.json', tabsFile);
    await expect(read([choice], { projects: ['open'] })).resolves.toMatchObject(
      { changed: ['open'] },
    );
  });

  it('follows a Canopy account switch and back, keeping what was turned off', async () => {
    const projects = ['kept', 'off'];
    for (const projectId of projects) await project(projectId);
    const first = claim('default');
    await read([first], { projects });
    await choose(selections(), 'off');
    const other = { accountId: 'person-2', connectionIds: [id(70)], projects };
    const theirs = { ...claim('default'), connectionId: id(70) };
    await read([], other);
    expect(await defaults('kept')).toEqual([]);
    await read([theirs], other);
    await expect(read([theirs], other)).resolves.toMatchObject({ changed: [] });
    for (const projectId of projects)
      expect(await defaults(projectId)).toEqual(['default']);
    await read([first], { projects });
    expect(await defaults('kept')).toEqual(['default']);
    expect(await defaults('off')).toEqual([]);
  });

  it('takes a filled account out once its connection is removed, never one picked by hand', async () => {
    await read([claim('default')]);
    const removed = { connectionIds: [CONNECTIONS['acct-b']] };
    await read([], removed);
    expect(await defaults()).toEqual([]);
    await choose(selections('default'));
    await read([], removed);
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

  it('refuses a picker save split against defaults a fill replaced, answering the filled ones', async () => {
    const since = (
      basedOnProjectDefaults?: ChatTabPluginSelections,
      at: ChatScopeKey = scope,
    ): ReturnType<typeof projectDefaultsChangedSince> =>
      projectDefaultsChangedSince({ ...at, basedOnProjectDefaults });
    await read([claim('default')]);
    const shown = selections('default');
    expect(await since(shown)).toBeNull();
    await read([claim('acct-b')]);
    const standalone = {
      projectId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: PROJECT_ID,
    };
    for (const at of [scope, standalone])
      expect(await since(shown, at)).toMatchObject({
        mcpServerRefs: refs('acct-b'),
      });
    expect(await since(selections('acct-b'))).toBeNull();
    expect(await since()).toBeNull();
  });

  it('leaves a project holding a shared run alone, with no record', async () => {
    const projects = ['chat-shared', 'archived-shared'];
    for (const projectId of projects) await project(projectId);
    const run = tab('shared', shared);
    const at = (projectId: string): ChatScopeKey => ({
      projectId,
      worktreeId: 'task',
    });
    await seed([run], [], at('chat-shared'));
    await seed([tab('open')], [run], at('archived-shared'));
    await service().drain();
    await expect(read([claim('default')], { projects })).resolves.toEqual({
      changed: [],
      failed: [],
    });
    for (const projectId of projects)
      expect(await manifest(projectId)).not.toContain('mcpScopeFills');
  });

  it('never changes the accounts of a chat that made its own choice', async () => {
    await seed(
      [
        tab('none'),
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
        tab('archived-none'),
      ],
    );
    const expected = (
      account: string,
      changes: Record<string, string> = {},
    ): Record<string, string> => ({
      picked: 'acct-b',
      'picked-two': 'acct-b + default',
      'picked-deleted': 'acct-x',
      'off-deleted': '',
      'older-picked': 'acct-b',
      'archived-picked': 'acct-b',
      'archived-off': '',
      none: account,
      'older-none': account,
      'archived-none': account,
      ...changes,
    });
    expect(await runs()).toEqual(expected(''));
    await expect(read([claim('default')])).resolves.toMatchObject({
      failed: [],
    });
    expect(await runs()).toEqual(expected('default'));
    await service().updateCompatibilityTab(scope, 'none', (chat) => ({
      ...chat,
      ...off('default'),
    }));
    await service().updateCompatibilityTabs(scope, (file) => ({
      ...file,
      tabs: [...file.tabs, tab('older-late', { ...off('acct-x'), ...older })],
    }));
    const later = { none: '', 'older-late': '' };
    await read([claim('acct-c')]);
    expect(await runs()).toEqual(expected('acct-c', later));
    await read([], { connectionIds: [CONNECTIONS.default] });
    expect(await runs()).toEqual(expected('', later));
    await read([claim('acct-b')]);
    expect(await runs()).toEqual(expected('acct-b', later));
    const { archived } = await service().getCompatibilityArchives(scope, {
      chatIds: ['archived-picked', 'archived-off', 'archived-none'],
      fullTranscript: true,
    });
    expect(archived).toHaveLength(3);
    for (const { tab: chat } of archived)
      expect(chat.messages).toMatchObject([
        { blocks: [{ type: 'text', text: `words of ${chat.id}` }] },
      ]);
  });

  it('keeps a global default for a chat that chose, and lets the rest follow', async () => {
    const global = selections('acct-c');
    await updatePreferencesFile(() => ({ globalPluginSelections: global }));
    await seed([tab('none'), tab('chose', off('acct-x'))]);
    expect(await runs(global)).toEqual({ none: 'acct-c', chose: 'acct-c' });
    await read([claim('default')]);
    expect(await runs(global)).toEqual({ none: 'default', chose: 'acct-c' });
  });

  it("leaves an organization's project alone while its shared connections are unknown, and keeps one it shares", async () => {
    await project(PROJECT_ID, { owner });
    await project('unshared', { owner });
    const theirs = claim('default', `org:${ORGANIZATION}`);
    const untouched = { changed: [], failed: [] };
    await expect(read([theirs])).resolves.toEqual(untouched);
    const layer = jest
      .spyOn(organizationCapabilities, 'organizationLayerForWorkspace')
      .mockResolvedValue(sharing(SERVER));
    await expect(read([claim('default')])).resolves.toEqual(untouched);
    await expect(read([theirs])).resolves.toMatchObject({
      changed: [PROJECT_ID],
    });
    expect(await defaults()).toEqual([]);
    layer.mockResolvedValue(sharing('notion'));
    await read([theirs], { projects: ['unshared'] });
    expect(await defaults('unshared')).toEqual(['default']);
  });

  it('never gives an automation an account a fill added, and gives it one added by hand', async () => {
    const notion = { serverId: 'notion', configId: 'default' };
    const names = (chosen: ChatTabPluginSelections | undefined): string[] =>
      (chosen?.mcpServerRefs ?? [])
        .map(({ serverId, configId }) => `${serverId}:${configId}`)
        .sort();
    const turn = async (
      kind: 'automation' | 'person',
      expected: string[],
    ): Promise<void> => {
      const target: ChatPluginOverlayTarget = {
        ...scope,
        chatId: 'run',
        ...(kind === 'automation' ? { accountResolution: 'unattended' } : {}),
      };
      const context = await resolveEffectiveChatPluginContext(
        undefined,
        target,
        { chatTombstones: {}, inheritsProjectDefaults: true },
      );
      expect(names(context.selections)).toEqual(expected);
      expect(
        names(
          await resolveBackgroundChatPluginSelections(selections(), target),
        ),
      ).toEqual(expected);
      if (kind === 'automation')
        expect(names(await readAutomationProjectDefaults(PROJECT_ID))).toEqual(
          expected,
        );
    };
    const byHand = (...configIds: string[]): Promise<unknown> =>
      choose({
        ...selections(),
        mcpServerRefs: [notion, ...refs(...configIds)],
      });
    await byHand();
    await turn('automation', ['notion:default']);
    const before = getProjectPluginDefaultsRevision(PROJECT_ID);
    await read([claim('default')]);
    expect(getProjectPluginDefaultsRevision(PROJECT_ID)).toBeGreaterThan(
      before,
    );
    await turn('automation', ['notion:default']);
    await turn('person', ['linear:default', 'notion:default']);
    await restart();
    await turn('automation', ['notion:default']);
    await byHand('default', 'acct-b');
    await read([claim('acct-c')]);
    await restart();
    await turn('automation', ['linear:acct-b', 'notion:default']);
    await turn('person', ['linear:acct-b', 'linear:default', 'notion:default']);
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
    await turn('automation', [
      'linear:acct-b',
      'linear:default',
      'notion:default',
    ]);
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
      expect(webCoreRelayRefuseCall(method, () => false)).toBeNull();
    }
  });

  describe('from each account list', () => {
    let signedIn: canopyCloud.CanopyCloudCredentialContext;
    let reloads: jest.SpyInstance;
    let onReload: () => void;
    const signIn = (accountId: string): void => {
      signedIn = {
        baseUrl: 'https://cloud.test',
        apiKey: `key-${accountId}`,
        account: {
          id: accountId,
          name: accountId,
          email: `${accountId}@example.test`,
          role: 'DEVELOPER',
        },
      };
    };
    const listed = Object.values(CONNECTIONS).map((connection) => ({
      id: connection,
    }));
    type Listing = ReturnType<
      typeof accountMcpConnections.mcpScopeAccountsSnapshot
    >;
    const fetched = (
      claimed: readonly McpScopeClaim[],
      options: {
        accountId?: string;
        rows?: { id: string }[];
        stored?: readonly (McpScopeClaim & { usable: boolean })[];
      } = {},
    ): Listing =>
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
    const list = (
      claimed: readonly McpScopeClaim[],
      options?: Parameters<typeof fetched>[1],
    ): Promise<void> => mcpScopeAccountsRead(fetched(claimed, options));
    const serveLists = (listing: () => Listing): jest.SpyInstance =>
      jest
        .spyOn(accountMcpConnections, 'listAccountMcpConnections')
        .mockImplementation(async () => {
          await mcpScopeAccountsRead(listing());
          return [];
        });
    const reloaded = (): string[] => {
      const projects = reloads.mock.calls
        .filter(
          ([channel]) => channel === IPC_CHANNELS.workspaceWorktreesUpdated,
        )
        .map(
          ([, event]: [string, { workspaceId: string }]) => event.workspaceId,
        );
      reloads.mockClear();
      return projects.sort();
    };
    const stored = async (projectId = PROJECT_ID): Promise<unknown> =>
      (await readWorkspaceConfig(projectId)).mcpScopeFills?.['person-1']?.[
        SERVER
      ];
    const settle = (): Promise<void> =>
      new Promise((resolve) => setImmediate(resolve));
    beforeEach(async () => {
      signIn('person-1');
      onReload = (): void => undefined;
      jest
        .spyOn(canopyCloud, 'resolveCanopyCloudCredentialContext')
        .mockImplementation(() => Promise.resolve(signedIn));
      reloads = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => onReload());
      jest
        .mocked(prepareScopeExclusionsInDaemon)
        .mockReset()
        .mockImplementation(
          async ({ projectIds, scopeKey, serverKey, claimId }, accountId) => ({
            projects: await Promise.all(
              projectIds.map(async (projectId) => {
                const previous = (await readWorkspaceConfig(projectId))
                  .mcpScopeFills?.[accountId]?.[serverKey];
                const filled = previous?.filled ?? null;
                const stamp = { claimId, scopeKey, filled };
                return { projectId, previous, stamp };
              }),
            ),
          }),
        );
      await mcpScopeAccountsRead(null);
      reloads.mockClear();
    });
    afterEach(() => mcpScopeAccountsRead(null));

    it('gives nothing for an older server, an unknown account or another one', () => {
      const claimed = [claim('default')];
      const answer = {
        scopeAccounts: { accountId: 'person-1', claims: claimed },
      };
      const read = (reply: object, context = signedIn): Listing =>
        accountMcpConnections.mcpScopeAccountsSnapshot(reply, context, listed);
      expect(read({})).toBeNull();
      expect(
        read({ scopeAccounts: { accountId: 'person-1', claims: 'all' } }),
      ).toBeNull();
      expect(read(answer, { ...signedIn, account: undefined })).toBeNull();
      expect(fetched(claimed, { accountId: 'person-2' })).toBeNull();
      expect(read(answer)).toMatchObject({
        accountId: 'person-1',
        claims: claimed,
        connectionIds: Object.values(CONNECTIONS),
      });
    });

    it('fills every project once per list content, and reloads each it changed', async () => {
      await project('two');
      const first = claim('default');
      await list([first]);
      expect(await defaults()).toEqual(['default']);
      expect(await defaults('two')).toEqual(['default']);
      expect(reloaded()).toEqual([PROJECT_ID, 'two'].sort());
      await project('unseen');
      await list([first], { rows: [...listed].reverse() });
      expect(await defaults('unseen')).toEqual([]);
      expect(reloaded()).toEqual([]);
      await list([claim('acct-b')]);
      for (const projectId of [PROJECT_ID, 'unseen'])
        expect(await defaults(projectId)).toEqual(['acct-b']);
      await mcpScopeAccountsRead(null);
      expect(await defaults()).toEqual(['acct-b']);
    });

    it('stops when the account changes mid-walk, and reloads only what landed', async () => {
      await project('two');
      onReload = (): void => signIn('person-2');
      await list([claim('default')]);
      const landed = reloaded();
      expect(landed).toHaveLength(1);
      for (const projectId of [PROJECT_ID, 'two'])
        expect(await defaults(projectId)).toEqual(
          landed.includes(projectId) ? ['default'] : [],
        );
    });

    it('retries a project that failed alone, at the next list', async () => {
      await seed([tab('off', off('acct-x'))]);
      await project('two');
      rewriteChats.mockRejectedValueOnce(new Error('core-daemon is down'));
      const choice = claim('default');
      await list([choice]);
      expect(await defaults()).toEqual([]);
      expect(await manifest()).not.toContain('mcpScopeFills');
      expect(await defaults('two')).toEqual(['default']);
      reloaded();
      await project('quiet');
      await list([choice]);
      expect(await defaults()).toEqual(['default']);
      expect(await runs()).toEqual({ off: '' });
      expect(await defaults('quiet')).toEqual([]);
      expect(reloaded()).toEqual([PROJECT_ID]);
    });

    it('ends with the newest list after a walk cut off by it, even content walked before', async () => {
      await project('two');
      const first = [claim('default')];
      await list(first);
      const interrupted = jest.fn();
      onReload = (): void => {
        if (interrupted.mock.calls.length > 0) return;
        interrupted();
        void list(first);
      };
      await list([claim('acct-b')]);
      await list(first);
      expect(interrupted).toHaveBeenCalled();
      for (const projectId of [PROJECT_ID, 'two'])
        expect(await defaults(projectId)).toEqual(['default']);
    });

    it('fills a project written later, reading the list again first once it is over a minute old', async () => {
      let now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const choice = claim('default');
      const asked = jest
        .spyOn(accountMcpConnections, 'listAccountMcpConnections')
        .mockImplementation(() => {
          void list([choice]);
          return Promise.resolve([]);
        });
      const written = async (projectId: string): Promise<void> => {
        await project(projectId);
        reloaded();
        await updateWorkspaceConfig(projectId, (config) => {
          config.alwaysShow = true;
        });
      };
      await list([choice]);
      await written('later');
      await list([choice]);
      expect(asked).not.toHaveBeenCalled();
      expect(await defaults('later')).toEqual(['default']);
      expect(reloaded()).toEqual(['later']);
      now += 61_000;
      await written('stale');
      await list([choice]);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(await defaults('stale')).toEqual(['default']);
      await list([]);
      now += 61_000;
      await written('idle');
      await list([]);
      expect(asked).toHaveBeenCalledTimes(1);
    });

    it("fills a project announced during a returning chat's save only after the save", async () => {
      const choice = claim('default');
      await list([choice]);
      await project('back');
      let during: string[] | undefined;
      await saveReturningChats('back', undefined, async () => {
        projectPluginDefaultsWritten({
          configPath: manifestPath('back'),
          workspaceId: 'back',
          layerChanged: false,
        });
        for (let tick = 0; tick < 20; tick += 1) await settle();
        during = await defaults('back');
      });
      await list([choice]);
      expect(during).toEqual([]);
      expect(await defaults('back')).toEqual(['default']);
    });

    it('leaves out the projects a save names before its claim, holding other claims back until it is listed or given up', async () => {
      let claimed = [claim('acct-b')];
      const [old] = claimed;
      serveLists(() => fetched(claimed));
      const leaveOut = (
        { claimId }: McpScopeClaim,
        projectId: string,
        storedFill: unknown,
      ): Promise<void> =>
        excludeMcpScopeClaimProjects({
          accountId: 'person-1',
          scopeKey: 'personal',
          serverKey: SERVER,
          claimId,
          expectedClaimId: claimed[0].claimId,
          projects: [{ projectId, storedFill }],
        });
      await list(claimed);
      const next = claim('default');
      await leaveOut(next, PROJECT_ID, await stored());
      await list([old]);
      expect(await stored()).toMatchObject({ claimId: next.claimId });
      claimed = [next];
      await list(claimed);
      expect(await defaults()).toEqual(['acct-b']);
      expect(await stored()).toMatchObject({ claimId: next.claimId });

      await project('two');
      const third = claim('acct-c');
      await expect(
        leaveOut(third, 'two', { claimId: old.claimId }),
      ).rejects.toThrow('A project changed');
      signIn('person-2');
      await expect(leaveOut(third, 'two', undefined)).rejects.toThrow(
        'another account',
      );
      signIn('person-1');
      expect(await stored('two')).toBeUndefined();
      await leaveOut(third, 'two', undefined);
      await list(claimed);
      expect(await stored('two')).toMatchObject({ claimId: third.claimId });
      releaseMcpScopeClaimHold({
        scopeKey: 'personal',
        serverKey: SERVER,
        claimId: third.claimId,
      });
      await list(claimed);
      expect(await stored('two')).toEqual({
        claimId: next.claimId,
        scopeKey: 'personal',
        filled: null,
      });
      expect(await defaults('two')).toEqual([]);
    });

    it("reads a scope's stored claim whatever its account's state, so a save names the claim it replaces", async () => {
      const old = claim('acct-b');
      const next = claim('default');
      let listing = fetched([], { stored: [{ ...old, usable: false }] });
      serveLists(() => listing);
      const at = {
        serverKey: SERVER,
        scopeKey: 'personal',
        projectIds: [PROJECT_ID],
      };
      jest.mocked(readScopeProjectsInDaemon).mockResolvedValue({
        projects: [{ projectId: PROJECT_ID, otherChoice: false }],
      });
      const open = (): ReturnType<typeof readMcpScopeProjects> =>
        readMcpScopeProjects({ ...at, fresh: true });
      const opened = await open();
      expect(readScopeProjectsInDaemon).toHaveBeenCalledWith(at, 'person-1');
      expect(opened?.claim).toEqual({ ...old, usable: false });
      expect(await defaults()).toEqual([]);

      const prepare = jest.mocked(prepareScopeExclusionsInDaemon);
      const save = (expectedClaimId: string | null): Promise<void> =>
        excludeMcpScopeClaimProjects({
          accountId: 'person-1',
          scopeKey: 'personal',
          serverKey: SERVER,
          claimId: next.claimId,
          expectedClaimId,
          projects: [
            {
              projectId: PROJECT_ID,
              storedFill: opened?.projects[0]?.storedFill,
            },
          ],
        });
      await expect(save(null)).rejects.toThrow('changed');
      expect(prepare).not.toHaveBeenCalled();
      prepare.mockRejectedValueOnce(new Error('offline'));
      await expect(save(old.claimId)).rejects.toThrow('offline');
      const fill = { scopeKey: 'personal', filled: null };
      prepare.mockResolvedValueOnce({
        projects: [
          {
            projectId: PROJECT_ID,
            previous: { ...fill, claimId: old.claimId },
            stamp: { ...fill, claimId: next.claimId },
          },
        ],
      });
      await expect(save(old.claimId)).rejects.toThrow('A project changed');
      expect(await stored()).toBeUndefined();
      await save(old.claimId);
      expect(prepare).toHaveBeenLastCalledWith(
        { ...at, claimId: next.claimId },
        'person-1',
      );
      expect(await stored()).toMatchObject({ claimId: next.claimId });
      listing = fetched([old]);
      expect((await open())?.claim).toEqual({ ...old, usable: true });
    });

    it('hands on only the newest account list, never one a change made stale', async () => {
      const listener = jest.fn();
      accountMcpConnections.subscribeMcpScopeAccounts(listener);
      jest
        .spyOn(canopyCloud, 'assertCanopyCloudCapability')
        .mockResolvedValue(undefined);
      const answers: ((claimed: McpScopeClaim[]) => void)[] = [];
      jest.spyOn(canopyCloud, 'requestCanopyCloudJson').mockImplementation(
        () =>
          new Promise((resolve) => {
            answers.push((claimed) =>
              resolve({
                connections: [],
                scopeAccounts: { accountId: 'person-1', claims: claimed },
              }),
            );
          }),
      );
      const ask = async (): Promise<{ answered: Promise<unknown> }> => {
        accountMcpConnections.invalidateAccountMcpConnections();
        const answered = accountMcpConnections.listAccountMcpConnections();
        await settle();
        return { answered };
      };
      try {
        const first = await ask();
        const second = await ask();
        answers[1]([]);
        await second.answered;
        answers[0]([claim('default')]);
        await first.answered;
        expect(listener.mock.calls).toEqual([
          [expect.objectContaining({ claims: [] })],
        ]);
      } finally {
        accountMcpConnections.subscribeMcpScopeAccounts(() => undefined);
        accountMcpConnections.invalidateAccountMcpConnections();
      }
    });
  });

  describe('chats that come back', () => {
    const task = (worktreeId: string): ChatScopeKey => ({
      projectId: PROJECT_ID,
      worktreeId,
    });
    const archive = async (): Promise<void> => {
      await writeJson(getWorkspaceWorkEntriesFilePath(PROJECT_ID), {
        version: 1,
        entries: [{ id: scope.worktreeId, createdAt: CURRENT_AT }],
      });
      await captureWorkEntryArchivedContainer({
        workspaceId: PROJECT_ID,
        entryId: scope.worktreeId,
        entryTitle: 'Archived task',
        entryCreatedAt: CURRENT_AT,
        retentionDays: 7,
      });
    };
    const restored = async (
      settled?: () => Promise<unknown>,
    ): Promise<Record<string, string>> => {
      const result = await restoreArchivedContainer(
        PROJECT_ID,
        scope.worktreeId,
      );
      await settled?.();
      if (result.kind !== 'work-entry' || !result.restoredEntryId)
        throw new Error('Not a task');
      return runs(undefined, task(result.restoredEntryId));
    };
    const fillDuring = (
      method: 'importStorageScope' | 'copyStorageChats',
      choice: McpScopeClaim,
    ): (() => Promise<unknown>) => {
      let fill: Promise<unknown> | undefined;
      const target = service();
      const save = target[method].bind(target);
      jest
        .spyOn(target, method)
        .mockImplementationOnce(async (...args: unknown[]) => {
          fill = outsideW5LockFreeStep(() => read([choice]));
          await Promise.race([
            fill,
            new Promise((resolve) => setTimeout(resolve, 250)),
          ]);
          await Reflect.apply(save, target, args);
        });
      return () => fill ?? Promise.reject(new Error('Nothing was saved'));
    };
    beforeEach(async () => {
      await writeJson(join(getWorkspacesRootDir(), 'index.json'), {
        version: 1,
        workspaces: [
          {
            id: PROJECT_ID,
            name: 'Chat project',
            type: 'cowork',
            color: '#38BDF8',
          },
        ],
      });
      await readAllSidebarItems();
      const createRoute = chatScopeRoute.createChatScopeRoute;
      jest
        .spyOn(chatScopeRoute, 'createChatScopeRoute')
        .mockImplementation((options) => ({
          ...createRoute(options),
          importArchivedContainer: async (
            to,
            from,
            returning,
          ): Promise<void> => {
            const { projectId } = to;
            const [tabsFile, archivesFile, storage] =
              await outsideW5LockFreeStep(() =>
                Promise.all([
                  archivedContainers.readArchivedContainerChats(
                    projectId,
                    from,
                  ),
                  archivedContainers.readArchivedContainerChatArchives(
                    projectId,
                    from,
                  ),
                  archivedContainers.getArchivedContainerChatStorage(
                    projectId,
                    from,
                  ),
                ]),
              );
            const files = returningChatFiles(
              { tabsFile, archivesFile },
              returning,
              { projectId, from, to: to.worktreeId },
            );
            if (!files) throw new Error('Not the chats the archive holds');
            await service().importStorageScope(
              to,
              storage,
              files.tabsFile,
              files.archivesFile,
            );
          },
        }));
    });

    it('keeps the accounts of chats restored after a first fill', async () => {
      await seed(
        [
          tab('none'),
          tab('picked', picked('acct-b')),
          tab('off', off('acct-x')),
        ],
        [tab('archived-off', off('acct-x')), tab('archived-none')],
      );
      await archive();
      await read([claim('default')]);
      expect(await restored()).toEqual({
        none: 'default',
        picked: 'acct-b',
        off: '',
        'archived-off': '',
        'archived-none': 'default',
      });
    });

    it.each<[string, () => Promise<unknown>, Record<string, string>]>([
      [
        'keeps the earlier account a restored chat ran beside its own choice',
        (): Promise<unknown> => read([claim('acct-b')]),
        { none: 'acct-b', chose: 'default' },
      ],
      [
        'never takes another connection for the account a restored chat ran',
        async (): Promise<void> => {
          await read([], { connectionIds: [] });
          await read([{ ...claim('default'), connectionId: id(9) }], {
            connectionIds: [id(9)],
          });
          expect(await defaults()).toEqual(['default']);
        },
        { none: 'default', chose: '' },
      ],
    ])('%s', async (_name, meanwhile, expected) => {
      await read([claim('default')]);
      await seed([tab('none'), tab('chose', off('acct-x'))]);
      expect(await runs()).toEqual({ none: 'default', chose: 'default' });
      await archive();
      await meanwhile();
      expect(await restored()).toEqual(expected);
    });

    it('turns the filled account off for a chat whose older archive has no record', async () => {
      await seed([tab('none'), tab('off', off('acct-x'))]);
      await archive();
      const file = getArchivedContainerManifestPath(
        PROJECT_ID,
        scope.worktreeId,
      );
      const { projectMcpServers, ...saved } = await readRecord(file);
      expect(projectMcpServers).toBeDefined();
      await writeJson(file, saved);
      await read([claim('default')]);
      expect(await restored()).toEqual({ none: 'default', off: '' });
    });

    it('rolls back a restore that fails partway, and restores again with the rule after a fill', async () => {
      await seed([tab('off', off('acct-x'))]);
      await archive();
      jest
        .spyOn(service(), 'importStorageScope')
        .mockImplementationOnce(() =>
          updateWorkspaceConfig(PROJECT_ID, () => undefined),
        );
      await expect(restored()).rejects.toThrow("can't be taken while");
      const settled = fillDuring('importStorageScope', claim('default'));
      const commitArchive = archivedContainers.commitArchivedContainer;
      let failed = false;
      jest
        .spyOn(archivedContainers, 'commitArchivedContainer')
        .mockImplementation((container) => {
          if (failed || !container.restoredTo) return commitArchive(container);
          failed = true;
          return Promise.reject(new Error('crashed before the commit'));
        });
      await expect(restored()).rejects.toThrow('crashed before the commit');
      await settled();
      expect(await defaults()).toEqual(['default']);
      expect(await restored()).toEqual({ off: '' });
    });

    it('lets a fill that waited for a restore keep the restored chats', async () => {
      await seed([tab('none'), tab('off', off('acct-x'))]);
      await archive();
      const settled = fillDuring('importStorageScope', claim('default'));
      expect(await restored(settled)).toEqual({ none: 'default', off: '' });
    });

    it("saves an agent's branch through the same step", async () => {
      const chose = tab('off', off('acct-x'));
      await seed([chose]);
      const before = await readMcpServersBefore(PROJECT_ID);
      await read([claim('default')]);
      await saveReturningChats(PROJECT_ID, before, (keep) =>
        service().copyStorageChats(
          scope,
          task('agent-branch'),
          {
            version: 1,
            tabs: [keep({ ...chose, id: 'agent-branch', messages: [] })],
            activeTabId: 'agent-branch',
          },
          { version: 1, archived: [] },
          { 'agent-branch': chose.id },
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
    });

    it("keeps a branched chat's choice while a fill runs, from its source and not a window's older copy, and no guess about its session", async () => {
      const session = {
        sdkSessionId: 'session-old',
        guessedSdkSessionId: 'session-old',
      };
      const chose = {
        ...tab('off', off('acct-x')),
        providerType: 'ollama' as const,
        executionHarness: 'claude' as const,
        ...session,
      };
      await seed([chose]);
      const stored = async (at: ChatScopeKey): Promise<unknown> =>
        (await service().getCompatibilityTabs(at)).tabs[0];
      expect(await stored(scope)).toMatchObject(session);
      const branch = async (
        destination: string,
        options: {
          chat?: PersistedChatTab;
          remoteCaller?: boolean;
          meanwhile?: () => Promise<unknown>;
          settled?: () => Promise<unknown>;
        } = {},
      ): Promise<Record<string, string>> => {
        const { chat, remoteCaller, meanwhile, settled } = options;
        await forkOpenWorktreeTabs(
          {
            projectId: PROJECT_ID,
            sourceWorktreeId: scope.worktreeId,
            destinationWorktreeId: destination,
            forkPanelLayout: false,
            ...(chat
              ? {
                  selectedTab: {
                    sourceTabId: chat.id,
                    destinationTab: { ...chat, id: 'branched', messages: [] },
                  },
                  remoteCaller,
                }
              : {}),
          },
          {
            nextId: () => 'branched',
            resolveCwd: () => getWorkspaceDir(PROJECT_ID),
            getCurrentBranch: async () => {
              await meanwhile?.();
              return 'main';
            },
          },
        );
        await settled?.();
        return runs(undefined, task(destination));
      };
      const fill = (): Promise<unknown> => read([claim('default')]);
      expect(await branch('copied', { meanwhile: fill })).toEqual({
        branched: '',
      });
      const copied = await stored(task('copied'));
      expect(copied).toMatchObject({ sdkSessionId: 'session-old' });
      expect(copied).not.toHaveProperty('guessedSdkSessionId');
      expect(await defaults()).toEqual(['default']);
      expect(await branch('window', { chat: chose })).toEqual({ branched: '' });
      const remote = { ...chose, ...picked('acct-b') };
      expect(
        await branch('remote', { chat: remote, remoteCaller: true }),
      ).toEqual({ branched: 'acct-b' });
      const settled = fillDuring('copyStorageChats', claim('acct-b'));
      expect(await branch('waited', { settled })).toEqual({ branched: '' });
      expect(await defaults()).toEqual(['acct-b']);
    });

    it("keeps the choice of a chat resumed from a Chat project's older archive", async () => {
      const expected = { 'old-off': '', 'old-none': 'default' };
      for (const chat of [tab('old-off', off('acct-x')), tab('old-none')])
        await writeArchiveSnapshot(
          PROJECT_ID,
          chat.id,
          snapshot(PROJECT_ID, chat),
        );
      await seed([tab('starter')]);
      await read([claim('default')]);
      await restart();
      await serveChats();
      registerStandaloneChatHandlers();
      for (const [chatId, account] of Object.entries(expected)) {
        const answer = await invoke(IPC_CHANNELS.standaloneChatResumeArchive, {
          projectId: PROJECT_ID,
          chatId,
          mode: 'resume',
          destinationEntryId: scope.worktreeId,
        });
        const resumed = isRecord(answer) && isRecord(answer.tab) && answer.tab;
        if (!resumed) throw new Error('Nothing resumed');
        expect((await runs())[String(resumed.id)]).toBe(account);
      }
    });

    it("leaves a Chat project's defaults alone unless its preset's plugins change", async () => {
      const preset = (configId: string): StandaloneProjectPreset => ({
        id: 'preset',
        name: 'Preset',
        pluginSelections: {
          ...selections(),
          mcpServerRefs: [{ serverId: 'notion', configId }],
        },
      });
      const save = async (
        request: Omit<UpdateChatProjectRequest, 'projectId'>,
        expected: string[],
      ): Promise<void> => {
        await updateCoworkWorkspace({ projectId: PROJECT_ID, ...request });
        expect(await servers()).toEqual(expected);
      };
      await save({ presets: [preset('default')], defaultPresetId: 'preset' }, [
        'notion:default',
      ]);
      await read([claim('default')]);
      await save({ description: 'Only words' }, [
        'notion:default',
        'linear:default',
      ]);
      await save(
        {
          presets: [preset('default')],
          defaultPluginSelections: selections('acct-b'),
        },
        ['linear:acct-b'],
      );
      await save({ description: 'More words' }, ['linear:acct-b']);
      await save({ presets: [preset('acct-c')] }, ['notion:acct-c']);
    });

    const daemonDefaults = async (
      defaultPluginSelections: ChatTabPluginSelections,
    ): Promise<void> => {
      const preimages: unknown[] = [];
      const unregisterRoute = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: () =>
            Promise.resolve(
              standIn({
                signal: new AbortController().signal,
                manifest: {
                  has: (_kind: string, operation: string) =>
                    operation === 'core.workspace.plugins.update',
                },
                instruction: standIn(
                  async (
                    _operation: string,
                    params: { change: { defaultPluginSelections: unknown } },
                    call: { metadata: { pluginDefaultsPreimage?: string } },
                  ) => {
                    const raw = await manifest();
                    preimages.push(
                      call.metadata.pluginDefaultsPreimage ===
                        createHash('sha256').update(raw).digest('hex'),
                    );
                    await writeJson(manifestPath(), {
                      ...(await readRecord(manifestPath())),
                      defaultPluginSelections:
                        params.change.defaultPluginSelections,
                    });
                    return { workspaceId: PROJECT_ID, written: true };
                  },
                ),
              }),
            ),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await projectedWorkspaceGuardedCommands({
          dispatcher: standIn({
            instruction: () => Promise.reject(new Error('Decided in process.')),
          }),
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

    it.each<[string, (chosen: ChatTabPluginSelections) => Promise<void>]>([
      ['the background service', daemonDefaults],
      [
        'this app',
        (chosen): Promise<void> =>
          updateCoworkWorkspace({
            projectId: PROJECT_ID,
            defaultPluginSelections: chosen,
          }),
      ],
    ])(
      "keeps each chat's accounts when %s saves a Chat project's explicit defaults",
      async (_who, save) => {
        await read([claim('default')]);
        await seed([
          tab('inherits'),
          tab('older', older),
          tab('older-turned-off', { ...older, ...off('default') }),
          tab('older-picked', { ...older, ...picked('default') }),
          tab('chose', picked('acct-c')),
        ]);
        await save(selections('acct-b'));
        expect(await defaults()).toEqual(['acct-b']);
        expect(await runs()).toEqual({
          inherits: 'acct-b',
          older: 'acct-b',
          'older-turned-off': 'acct-b',
          'older-picked': 'acct-b',
          chose: 'acct-c',
        });
      },
    );

    it("keeps another scope's fill, and stores no account ref, when the background service saves a Chat project's explicit defaults", async () => {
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
      const fill = (await readWorkspaceConfig(PROJECT_ID)).mcpScopeFills?.[
        'person-1'
      ]?.[SERVER];
      const mcpScopeFills = {
        'person-1': {
          [SERVER]: { ...fill, scopeKey: `org:${ORGANIZATION}` },
        },
      };
      await writeJson(manifestPath(), {
        ...(await readRecord(manifestPath())),
        mcpScopeFills,
      });
      expect(await defaults()).toEqual([]);
      const legacy = `account:${CONNECTIONS['acct-b']}`;
      try {
        await daemonDefaults({
          ...selections(),
          mcpServerRefs: [
            ...refs('acct-c'),
            { serverId: legacy, configId: 'acct-b' },
          ],
        });
        expect(await servers()).toEqual(['linear:acct-c', 'linear:acct-b']);
      } finally {
        mockAccountMcpConnections = undefined;
      }
      expect(await manifest()).not.toContain('account:');
      expect(await readRecord(manifestPath())).toMatchObject({ mcpScopeFills });
    });
  });
});

describe('archived chats, read and changed where they are stored', () => {
  jest.setTimeout(60_000);
  const scope = {
    projectId: 'archive-route-workspace',
    worktreeId: 'archive-route-worktree',
  };
  const request = { ...scope, chatId: ARCHIVE_ID, fullTranscript: true };
  const chatTab = (
    chatId: string,
    fields: Partial<PersistedChatTab> = {},
  ): PersistedChatTab => ({
    id: chatId,
    title: chatId,
    createdAt: CURRENT_AT,
    providerType: 'claude',
    messages: [message(`${chatId}-prompt`, 'Archived prompt', 'user')],
    ...fields,
  });
  const daemonTab = chatTab(ARCHIVE_ID, { title: 'Daemon archive' });
  const localTab = chatTab(ARCHIVE_ID, { title: 'Local archive' });
  type Caller = CanopyCallerDescriptor;
  interface Context {
    caller: Caller;
    requestId: string;
    signal: AbortSignal;
    metadata: object;
  }
  const windowCaller = (
    senderId: number,
    grants: Caller['grants'] = ['core.chat.read'],
  ): Caller => ({
    principalId: 'local-desktop-user',
    clientInstanceId: `electron-web-contents:${String(senderId)}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants,
  });
  const failure = (
    kind: ConstructorParameters<typeof CanopyClientError>[0]['kind'],
    more: Partial<ConstructorParameters<typeof CanopyClientError>[0]> = {},
  ): CanopyClientError =>
    new CanopyClientError({
      kind,
      message: 'Refused there.',
      retry: { kind: 'never' },
      ...more,
    });
  const refusal = (kind: string): object => ({ payload: { kind } });
  const context = (caller: Caller, metadata = {}): Context => ({
    caller,
    requestId: 'test',
    signal: new AbortController().signal,
    metadata,
  });

  const saveWorkspace = async (contents: unknown): Promise<void> =>
    writeJson(
      join(getWorkspaceDir(scope.projectId), 'workspace.json'),
      contents,
    );
  const workspaceOf = (type: string): object => ({
    version: 1,
    type,
    repos: [],
  });

  const attached = (at = scope): string =>
    join(
      at.projectId === APP_ADVISOR_PROJECT_ID
        ? sharedBotAttachmentsDirCandidates()[0]
        : getWorktreeAttachmentsDir(at.projectId, at.worktreeId),
      'photo-1.png',
    );
  const shownTab = (at = scope): PersistedChatTab => ({
    ...daemonTab,
    messages: [{ ...daemonTab.messages[0], attachmentPaths: [attached(at)] }],
  });
  function routeTo(
    route: 'daemon' | 'in_process',
    platform: 'darwin' | 'linux' | 'win32' = 'darwin',
  ): {
    query: jest.Mock<Promise<unknown>, [string, unknown]>;
    get: jest.Mock;
    local: jest.SpyInstance;
  } {
    let asked = scope;
    const query = jest.fn<Promise<unknown>, [string, unknown]>(
      (operation, sent) => {
        if (operation === 'core.chat.archive.get')
          asked = stub<typeof scope>(sent);
        return Promise.resolve(
          operation === 'core.chat.archives.list'
            ? { archives: [] }
            : operation === 'core.chat.storedAttachments.get'
              ? {
                  messages: [
                    {
                      messageId: daemonTab.messages[0].id,
                      ...storedAttachmentsOf({
                        attachmentPaths: [attached(asked)],
                      }),
                    },
                  ],
                  unknownMessageIds: [],
                }
              : { tab: daemonTab },
        );
      },
    );
    const { signal } = new AbortController();
    const get = jest.fn().mockResolvedValue({ client: { query, signal } });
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
    return { query, get, local };
  }

  const admit = (resolveCaller: () => Caller = () => windowCaller(1)): void =>
    registerChatPersistenceHandlers(undefined, standIn({ resolveCaller }));
  const readArchive = (more: object = {}): Promise<unknown> =>
    invoke(IPC_CHANNELS.chatReadArchive, { ...request, ...more });
  const appliedWrite = (): jest.Mock<
    Promise<{ outcome: 'applied'; commandId: string; revision: number }>,
    [DaemonRoutedLifecycle]
  > =>
    jest.fn(({ params }: DaemonRoutedLifecycle) =>
      Promise.resolve({
        outcome: 'applied' as const,
        commandId: params.commandId,
        revision: 3,
      }),
    );
  async function withRuntime(
    options: Parameters<typeof DesktopRuntimeModule.createDesktopRuntime>[0],
    use: (
      dispatcher: ReturnType<typeof DesktopRuntimeModule.createDesktopRuntime>,
    ) => Promise<void>,
  ): Promise<void> {
    const resolveCaller = (): Caller => windowCaller(1, ['core.chat.write']);
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const dispatcher = createDesktopRuntime(options);
    try {
      registerChatPersistenceHandlers(undefined, {
        dispatcher,
        resolveCaller,
        resolveRelaySurface: jest.fn(),
      });
      await use(dispatcher);
    } finally {
      await dispatcher.shutdown();
    }
  }
  async function giveChatsToDaemon(): Promise<void> {
    resetChatStateServiceForTests();
    const storage = await import('@canopy/core-runtime/storage');
    const { AGENT_HOST_NAMESPACES } =
      await import('@canopy/core-runtime/node/agent/hosting');
    jest.spyOn(storage, 'STORAGE_OWNERSHIP', 'get').mockReturnValue(
      stub<typeof storage.STORAGE_OWNERSHIP>([
        ...storage.STORAGE_OWNERSHIP,
        ...AGENT_HOST_NAMESPACES.map((id): StorageOwnershipRow => ({
          id,
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip',
        })),
      ]),
    );
  }
  const daemonOwned = {
    name: 'StorageWriteRefusedError',
    namespaceId: 'chat_storage_v2',
    writer: 'electron_main',
    reason: 'daemon_owned',
  };
  const fromPairedComputer = async (): Promise<jest.SpyInstance> =>
    jest
      .spyOn(
        await import('../remote-control/host/bridge-window'),
        'isRemoteBridgeSender',
      )
      .mockReturnValue(true);

  let searchUpdates:
    | jest.SpiedFunction<typeof daemonSearchRoute.followDaemonSearchUpdates>
    | undefined;
  beforeEach(async () => {
    await prepareFixture();
    await saveWorkspace(workspaceOf('single-repo'));
    registerWorkspaceTypes(new Map());
  });
  afterEach(async () => {
    for (const result of searchUpdates?.mock.results ?? [])
      if (result.type === 'return') result.value();
    searchUpdates = undefined;
    jest.restoreAllMocks();
    registerWorkspaceTypes(new Map());
    await cleanupFixture();
  });

  const CHANGES = [
    IPC_CHANNELS.chatRestoreArchive,
    IPC_CHANNELS.chatMarkArchiveRead,
    IPC_CHANNELS.chatMarkAllArchivesRead,
  ];

  it.each([
    ['darwin', 'single-repo', []],
    ['linux', 'multi-repo', [[scope.projectId, 'cowork']]],
    ['win32', 'single-repo', [[scope.projectId, 'cowork']]],
  ] as const)(
    'read, restore and mark read only through the background service on %s for a %s project',
    async (platform, type, types) => {
      await saveWorkspace(workspaceOf(type));
      const { query, local } = routeTo('daemon', platform);
      registerWorkspaceTypes(new Map<string, WorkspaceType>(types));
      await giveChatsToDaemon();
      const write = appliedWrite();
      const live = { ...daemonTab, title: 'Restored', pinned: true };
      const command = jest.spyOn(ChatStateService.prototype, 'command');
      const summaries = jest.spyOn(
        ChatStateService.prototype,
        'getCompatibilityArchives',
      );
      await withRuntime(
        {
          chatStateReadRoute: { route: () => 'daemon' },
          chatLifecycleRoute: { platform: () => platform, daemon: { write } },
        },
        async ({ daemonChatStatePort: port }) => {
          if (!port) throw new Error('Expected the daemon chat state port');
          const committed = jest.spyOn(port, 'getState');
          const commits = (tab: PersistedChatTab): unknown =>
            committed.mockResolvedValueOnce({
              schemaVersion: 1,
              ...scope,
              revision: 3,
              archives: [],
              runtimeByChatId: {},
              queue: [],
              tabsFile: { version: 1, activeTabId: tab.id, tabs: [tab] },
            });
          await expect(readArchive()).resolves.toEqual({ tab: shownTab() });
          await expect(
            invoke(IPC_CHANNELS.chatLoadArchives, scope),
          ).resolves.toEqual([]);
          expect(query.mock.calls.map(([operation]) => operation)).toEqual([
            'core.chat.archive.get',
            'core.chat.storedAttachments.get',
            'core.chat.archives.list',
          ]);
          expect(query.mock.calls[0][1]).toEqual(request);
          expect(query.mock.calls[2][1]).toEqual(scope);
          commits(live);
          for (const [index, channel] of CHANGES.entries())
            await expect(invoke(channel, request)).resolves.toEqual(
              index === 0 ? { tab: live } : [],
            );
          expect(committed.mock.calls).toEqual([[scope]]);
          expect(write.mock.invocationCallOrder[0]).toBeLessThan(
            committed.mock.invocationCallOrder[0],
          );
          expect(
            write.mock.calls.map(([{ operation, params }]) => [
              operation,
              params.action.type,
            ]),
          ).toEqual([
            ['core.chat.archive', 'chat.restore_archive'],
            ['core.chat.update', 'chat.mark_archive_read'],
            ['core.chat.update', 'chat.mark_all_archives_read'],
          ]);
          commits({ ...live, id: 'other' });
          await expect(
            invoke(IPC_CHANNELS.chatRestoreArchive, request),
          ).rejects.toThrow('Archived chat could not be restored');
          for (const channel of CHANGES) {
            write.mockRejectedValueOnce(failure('unavailable'));
            await expect(invoke(channel, request)).rejects.toMatchObject(
              refusal('unavailable'),
            );
          }
          write.mockClear();
          query.mockRejectedValueOnce(failure('not_found'));
          await expect(
            invoke(IPC_CHANNELS.chatRestoreArchive, request),
          ).rejects.toThrow('Archived chat not found');
          expect(write).not.toHaveBeenCalled();
        },
      );
      for (const inProcess of [local, command, summaries])
        expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['archives', 'in_process', daemonOwned],
    ['commands', 'daemon', refusal('capability_unavailable')],
  ] as const)(
    'refuse a change, and never write it in this app, when %s are not routed to the background service',
    async (_what, archives, refused) => {
      const { local } = routeTo(archives);
      await giveChatsToDaemon();
      const command = jest.spyOn(ChatStateService.prototype, 'command');
      const write = appliedWrite();
      await withRuntime(
        {
          chatStateReadRoute: { route: () => 'daemon' },
          chatLifecycleRoute: {
            route: () => 'in_process',
            daemon: { write },
          },
        },
        async ({ daemonChatStatePort: port }) => {
          if (!port) throw new Error('Expected the daemon chat state port');
          const fallback = jest.spyOn(port, 'command');
          const read = jest.spyOn(port, 'getState');
          for (const channel of CHANGES)
            await expect(invoke(channel, request)).rejects.toMatchObject(
              refused,
            );
          for (const reached of [write, read, fallback, command, local])
            expect(reached).not.toHaveBeenCalled();
        },
      );
    },
  );

  it('are read from the background service in every kind of project, and nowhere for a scope it does not serve', async () => {
    const { get, query, local } = routeTo('daemon');
    admit();
    for (const at of [
      {
        projectId: STANDALONE_CHAT_PROJECT_ID,
        worktreeId: COWORK_HOME_WORKTREE_ID,
      },
      { projectId: 'pipeline-editor' },
      { projectId: `${BOT_PROJECT_ID_PREFIX}archive-bot` },
    ])
      await expect(readArchive(at)).rejects.toMatchObject(daemonOwned);
    expect(get).not.toHaveBeenCalled();

    const cowork = {
      projectId: PROJECT_ID,
      worktreeId: ENTRY_ID,
      chatId: ENTRY_ARCHIVE_ID,
    };
    for (const cached of ['cowork', 'multi-repo', undefined] as const) {
      registerWorkspaceTypes(new Map(cached && [[PROJECT_ID, cached]]));
      for (const at of [cowork, { projectId: APP_ADVISOR_PROJECT_ID }]) {
        query.mockClear();
        await expect(readArchive(at)).resolves.toEqual({
          tab: shownTab({ ...scope, ...at }),
        });
        expect(query.mock.calls[0].slice(0, 2)).toEqual([
          'core.chat.archive.get',
          { ...request, ...at },
        ]);
      }
      await expect(
        invoke(IPC_CHANNELS.chatLoadArchives, cowork),
      ).resolves.toEqual([]);
    }
    expect(local).not.toHaveBeenCalled();
  });

  it('are read nowhere for a malformed chat ID or a project that cannot be verified', async () => {
    const { get, local } = routeTo('daemon');
    admit();
    const manifests = getWorkspaceManifestRepository();
    const read = jest.spyOn(manifests, 'read');
    await expect(readArchive({ chatId: '../archive' })).rejects.toThrow(
      'Invalid chatId',
    );
    expect(read).not.toHaveBeenCalled();
    const unverified = (): Promise<void> =>
      expect(readArchive()).rejects.toMatchObject(
        refusal('failed_precondition'),
      );
    read.mockRejectedValueOnce(new Error('disk gone'));
    await unverified();
    const file = join(getWorkspaceDir(scope.projectId), 'workspace.json');
    for (const contents of [
      '{"version":1,',
      JSON.stringify(workspaceOf('galaxy')),
      '{"version":1,"repos":[]}',
      '{"version":2,"type":"single-repo"}',
    ]) {
      await writeFile(file, contents);
      await unverified();
    }
    await rm(file);
    await unverified();
    expect(get).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it('are refused to a paired computer or another window before the background service is reached', async () => {
    const { get, query, local } = routeTo('daemon');
    const files = jest.mocked(daemonAccess.getElectronDaemonFilesContext);
    const refused = (): Promise<void> =>
      expect(readArchive()).rejects.toMatchObject(
        refusal('capability_unavailable'),
      );
    const replayed = await fromPairedComputer();
    admit();
    await refused();
    replayed.mockRestore();
    for (const resolveCaller of [
      (): Caller => ({
        ...windowCaller(1),
        principalId: 'remote-device:phone-1',
        clientInstanceId: 'remote-bridge:1',
      }),
      (): Caller => windowCaller(2),
      (): never => {
        throw new Error('Untracked sender.');
      },
    ]) {
      admit(resolveCaller);
      await refused();
    }
    for (const reached of [get, files, query, local])
      expect(reached).not.toHaveBeenCalled();
  });

  it('show images and file mentions with no host path, and keep a refusal final', async () => {
    const { query, local } = routeTo('daemon');
    admit();
    const mention = {
      type: 'file_references',
      references: [{ repoName: 'Attachments', kind: 'attachment' }],
    };
    const prompt = { id: 'prompt', role: 'user', timestamp: 1 };
    query.mockResolvedValueOnce(
      CoreChatArchiveGetResultSchema.parse({
        tab: {
          id: ARCHIVE_ID,
          title: 'Daemon archive',
          createdAt: CURRENT_AT,
          messages: [
            {
              ...prompt,
              blocks: [{ type: 'text', text: 'See the attachment' }, mention],
            },
            {
              id: 'image',
              role: 'assistant',
              timestamp: 2,
              blocks: [{ type: 'image', alt: 'Screenshot' }],
            },
          ],
          transcriptWindow: {
            totalMessages: 2,
            transcriptRevision: 2,
            latestHumanMessage: { ...prompt, blocks: [mention] },
          },
        },
      }),
    );
    const { tab } = stub<{ tab: PersistedChatTab }>(await readArchive());
    const shown = {
      type: 'file_references',
      references: [
        {
          displayPath: '',
          absolutePath: '',
          repoName: 'Attachments',
          kind: 'attachment',
        },
      ],
    };
    expect(tab).toMatchObject({
      messages: [
        { blocks: [{ type: 'text', text: 'See the attachment' }, shown] },
        { blocks: [{ type: 'image', path: '', alt: 'Screenshot' }] },
      ],
      transcriptWindow: { latestHumanMessage: { blocks: [shown] } },
    });
    expect(userMessageCopyText({ blocks: tab.messages[0]?.blocks ?? [] })).toBe(
      'See the attachment',
    );
    expect(buildHandoffConversationText(tab.messages)).toBe(
      'User: See the attachment',
    );
    query.mockRejectedValueOnce(
      failure('not_found', { code: 'core.chat.archive.get.notFound' }),
    );
    await expect(readArchive()).rejects.toThrow(/^Archived chat not found$/);
    query.mockRejectedValueOnce(
      failure('failed_precondition', {
        code: 'core.chat.archive.get.invalidState',
      }),
    );
    await expect(readArchive()).rejects.toMatchObject(
      refusal('failed_precondition'),
    );
    expect(local).not.toHaveBeenCalled();
  });

  it('keep refusals with the same wording apart in the window, offering no retry when it cannot tell', async () => {
    jest.doMock('../ipc/app-error-policy', () => ({
      ipcShowsRawErrorDetail: (): boolean => false,
    }));
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const preload = await import('../../preload/ipc-app-errors');
    const { query } = routeTo('daemon');
    admit();
    const inWindow = (channel: string, error: unknown): Error => {
      try {
        preload.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
          ),
        );
      } catch (restored) {
        if (restored instanceof Error) return restored;
      }
      throw new Error('Expected a restored rejection');
    };
    const code = 'core.chat.archive.get.invalidState' as const;
    const failures = [
      { status: 'failed_precondition', code, retry: { kind: 'never' } },
      {
        status: 'unavailable',
        retry: { kind: 'same_request', delayMs: 250 },
      },
      {
        status: 'unavailable',
        retry: { kind: 'same_request', delayMs: 900 },
      },
    ] as const;
    const restored: Error[] = [];
    for (const { status, ...more } of failures) {
      query.mockRejectedValueOnce(
        failure(status, { ...more, message: 'RAW detail' }),
      );
      restored.push(
        inWindow(
          IPC_CHANNELS.chatReadArchive,
          await readArchive().catch((error: unknown) => error),
        ),
      );
    }
    expect(new Set(restored.map((error) => error.message)).size).toBe(3);
    for (const [index, { message: text }] of restored.entries()) {
      expect(text).not.toContain('RAW');
      expect(preload.resolveIpcOperationFailure(text)).toEqual(failures[index]);
    }
    const [first, second] = [
      { kind: 'never' as const },
      { kind: 'same_request' as const },
    ].map((retry) =>
      inWindow(
        IPC_CHANNELS.chatLoadArchives,
        failure('unavailable', { retry }),
      ),
    );
    expect(first.message).toBe(second.message);
    expect(preload.resolveIpcOperationFailure(second.message)).toBeUndefined();

    const renderer = await import('../../renderer/src/lib/ipc-app-error');
    const { operationRetryAdviceFor } =
      await import('@canopy/protocol/app-errors');
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ErrorBanner } = await import('@canopy/ui-shared/components');
    const original = Reflect.get(globalThis, 'window');
    Reflect.set(globalThis, 'window', {
      appErrors: {
        resolve: preload.resolveIpcAppError,
        resolveOperationFailure: preload.resolveIpcOperationFailure,
        hasConflictingOperationFailures: preload.hasIpcOperationFailureConflict,
      },
    });
    try {
      const unsure = renderer.resolveIpcAppError(second);
      if (!unsure) throw new Error('Expected a resolved AppError');
      expect(operationRetryAdviceFor(unsure)).toEqual({ retry: 'unknown' });
      expect(
        operationRetryAdviceFor(renderer.resolveIpcAppError(restored[0])),
      ).toEqual({ retry: 'never' });
      const banner = (error: typeof unsure): string =>
        renderToStaticMarkup(
          createElement(ErrorBanner, {
            error,
            errorSource: 'chat-archives-load',
            className: '',
            onRetry: () => undefined,
          }),
        );
      expect(banner(unsure)).not.toContain('Try again');
      expect(banner({ ...unsure })).toContain('Try again');
    } finally {
      if (original) Reflect.set(globalThis, 'window', original);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it("let only this computer's memory tool search past chats, each match for its own chat and 15 minutes", async () => {
    const { query, get } = routeTo('daemon');
    const { routeMemoryChats } =
      await import('../canopy-runtime/daemon-memory-chats-route');
    const matchId = '11111111-1111-4111-8111-111111111111';
    const local = jest.fn().mockResolvedValue({ hits: [] });
    const {
      'core.memory.chats.search': search,
      'core.memory.chats.excerpt': excerpt,
    } = routeMemoryChats({
      'core.memory.chats.search': local,
      'core.memory.chats.excerpt': jest.fn(),
    });
    const tool: Caller = {
      principalId: 'desktop-agent-memory',
      clientInstanceId: 'desktop-main',
      interfaceKind: 'mcp',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.memory.read'],
    };
    const own = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: 'test',
    };
    const at = { ...own, authorityId: LOCAL_DESKTOP_AUTHORITY_ID };
    const params = { scope: at, query: 'needle', limit: 1 };
    for (const other of [
      { authorityId: 'remote' },
      { principalId: 'other' },
      { clientInstanceId: 'other' },
      { interfaceKind: 'desktop' as const },
    ])
      await search(params, context({ ...tool, ...other }));
    expect(local).toHaveBeenCalledTimes(4);
    expect(get).not.toHaveBeenCalled();

    query
      .mockResolvedValueOnce({ hits: [{ matchId }] })
      .mockResolvedValueOnce({ excerpt: 'match' });
    await search(params, context(tool));
    expect(query.mock.calls[0][1]).toEqual({ ...params, scope: own });
    const open = (chatId: string): ReturnType<typeof excerpt> =>
      excerpt({ matchId, scope: { ...at, chatId } }, context(tool));
    const gone = {
      payload: { code: 'core.memory.chats.matchUnavailable' },
    };
    await expect(open('other')).rejects.toMatchObject(gone);
    await expect(open('test')).resolves.toMatchObject({ excerpt: 'match' });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    await expect(open('test')).rejects.toMatchObject(gone);
    expect(query).toHaveBeenCalledTimes(2);
    query.mockRejectedValueOnce(failure('permission_denied'));
    await expect(search(params, context(tool))).rejects.toMatchObject(
      refusal('permission_denied'),
    );
  });

  describe("found by an agent's search of past chats", () => {
    const REFUSED = { payload: { code: 'core.memory.policyUnavailable' } };
    const tool: Caller = {
      principalId: 'desktop-agent-memory',
      clientInstanceId: 'desktop-main',
      interfaceKind: 'mcp',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.memory.read'],
    };
    type From = readonly [
      workspaceId: string,
      worktreeId: string,
      chat: string,
    ];
    const COWORK: From = [DEFAULT_COWORK_WORKSPACE_ID, 'home', 'cowork-now'];
    const ADVISOR: From = [APP_ADVISOR_PROJECT_ID, 'home', 'advisor-now'];
    const BOT: From = [MEMORY_BOT_PROJECT, 'home', 'bot-now'];
    const REVIEW: From = [
      CODE_REVIEW_CHAT_PROJECT_ID,
      'review-1',
      'review-now',
    ];
    const REPO: From = [MEMORY_REPO_PROJECT, 'wt-1', 'chat-now'];
    let memory: Awaited<ReturnType<typeof startChatMemorySearch>>;
    let local: jest.Mock;
    let find: (from: From, query?: string) => Promise<string[]>;
    beforeEach(async () => {
      const { get } = routeTo('daemon');
      memory = await startChatMemorySearch();
      get.mockImplementation((caller: Caller) =>
        Promise.resolve({
          client: {
            signal: new AbortController().signal,
            query: (operation: string, params: unknown) =>
              memory.query(operation, params, caller),
          },
        }),
      );
      const { routeMemoryChats } =
        await import('../canopy-runtime/daemon-memory-chats-route');
      local = jest.fn().mockResolvedValue({ hits: [] });
      const handlers = routeMemoryChats({
        'core.memory.chats.search': local,
        'core.memory.chats.excerpt': local,
      });
      find = async (
        [workspaceId, worktreeId, chatId],
        query = 'pastneedle',
      ): Promise<string[]> => {
        const from = { workspaceId, worktreeId, chatId };
        const { hits } = await handlers['core.memory.chats.search'](
          { scope: from, query, limit: 10 },
          context(tool),
        );
        for (const { matchId, title } of hits)
          await expect(
            handlers['core.memory.chats.excerpt'](
              { scope: from, matchId },
              context(tool),
            ),
          ).resolves.toMatchObject({
            excerpt: textWith(`${query} written in ${title}`),
          });
        return hits.map(({ title }) => title).sort();
      };
    });
    afterEach(() => memory.close());

    it('are those its own chat may read, and never a draft', async () => {
      for (const [from, titles] of [
        [COWORK, ['cowork-past']],
        [[MEMORY_ORG_COWORK, 'home', 'org-now'], ['org-past']],
        [ADVISOR, ['cowork-now', 'cowork-past']],
        [BOT, ['bot-past']],
        [REVIEW, ['repo-past']],
        [REPO, ['repo-past']],
      ] satisfies [From, string[]][])
        await expect(find(from)).resolves.toEqual(titles);
      await expect(find(BOT, 'livedraft')).resolves.toEqual([]);
      for (const gone of [
        [MEMORY_DELETED_BOT_PROJECT, 'home'],
        [CODE_REVIEW_CHAT_PROJECT_ID, 'review-gone'],
        [PLAN_EXPLORE_CHAT_PROJECT_ID, 'plan-1'],
        ['no-such-project', 'wt-1'],
      ])
        await expect(
          find([gone[0], gone[1], 'chat-now']),
        ).rejects.toMatchObject(REFUSED);
      await expect(
        find(['pipeline-editor', 'home', 'chat-now']),
      ).rejects.toMatchObject(refusal('permission_denied'));
      expect(local).not.toHaveBeenCalled();
    });

    it('are none once Bots or memory are turned off', async () => {
      await memory.setBotsEnabled(false);
      await expect(find(BOT)).rejects.toMatchObject(REFUSED);
      await expect(find(ADVISOR)).resolves.toHaveLength(2);
      await memory.setMemoryEnabled(false);
      await expect(find(COWORK)).rejects.toMatchObject({
        payload: { code: 'core.memory.disabled' },
      });
      expect(local).not.toHaveBeenCalled();
    });

    const paused = {
      projectId: MEMORY_REPO_PROJECT,
      worktreeId: 'wt-1',
      state: 'paused',
    };
    it.each<[string, () => Promise<void>]>([
      [
        "another review's entry is malformed",
        (): Promise<void> => memory.setReview('review-2', { projectId: 5 }),
      ],
      [
        "another review's state is unknown",
        (): Promise<void> => memory.setReview('review-2', paused),
      ],
      [
        'its own state is unknown',
        (): Promise<void> => memory.setReview('review-1', paused),
      ],
      [
        'the list of projects is damaged',
        (): Promise<void> => memory.setWorkspaceIndex('damaged'),
      ],
    ])('are none for a code review chat when %s', async (_when, damage) => {
      await damage();
      await expect(find(REVIEW)).rejects.toMatchObject(REFUSED);
      await expect(find(REPO)).resolves.toEqual(['repo-past']);
    });

    it("outside a repository are only for this computer's own app", async () => {
      const ask = (
        [workspaceId, worktreeId, chatId]: From,
        more: Partial<Caller> = {},
      ): Promise<unknown> =>
        memory.query(
          'core.memory.chats.search',
          {
            scope: { workspaceId, worktreeId, chatId },
            query: 'pastneedle',
            limit: 5,
          },
          {
            ...windowCaller(1, ['core.memory.read']),
            clientInstanceId: 'electron-main:memory-chats',
            authorityId: 'daemon',
            ...more,
          },
        );
      for (const other of [
        { principalId: 'remote-device:phone-1' },
        { clientInstanceId: 'remote-bridge:phone-1' },
        { principalId: 'another-client' },
      ]) {
        for (const from of [COWORK, ADVISOR, BOT])
          await expect(ask(from, other)).rejects.toBeInstanceOf(
            CanopyClientError,
          );
        await expect(ask(REPO, other)).resolves.toMatchObject({
          hits: [{ title: 'repo-past' }],
        });
      }
      await expect(ask(BOT)).resolves.toMatchObject({
        hits: [{ title: 'bot-past' }],
      });

      jest
        .spyOn(daemonSearchIndexRoute, 'daemonWritesChatSearchIndex')
        .mockReturnValue(true);
      jest
        .spyOn(localMemoryPolicy, 'resolveLocalMemoryPolicy')
        .mockResolvedValue({
          kind: 'scoped',
          workspaceId: MEMORY_REPO_PROJECT,
          privateMemory: false,
        });
      const { createCoreMemoryChatsAdapter } =
        await import('../canopy-runtime/core-memory-chats-adapter');
      const inThisApp =
        createCoreMemoryChatsAdapter().queries?.['core.memory.chats.search'];
      if (!inThisApp) throw new Error('No chat memory search.');
      const [workspaceId, worktreeId, chatId] = REPO;
      await expect(
        inThisApp(
          {
            scope: { workspaceId, worktreeId, chatId },
            query: 'pastneedle',
            limit: 5,
          },
          context({ ...tool, principalId: 'other' }),
        ),
      ).rejects.toMatchObject(refusal('capability_unavailable'));
    });
  });

  describe('beside synced memory', () => {
    const accountId = '11111111-1111-4111-8111-111111111111';
    const refused = (): CanopyClientError => failure('capability_unavailable');
    const query = jest.fn<Promise<unknown>, [string, unknown]>();
    const instruction = jest.fn<Promise<unknown>, [string, unknown]>();
    const identity = { daemonEpoch: 'first' };
    const useAccount = async (signedIn: boolean): Promise<void> =>
      (
        await import('../memory/local/scope-resolver')
      ).setLocalMemoryReplicaLocator(
        signedIn
          ? {
              signedInAccountId: () => accountId,
              replicaDir: (_account, { scope: kind }) =>
                kind === 'user' ? '/unused/replica' : null,
            }
          : null,
      );
    const own = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    };
    const asked = {
      ...context({
        ...windowCaller(1, []),
        principalId: 'desktop-agent-memory',
        clientInstanceId: 'desktop-main',
        interfaceKind: 'mcp',
      }),
    };
    beforeEach(async () => {
      query.mockReset();
      instruction.mockReset();
      routeTo('daemon').get.mockResolvedValue({
        client: {
          query,
          instruction,
          identity,
          signal: new AbortController().signal,
          manifest: {
            has: () => true,
            schemaRevisions: new Map([
              ['core.memory.search', 2],
              ['core.memory.entry.append', 2],
            ]),
          },
        },
      });
      jest
        .spyOn(daemonHealth.getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(false);
      await useAccount(true);
    });
    afterEach(() => useAccount(false));

    it('a note is never saved twice when its answer is refused or lost', async () => {
      const { appendMemoryEntryInDaemon } =
        await import('../lib/daemon-memory-tools-route');
      const append = (idempotencyKey: string): Promise<unknown> =>
        appendMemoryEntryInDaemon(
          {
            scope: own,
            memory: 'user',
            content: 'note',
            source: { provider: 'test', chatId: 'test' },
            _meta: { idempotencyKey },
          },
          { ...asked, metadata: { idempotencyKey } },
        );
      const unknown = {
        payload: {
          kind: 'unavailable',
          message: textWith('commit status is unknown'),
          retry: { kind: 'never' },
        },
      };
      instruction.mockRejectedValueOnce(refused());
      await expect(append('refused')).rejects.toMatchObject(unknown);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls[0][1]).toMatchObject({
        replicaAccountId: accountId,
      });
      const retry = { kind: 'same_idempotency_key' as const };
      instruction.mockRejectedValue(failure('unavailable', { retry }));
      await expect(append('lost')).rejects.toMatchObject({
        payload: { retry },
      });
      const sent = instruction.mock.calls.length;
      identity.daemonEpoch = 'second';
      await expect(append('lost')).rejects.toMatchObject(unknown);
      expect(instruction).toHaveBeenCalledTimes(sent);
    });

    it('a search refused by a sync is asked again once for the same account, unless it was stopped', async () => {
      const { searchMemoryInDaemon } =
        await import('../lib/daemon-memory-tools-route');
      const search = (signal = asked.signal): Promise<unknown> =>
        searchMemoryInDaemon(
          { scope: own, query: 'needle' },
          { ...asked, signal },
        );
      query
        .mockRejectedValueOnce(refused())
        .mockResolvedValueOnce({ hits: [] });
      await expect(search()).resolves.toEqual({ hits: [] });
      const [[, first], [, second]] = query.mock.calls;
      expect(second).toEqual(first);
      expect(first).toMatchObject({ replicaAccountId: accountId });
      query.mockClear().mockRejectedValue(refused());
      const gone = refusal('capability_unavailable');
      await expect(search()).rejects.toMatchObject(gone);
      expect(query).toHaveBeenCalledTimes(2);
      for (const stop of [
        (abort: () => void): void => abort(),
        (abort: () => void): void => void setImmediate(abort),
      ]) {
        const stopped = new AbortController();
        query.mockClear().mockImplementation(() => {
          stop(() => stopped.abort());
          return Promise.reject(refused());
        });
        await expect(search(stopped.signal)).rejects.toMatchObject(gone);
        expect(query).toHaveBeenCalledTimes(1);
      }
    });
  });

  it("stage a visual there only for this computer's tool, and report a dropped connection as unknown", async () => {
    const { get } = routeTo('daemon');
    const { createCoreChatVisualStageAdapter } =
      await import('../canopy-runtime/core-chat-visual-stage-adapter');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const connection = new AbortController();
    const instruction = jest.fn(() => {
      connection.abort();
      return Promise.reject(new Error('disconnected'));
    });
    get.mockResolvedValue({
      client: { instruction, signal: connection.signal },
    });
    const tool: Caller = {
      principalId: 'desktop-agent-visuals',
      clientInstanceId: 'desktop-main',
      interfaceKind: 'mcp',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      grants: ['core.chat.write'],
    };
    const metadata = { idempotencyKey: 'visual' };
    const stage = async (caller: Caller): Promise<unknown> => {
      const handler =
        createCoreChatVisualStageAdapter().instructions?.[
          'core.chat.visual.stage'
        ];
      if (!handler) throw new Error('Missing visual handler');
      return handler(
        {
          recipient: {
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
            chatId: 'visual-chat',
          },
          visual: {
            visualId: 'vis_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            title: 'Preview',
            html: '<html>Preview</html>',
            maxHeight: 400,
          },
          _meta: metadata,
        },
        context(caller, metadata),
      );
    };
    const local = jest
      .spyOn(ChatStateService.prototype, 'stageVisual')
      .mockRejectedValue(new Error('local'));
    await expect(
      stage({ ...tool, principalId: 'other' }),
    ).rejects.toMatchObject(refusal('failed_precondition'));
    expect(get).not.toHaveBeenCalled();
    await expect(stage(tool)).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(local).toHaveBeenCalledTimes(1);
  });

  it('read an audit transcript there only once its writes have settled, and keep access refusals', async () => {
    const { get, query } = routeTo('daemon');
    const { readAuditTranscriptOnDaemon } =
      await import('../canopy-runtime/daemon-observability-read-route');
    const { getElectronDaemonHealth } =
      await import('../canopy-runtime/electron-daemon-health');
    const { createCoreObservabilityAdapter } =
      await import('../canopy-runtime/core-observability-adapter');
    const { getObservabilityService } = await import('../observability');
    const operation = 'core.observability.audit.transcript.get';
    const startedAt = '2026-12-10T12:00:00.000Z';
    const input = {
      id: `chat:${scope.projectId}/${scope.worktreeId}/chat-1:${startedAt}`,
      startedAt,
      eventType: 'worktree_chat' as const,
    };
    const local = { type: 'not_available' as const };
    const found = { type: 'success', lines: ['entry'] };
    const state = { pendingWrites: true, generation: 1 };
    const read = (): Promise<unknown> =>
      readAuditTranscriptOnDaemon(
        input,
        () => ({ ...state }),
        () => Promise.resolve(local),
      );
    await expect(read()).resolves.toEqual(local);
    state.pendingWrites = false;
    const latched = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(true);
    await expect(read()).rejects.toMatchObject(refusal('unavailable'));
    expect(get).not.toHaveBeenCalled();
    latched.mockReturnValue(false);
    query.mockImplementationOnce(() => {
      state.generation += 1;
      return Promise.resolve(found);
    });
    await expect(read()).resolves.toEqual(local);
    query.mockResolvedValueOnce(found);
    await expect(read()).resolves.toMatchObject(found);
    expect(query.mock.calls[0][0]).toBe(operation);
    query.mockRejectedValueOnce(failure('permission_denied'));
    await expect(read()).rejects.toMatchObject(refusal('permission_denied'));
    jest
      .spyOn(getObservabilityService(), 'readRouteState')
      .mockReturnValue(state);
    query.mockResolvedValueOnce(found);
    await expect(
      createCoreObservabilityAdapter().queries[operation](
        input,
        context({
          ...windowCaller(1, ['core.observability.read']),
          clientInstanceId: 'local-memory-usefulness',
        }),
      ),
    ).resolves.toMatchObject(found);
  });

  it("list and locate a bot's chats there only once it owns their history, and in this app for a paired computer", async () => {
    const { query } = routeTo('daemon');
    const storage = await import('@canopy/core-runtime/storage');
    const runtime = await import('../canopy-runtime/desktop-runtime');
    const entries = await import('../lib/cowork-work-entries');
    const { registerWorkEntryHandlers } = await import('../ipc/work-entries');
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
    await withRuntime(undefined, async (dispatcher) => {
      jest
        .spyOn(runtime, 'getActiveDesktopRuntime')
        .mockReturnValue(dispatcher);
      registerStandaloneChatHandlers();
      registerWorkEntryHandlers();
      const bot = APP_ADVISOR_PROJECT_ID;
      const list = (projectId: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.standaloneChatList, projectId);
      const locate = (): Promise<unknown> =>
        invoke(IPC_CHANNELS.workEntriesResolveChat, {
          projectId: bot,
          chatId: 'test',
        });
      const page = [
        'core.chat.history.records.page',
        expect.objectContaining({ view: 'metadata' }),
      ];
      query.mockResolvedValueOnce({ records: [] });
      await list(bot);
      owned = true;
      query
        .mockResolvedValueOnce({ chats: [] })
        .mockResolvedValueOnce({ records: [] })
        .mockResolvedValueOnce({
          worktreeId: 'found',
          archivedInWorktreeId: null,
        });
      await expect(list(bot)).resolves.toEqual({ chats: [] });
      await list(PROJECT_ID);
      await expect(locate()).resolves.toEqual({
        entryId: 'found',
        archivedInEntryId: null,
      });
      expect(query.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        page,
        ['core.chat.history.list', { projectId: bot, worktreeId: 'global' }],
        page,
        ['core.chat.locate', { scope: { workspaceId: bot }, chatId: 'test' }],
      ]);
      await fromPairedComputer();
      const here = { entryId: null, archivedInEntryId: 'local' };
      jest.spyOn(entries, 'resolveWorkEntryForChat').mockResolvedValue(here);
      await expect(locate()).resolves.toEqual(here);
      expect(query).toHaveBeenCalledTimes(4);
    });
  });

  describe('found in the search palette', () => {
    const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
    const search = (request: object): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatSearchQuery, request);
    const catalog = (request: object): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatSearchCatalog, request);
    let scoping: jest.SpyInstance;
    beforeEach(async () => {
      searchUpdates = jest.spyOn(
        daemonSearchRoute,
        'followDaemonSearchUpdates',
      );
      const contexts = await import('../lib/workspace-context-service');
      scoping = jest
        .spyOn(contexts, 'getWorkspaceScopingContext')
        .mockReturnValue({
          kind: 'organization',
          organizationId: ORGANIZATION,
        });
      const { registerChatSearchHandlers } = await import('../ipc/chat-search');
      registerChatSearchHandlers();
    });

    it('ask only for valid ids within the organization, and answer what the background service found', async () => {
      const { query } = routeTo('daemon', 'win32');
      const rows = ['live', 'cowork-archive', 'plan', 'archived-container'].map(
        (source, index) => ({
          source,
          docId: `doc-${index}`,
          projectId: index === 0 ? APP_ADVISOR_PROJECT_ID : PROJECT_ID,
          worktreeId: 'home',
          chatId: 'chat-1',
          title: source,
          updatedAt: 10 - index,
          messageCount: 1,
        }),
      );
      const results = rows.map((entry) => ({
        ...entry,
        snippet: 'global',
        matchRanges: [],
      }));
      query.mockImplementation((operation) =>
        Promise.resolve(
          operation === 'core.search.catalog'
            ? { entries: rows }
            : { hits: [], results, nextCursor: null, indexRevision: 4 },
        ),
      );
      const hints = {
        linkedPersonalWorkspaceIds: ['linked', '', '../unsafe'],
        chatIds: ['chat-1', '../unsafe'],
      };
      const within = { organizationId: ORGANIZATION };
      await expect(catalog(hints)).resolves.toEqual({ entries: rows });
      await expect(
        search({
          ...hints,
          query: 'needle',
          limit: 500,
          projectId: scope.projectId,
        }),
      ).resolves.toEqual({ results });
      await expect(
        search({ projectId: '../unsafe', query: 'needle' }),
      ).rejects.toThrow();
      await catalog({});
      await search({ query: 'global' });
      expect(query.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        [
          'core.search.catalog',
          {
            scope: within,
            linkedPersonalWorkspaceIds: ['linked'],
            chatIds: ['chat-1'],
          },
        ],
        [
          'core.search.query',
          expect.objectContaining({
            scope: { ...within, workspaceId: scope.projectId },
            query: 'needle',
            limit: 100,
            palette: { linkedPersonalWorkspaceIds: ['linked'] },
          }),
        ],
        [
          'core.search.catalog',
          { scope: within, linkedPersonalWorkspaceIds: [] },
        ],
        [
          'core.search.query',
          expect.objectContaining({ scope: within, query: 'global' }),
        ],
      ]);
      const routed = daemonSearchRoute.routeCoreSearchQueries(
        { queries: { 'core.search.query': jest.fn() } },
        { route: () => 'daemon' },
      );
      await expect(
        routed.queries['core.search.query'](
          {
            scope: within,
            query: 'needle',
            limit: 10,
            cursor: null,
            sources: ['live_chat'],
            palette: { linkedPersonalWorkspaceIds: ['linked'] },
          },
          context({
            ...windowCaller(1, ['core.search.read']),
            principalId: 'ordinary',
          }),
        ),
      ).rejects.toMatchObject(refusal('invalid_argument'));
      expect(query).toHaveBeenCalledTimes(4);
    });

    it('include App Advisor chats, in an organization or not', async () => {
      const { query } = routeTo('daemon');
      const advisor = await startAdvisorSearchEngine();
      const { engine } = advisor;
      query.mockImplementation((operation, params) =>
        operation === 'core.search.catalog'
          ? engine.catalog(standIn(Object.assign({}, params)))
          : engine.query(standIn(Object.assign({}, params)), 'local'),
      );
      try {
        const found = {
          chatId: 'advisor-chat',
          projectId: APP_ADVISOR_PROJECT_ID,
        };
        const needle = { query: 'advisorneedle' };
        for (const kind of ['organization', 'personal']) {
          if (kind === 'personal') scoping.mockReturnValue({ kind });
          for (const at of [{}, { projectId: found.projectId }])
            await expect(search({ ...needle, ...at })).resolves.toMatchObject({
              results: [found],
            });
          for (const ids of [{}, { chatIds: [found.chatId] }])
            await expect(catalog(ids)).resolves.toMatchObject({
              entries: listWith(found),
            });
        }
        await expect(
          search({ ...needle, projectId: `bot--${'0'.repeat(25)}1` }),
        ).resolves.toEqual({ results: [] });
      } finally {
        await advisor.close();
      }
    });

    it("give a paired computer no text of a Bot's memory or delegates, and no Bot chat it cannot check", async () => {
      const { query } = routeTo('daemon');
      const { projectControllerBotMemoryResult } =
        await import('../remote-control/host/controller-bot-memory');
      const advisor = await startAdvisorSearchEngine();
      query.mockImplementation((_operation, params) =>
        advisor.engine.query(stub(params), 'local'),
      );
      const paired = (words: string, found: unknown): Promise<unknown> =>
        projectControllerBotMemoryResult(
          IPC_CHANNELS.chatSearchQuery,
          [{ query: words }],
          found,
          { transcriptPage: jest.fn(), auditTranscriptOrigin: jest.fn() },
        );
      const here = async (
        words: string,
        ...found: object[]
      ): Promise<{ results: object[] }> => {
        const local = await search({ query: words });
        expect(local).toMatchObject({ results: found });
        return stub<{ results: object[] }>(local);
      };
      const none = { results: [] };
      try {
        const chat = await here('advisorneedle', { chatId: 'advisor-chat' });
        await expect(paired('advisorneedle', chat)).resolves.toEqual(chat);
        const ofBot = { projectId: APP_ADVISOR_PROJECT_ID };
        const memory = await here('secretmemo', ofBot, ofBot);
        await expect(paired('secretmemo', memory)).resolves.toEqual(none);
        const near = await search({ query: 'pairedword' });
        expect(JSON.stringify(near)).toContain('secretmemo');
        const cut = await paired('pairedword', near);
        expect(cut).toMatchObject({
          results: [{ chatId: 'memory-excerpt', snippet: '', matchRanges: [] }],
        });
        expect(JSON.stringify(cut)).not.toContain('secretmemo');
        const delegate = await here('delegateword', {
          chatId: 'delegating',
          documentKind: 'chat-child',
        });
        await expect(paired('delegateword', delegate)).resolves.toEqual(none);
        advisor.loseText('advisor-chat');
        await expect(paired('advisorneedle', chat)).resolves.toEqual(none);
        const other = { ...chat.results[0], docId: 'b', projectId: 'project' };
        query.mockRejectedValue(new Error('away'));
        await expect(
          paired('advisorneedle', { results: [...chat.results, other] }),
        ).resolves.toEqual({ results: [other] });
      } finally {
        await advisor.close();
      }
    });
  });
});

describe("a Chat project's archived chat", () => {
  const UNIFIED_ID = 'unified-archive';
  const home = {
    projectId: PROJECT_ID,
    worktreeId: COWORK_HOME_WORKTREE_ID,
  };
  let summaryFile: string;
  beforeEach(async () => {
    const { historyScopeRoot } = await prepareFixture();
    summaryFile = join(historyScopeRoot, 'summary.md');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    registerWorkspaceTypes(new Map());
    await cleanupFixture();
  });

  it('is a read that answers no host path and takes no other field', () => {
    const operation = 'core.chat.history.archive.get';
    expect(Object.keys(CANOPY_QUERY_DEFINITIONS)).not.toContain(operation);
    const query = CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS[operation];
    expect(query.requiredGrants).toEqual(['core.chat.read']);
    const params = { projectId: PROJECT_ID, chatId: ARCHIVE_ID };
    expect(query.params.parse(params)).toEqual(params);
    for (const invalid of [
      { projectId: PROJECT_ID },
      { ...params, worktreeId: COWORK_HOME_WORKTREE_ID },
      { ...params, chatId: '' },
    ])
      expect(query.params.safeParse(invalid).success).toBe(false);
    const prompt = message('prompt', 'Archived prompt', 'user');
    const answers = (tab: object, words: object = {}): boolean =>
      query.result.safeParse({
        snapshot: {
          version: 1,
          ...params,
          archivedAt: CURRENT_AT,
          tab: {
            id: ARCHIVE_ID,
            title: 'Archive',
            createdAt: CURRENT_AT,
            messages: [{ ...prompt, ...words }],
            ...tab,
          },
        },
        transcriptScope: {
          ...home,
          chatId: ARCHIVE_ID,
          standaloneHistory: true,
        },
        summary: 'Summary',
        legacySummaryOnly: false,
      }).success;
    expect(answers({})).toBe(true);
    expect(answers({ filePath: '/home/chat.md' })).toBe(false);
    expect(answers({}, { attachmentPaths: ['/home/secret.txt'] })).toBe(false);
  });

  it('reads its summary from its own folder only', async () => {
    const root = getWorkspacesRootDir();
    const summary = (chatId: string): Promise<string> =>
      readStandaloneHistorySummary(root, PROJECT_ID, chatId);
    expect(await summary(ARCHIVE_ID)).toBe(
      STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
    );
    await writeFile(summaryFile, 'Saved');
    expect(await summary(ARCHIVE_ID)).toBe('Saved');
    await writeFile(
      join(getWorkspaceChatHistoryRootDir(PROJECT_ID), 'summary.md'),
      'Outside',
    );
    for (const chatId of ['..', '.', `${ARCHIVE_ID}/..`, ''])
      expect(await summary(chatId)).toBe(
        STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
      );
  });

  it('says why the row for unreadable chats cannot be opened, and never opens or resumes it', async () => {
    const load = jest.spyOn(ChatStateV2Backend.prototype, 'state');
    registerStandaloneChatHandlers();
    const row = {
      projectId: PROJECT_ID,
      chatId: UNREADABLE_ARCHIVED_CHATS_ID,
    };
    const why = 'can’t be opened or resumed';
    await expect(
      invoke(IPC_CHANNELS.standaloneChatReadArchive, row),
    ).resolves.toEqual({
      snapshot: null,
      summary: textWith(why),
      legacySummaryOnly: true,
    });
    await expect(
      invoke(IPC_CHANNELS.standaloneChatResumeArchive, {
        ...row,
        mode: 'resume',
      }),
    ).rejects.toThrow(why);
    expect(load).not.toHaveBeenCalled();
  });

  it('opens from the older snapshot, then current storage, then its summary alone', async () => {
    await writeFile(summaryFile, 'Legacy summary');
    registerWorkspaceTypes(new Map([[PROJECT_ID, 'cowork']]));
    const attachmentPaths = [
      join(
        resolveAgentAttachmentsDir(PROJECT_ID, COWORK_HOME_WORKTREE_ID),
        'photo-1.png',
      ),
    ];
    const withFile = {
      ...message('with-file', 'Look at this', 'user'),
      attachmentPaths,
    };
    const repository = installFreshService();
    await repository.transact(
      home,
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
              messages: [withFile],
            },
          },
        },
      ],
      { source: 'import', mutationId: 'seed-unified-archive' },
    );
    await repository.drainAll();
    installFreshService();
    await serveChats();
    registerStandaloneChatHandlers();
    const open = (chatId: string): Promise<unknown> =>
      invoke(IPC_CHANNELS.standaloneChatReadArchive, {
        projectId: PROJECT_ID,
        chatId,
      });
    const tabOf = (id: string): unknown => expect.objectContaining({ id });
    const snapshot = (chatId: string, archivedAt: string): object => ({
      version: 1,
      projectId: PROJECT_ID,
      chatId,
      archivedAt,
      tab: tabOf(chatId),
    });
    await expect(open(ARCHIVE_ID)).resolves.toEqual({
      snapshot: snapshot(ARCHIVE_ID, EXPIRED_AT),
      transcriptScope: {
        ...home,
        chatId: ARCHIVE_ID,
        standaloneHistory: true,
      },
      summary: 'Legacy summary',
      legacySummaryOnly: false,
    });
    await expect(open(UNIFIED_ID)).resolves.toEqual({
      snapshot: snapshot(UNIFIED_ID, LATER_AT),
      transcriptScope: { ...home, chatId: UNIFIED_ID },
      summary: 'Unified description',
      legacySummaryOnly: false,
    });
    const files = { snapshot: { tab: { messages: [{ attachmentPaths }] } } };
    await expect(open(UNIFIED_ID)).resolves.toMatchObject(files);
    const paired = jest
      .spyOn(bridgeWindow, 'isRemoteBridgeSender')
      .mockReturnValue(true);
    expect(JSON.stringify(await open(UNIFIED_ID))).not.toContain('photo-1.png');
    paired.mockRestore();
    await expect(open('missing-archive')).resolves.toEqual({
      snapshot: null,
      transcriptScope: { ...home, chatId: 'missing-archive' },
      summary: STANDALONE_HISTORY_SUMMARY_UNAVAILABLE,
      legacySummaryOnly: true,
    });
  });
});

describe('a plan imported from a chat the background service holds', () => {
  const SCOPE = { projectId: PROJECT_ID, worktreeId: SCOPE_ID };
  const PLAN = {
    ...SCOPE,
    id: 'plan-1',
    source: 'claude',
    title: 'Ship it',
    content: '# Ship it',
    reviewStatus: 'pending',
    createdAt: CURRENT_AT,
    updatedAt: CURRENT_AT,
    latestRevisionNumber: 1,
    revisions: [],
    linkedExecutionIds: [],
    sourceFilePath: 'PLAN.md',
  };
  const TOLD =
    'The user imported the plan document at PLAN.md as a tracked plan. Reference this plan when continuing.';
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-sessions',
    interfaceKind: 'desktop',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    grants: ['core.chat.read', 'core.chat.write', 'core.chat.ingest'],
  };
  type Send = (name: string, params: unknown) => Promise<unknown>;
  let repository: ChatStateV2Repository;
  let onDaemon: Send;
  let send: jest.Mock<Promise<unknown>, Parameters<Send>>;
  let checks: unknown[];
  let mayCommit: () => boolean;
  let reported: jest.SpyInstance;

  const tabOf = async (chatId: string): Promise<PersistedChatTab | undefined> =>
    (await repository.getState(SCOPE)).tabsFile.tabs.find(
      ({ id }) => id === chatId,
    );
  const waiting = async (chatId = 'origin'): Promise<string[]> =>
    ((await tabOf(chatId))?.pendingSystemInstructions ?? []).map(
      ({ text }) => text,
    );
  const saveInstruction = async (text: string): Promise<void> => {
    const { pendingSystemInstructions = [] } = (await tabOf('origin')) ?? {};
    await repository.transact(
      SCOPE,
      [
        {
          type: 'tab.metadata_patched',
          tabId: 'origin',
          patch: {
            pendingSystemInstructions: [
              ...pendingSystemInstructions,
              { id: text, text },
            ],
          },
        },
      ],
      { source: 'import', mutationId: `save-${text}` },
    );
  };
  const importInto = (originChatId = 'origin', untold = {}): Promise<void> =>
    expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...SCOPE,
        alreadyTrackedPlanId: PLAN.id,
        originChatId,
      }),
    ).resolves.toEqual({
      plan: PLAN,
      trackedPlanFilePath: anyOf(String),
      ...untold,
    });
  const UNTOLD = { originChatNotTold: true };

  beforeEach(async () => {
    const { dataDir } = await prepareFixture();
    registerWorkspaceTypes(new Map([[PROJECT_ID, 'single-repo']]));
    await serveChats();
    repository = newRepository();
    const chats: [string, Partial<PersistedChatTab>][] = [
      ['origin', {}],
      ['read-only', { readOnly: true }],
      ['file', { kind: 'file', filePath: 'notes.md' }],
    ];
    await repository.transact(
      SCOPE,
      chats.map(([id, fields]) => ({
        type: 'tab.created' as const,
        tab: { id, title: id, createdAt: CURRENT_AT, messages: [], ...fields },
      })),
      { source: 'import', mutationId: 'seed-origin-chats' },
    );
    await saveInstruction('earlier');
    checks = [];
    mayCommit = (): boolean => true;
    const { createDaemonChatLifecycleModule } =
      await import('../../../../core-daemon/src/chat-host-lifecycle');
    const { definitions, handlers } = createDaemonChatLifecycleModule({
      dataRoot: dataDir,
      getRepository: () => repository,
      ownership: jest.requireActual<typeof StorageModule>(
        '@canopy/core-runtime/storage',
      ).STORAGE_OWNERSHIP,
      pairedSettingsCheck: {
        assertMayCommit: (asked) => {
          checks.push(asked);
          return mayCommit()
            ? Promise.resolve()
            : Promise.reject(canopyPermissionDeniedError());
        },
      },
    });
    const daemon = createCanopyDispatcher({
      profile: 'core',
      definitions,
      handlers,
    });
    onDaemon = (name, params): Promise<unknown> =>
      daemon.instruction(name, params, {
        caller,
        metadata: {
          idempotencyKey: stub<{ commandId: string }>(params).commandId,
        },
      });
    send = jest.fn<Promise<unknown>, Parameters<Send>>(onDaemon);
    jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    jest.mocked(daemonAccess.getElectronDaemonConnections).mockReturnValue({
      get: jest.fn().mockResolvedValue({ client: { instruction: send } }),
      acquire: jest.fn(),
      dispose: jest.fn(),
    });
    reported = jest
      .spyOn(instrumentation, 'reportMainAppError')
      .mockImplementation(() => undefined);
    const { registerPlansHandlers } = await import('../ipc/plans');
    registerPlansHandlers(
      () => null,
      stub({
        query: () => Promise.resolve({ plan: PLAN }),
        instruction: () => Promise.reject(new Error('Not used here')),
      }),
      () => caller,
    );
  });
  afterEach(async () => {
    const { setDaemonPipelineOwnerScopeHandler } =
      await import('../pipelines/daemon-pipeline-owner');
    setDaemonPipelineOwnerScopeHandler('core:plan', null);
    await repository.drainAll();
    jest.restoreAllMocks();
    registerWorkspaceTypes(new Map());
    await cleanupFixture();
  });
  const away = (kind: 'unavailable' | 'capability_unavailable'): Error =>
    new CanopyClientError({
      kind,
      message: 'Not now.',
      retry: { kind: 'never' },
    });

  it('is told to that chat once for each import, after what was saved meanwhile or when the answer was lost', async () => {
    send.mockImplementationOnce(async (name, params) => {
      await saveInstruction('meanwhile');
      return onDaemon(name, params);
    });
    await importInto();
    expect(await waiting()).toEqual(['earlier', 'meanwhile', TOLD]);
    send.mockClear().mockImplementationOnce(async (name, params) => {
      await onDaemon(name, params);
      throw away('unavailable');
    });
    await importInto();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(await waiting()).toEqual(['earlier', 'meanwhile', TOLD, TOLD]);
    expect(reported).not.toHaveBeenCalled();
  });

  it('is told to no read-only, file or closed chat, and is still imported, saying so, when telling it fails', async () => {
    const before = await repository.getRevision(SCOPE);
    for (const chatId of ['read-only', 'file', 'closed-meanwhile']) {
      await importInto(chatId);
      expect(await waiting(chatId)).toEqual([]);
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect(await repository.getRevision(SCOPE)).toBe(before);
    expect(reported).not.toHaveBeenCalled();
    for (const [kind, attempts] of [
      ['capability_unavailable', 1],
      ['unavailable', 2],
    ] as const) {
      reported.mockClear();
      send.mockClear().mockRejectedValue(away(kind));
      await importInto('origin', UNTOLD);
      expect(send).toHaveBeenCalledTimes(attempts);
      expect(reported).toHaveBeenCalledTimes(1);
    }
    expect(await waiting()).toEqual(['earlier']);
  });

  it('is told for a paired computer only while it is still allowed, when sent and again when saved', async () => {
    jest
      .spyOn(
        await import('../pipelines/daemon-pipeline-owner'),
        'ensureDaemonPipelineOwnerSettlement',
      )
      .mockResolvedValue(undefined);
    let paired = true;
    mayCommit = Object.assign((): boolean => paired, {
      signal: new AbortController().signal,
    });
    jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(mayCommit);
    await importInto();
    const guardId: unknown = expect.any(String);
    expect(checks[0]).toEqual({ ...SCOPE, chatId: 'origin', guardId });
    const asked = checks.length;
    send.mockImplementationOnce((name, params) => {
      paired = false;
      return onDaemon(name, params);
    });
    await importInto('origin', UNTOLD);
    expect(checks.length).toBeGreaterThan(asked);
    send.mockClear();
    await importInto('origin', UNTOLD);
    expect(send).not.toHaveBeenCalled();
    expect(reported).toHaveBeenCalledTimes(2);
    expect(await waiting()).toEqual(['earlier', TOLD]);
  });
});

registerChatSearchDaemonWriterSuite();
