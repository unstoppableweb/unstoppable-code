import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ChatTabsFile,
  type CoworkWorkEntryReorderRequest,
  type PersistedChatTab,
  type PersistedPendingApproval,
} from '@canopy/desktop-shared/types';
import type * as LegacyStorage from './fixtures/w5-legacy-storage';
import type * as BotsGate from '../../bots/gate';
import type * as BotRegistryStore from '../../bots/store-runtime';
import {
  botIdForProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  createWorkEntryLifecycleHandlers,
  createWorkEntryRepository,
  workEntryRegistryRevision,
  workEntryReuseFingerprint,
  WorkEntryRegistryRevisionConflictError,
  WorkEntryRemovalRefusedError,
  WorkEntryRowIncarnationConflictError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
  type WorkEntryRegistryFile,
  type WorkEntryRegistryReconciliation,
  type WorkEntryReorderOutcome,
  type WorkEntryRepository,
  withWorkEntryRegistryLock,
} from '@canopy/core-runtime/node/work-entries';
import {
  removeWorkspaceDirectoryAfterRecordRemoval,
  removeWorkspaceNonW5Children,
} from '../w5-workspace-directory-removal';
import type * as CorePlatform from '@canopy/core-platform';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
} from '@canopy/core-client/outcome';
import * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as ChatStateIpc from '../../ipc/chat-state';
import * as MemoryImportJob from '../../memory/local/import/import-job';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as AgentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import * as AtomicFile from '../atomic-file';
import * as BotEntryGuard from '../../bots/bot-entry-guard';
import * as SidebarItemGroups from '../sidebar-item-groups';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  registerWorkspaceTypes,
} from '../workspace-registry';
import {
  activateWorkEntryWorkspace,
  appendWorkEntryRows,
  clearWorkEntrySummariesForWorkspace,
  retireWorkEntryWorkspaceDurably,
  createWorkEntry,
  listWorkEntries,
  listWorkEntryChatSummaries,
  listWorkEntryIds,
  onWorkEntryListChanged,
  readWorkEntriesFileStrict,
  readWorkEntryRegistryRowState,
  refreshWorkEntrySummaryStamp,
  removeUnstartedWorkEntry,
  removeWorkEntryRow,
  reorderWorkEntries,
  resolveWorkEntryForChat,
  setWorkEntryRegistryReconciler,
  syncWorkEntrySummaryFromWrite,
  touchAllWorkEntries,
  touchWorkEntry,
  updateWorkEntry,
  updateWorkEntryRegistry,
  workEntryRegistryExists,
} from '../cowork-work-entries';
import { migrateAppManagedChatWorkspaces } from '../app-managed-workspaces';
import { serializeChatProjectOperation } from '../chat-project-operation-queue';
import { createCoworkWorkspace } from '../cowork-workspace-crud';
import {
  getMigrationsFilePath,
  getWorkspaceChatTabsFilePath,
  getWorkspacesRootDir,
  getWorktreePanelLayoutFilePath,
} from '../paths';
import {
  getCoworkArtifactsIndexFilePath,
  getCoworkManagedSubdir,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { registerIpcHandler } from '../../ipc/register';
import { ChatStateV2Backend } from '../../services/chat-state-v2-backend';
import { ChatStorageV2 } from '../chat-storage-v2';
import { readArchiveSnapshot } from '../standalone-history';
import {
  exportProject,
  importProject,
  registerStandaloneChatHandlers,
} from '../../ipc/standalone-chat';
import {
  coworkMigrationMapTestExports,
  getCoworkWorkspaceIdForLegacyChatProject,
  writeCoworkMigrationMap,
} from '../cowork-migration-map';
import {
  createDesktopRuntime,
  getActiveDesktopRuntime,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorkEntryHandlers } from '../../ipc/work-entries';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type CoworkWorkEntryDeleteRequest,
  type CoworkWorkEntryUpdateRequest,
} from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import * as SessionManager from '@canopy/core-runtime/node/agent/session';
import * as BackgroundWork from '@canopy/core-runtime/node/agent/session';
import {
  BACKGROUND_WORK_REMOVAL_REFUSAL,
  LiveDelegationsError,
} from '@canopy/core-runtime/node/agent/session';
import * as TelemetrySync from '../../services/telemetry-sync-service';
import * as WorktreeDataCleanup from '../worktree-data-cleanup';
import * as ArchiveCapture from '../archived-container-capture';
import * as ArchiveRetention from '../archived-container-retention';
import * as ChatQueue from '../../services/chat-queue-service';
import * as ChatState from '../../services/chat-state-service';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import * as WorkspaceRegistry from '../workspace-registry';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { archiveWorkEntry } from '../work-entry-archive';
import { deleteWorkEntry } from '../work-entry-delete';
import {
  electronRemovalEnvelopeHost,
  runWithWorktreeArchiveDeletionLifecycle,
} from '../worktree-service';
import { createChatScopeRoute } from '../../canopy-runtime/daemon-chat-scope-route';
import { CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core/core/chat/history-archive';
import { createDaemonChatBundleModule } from '../../../../../core-daemon/src/chat-host-bundle';
import { DAEMON_CHAT_REPOSITORY_OPTIONS } from '../../../../../core-daemon/src/chat-host-repository-options';
import {
  addFormat4OnlyContent,
  FORMAT_4_ONLY_CONTENT,
  FORMAT_4_ONLY_TEXT,
  readFormat4OnlyContent,
} from '../../../../../core-daemon/src/__tests__/format4-archive-fixtures';
import * as DaemonChatPorts from '../../../../../core-daemon/src/chat-host-ports';
import { createDaemonChatReadsModule } from '../../../../../core-daemon/src/chat-host-reads';
import * as DesktopRuntime from '../../canopy-runtime/desktop-runtime';
import {
  keepPortableEvidence,
  portableChatMessage as coreRuntimePortableChatMessage,
  portableEvidenceFileHasHostData,
  projectPortableChatIndexes,
} from '@canopy/core-runtime/node/chat/storage/portable-chat-filter';
import { chatEvidenceFileHasVerification } from '../../feedback/feedback-chat-evidence';
import { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  createDaemonChatHistoryArchiveModule,
  createDaemonChatHistoryArchiveStorage,
} from '../../../../../core-daemon/src/chat-host-history-archive';
import { historyDaemonForGolden } from '../../__tests__/helpers/chat-history-daemon';
import {
  historyRecords,
  historyMayHoldSharedRun,
  historyMessages,
  DAEMON_CHAT_HISTORY_READ_PLATFORMS,
} from '../../canopy-runtime/daemon-chat-history-reads';
import {
  scaffoldChatHistoryOnDaemon,
  migrateChatHistoryOnDaemon,
  pruneChatHistoryOnDaemon,
  pruneChatHistorySelectionsOnDaemon,
  DAEMON_CHAT_HISTORY_WRITE_PLATFORMS,
} from '../../canopy-runtime/daemon-chat-history-route';
import { ensureCoworkHomeScaffold } from '../chat-project-utils';
import { setAwaitedCoworkTabs } from '../cowork-late-tabs';
import * as CoworkMigrationMap from '../cowork-migration-map';
import {
  COWORK_WORKSPACES_MIGRATION_KEY,
  migrateStandaloneChatToCowork,
  moveHistoryDirs,
} from '../cowork-migration';
import * as CoworkRecords from '../cowork-workspace-records';
import * as ChatPluginRoute from '../daemon-chat-plugin-route';
import * as MainLogging from '../main-process-logging';
import { hasMigrationRun } from '../migrations';
import { createMigrationsLastGoodPath } from '../migrations-file-paths';
import {
  moveHistoryChatToDaemon,
  restoreRetiredHistory,
  type LegacyHistoryFolder,
} from '../legacy-history-retirement';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import * as BrowserLifecycle from '../../browser/browser-profile-lifecycle';
import * as Watchers from '../../app-advisor/watchers';
import * as LedgerLifecycle from '../../ledger/lifecycle';
import { getFeatureFlagService } from '../../feature-flags';
import { getLedgerEntryForView } from '../../ipc/ledger';
import * as StandaloneChatService from '../../services/standalone-chat-service';
import * as WorkspaceTargetExclusion from '../workspace-target-exclusion';
import * as CoworkWorkEntries from '../cowork-work-entries';
import * as HistoryIndex from '../standalone-history-index';
import { PrimaryChatProtectedError } from '../../bots/primary-chat';
import { READ_ONLY_SCOPE_ERROR } from '../read-only-scope';
import {
  commitArchivedContainer,
  listArchivedContainerManifests,
} from '../archived-containers';
import { createArchivedContainerTiming } from '../archived-container-retention';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../../canopy-runtime/runtime-cause-error';
import type { CoreWorkEntryUpdateParams } from '@canopy/protocol/canopy-core';
import * as WorkEntryRoute from '../../canopy-runtime/daemon-work-entry-route';
import { DESKTOP_WORK_ENTRY_HOST } from '../../canopy-runtime/core-work-entry-adapter';
import { createRemoteControlCaller } from '../../remote-projection/remote-control-caller';
import { registerSidebarItemGroupHandlers } from '../../ipc/sidebar-item-groups';
import { registerDaemonSidebarGroupListRouteSuite } from '../../canopy-runtime/__tests__/daemon-sidebar-group-list-route-suite';
import { initializeSidebarItemGroups } from '../../services/sidebar-item-groups-service';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import {
  DESKTOP_SIDEBAR_GROUP_HOST,
  runWithSidebarGroupCommitOptions,
} from '../../canopy-runtime/core-sidebar-group-adapter';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import * as BridgeWindow from '../../remote-control/host/bridge-window';
import * as WorktreeAccess from '../../canopy-runtime/electron-daemon-worktree-access';
import { SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE } from '../../services/chat-dispatch-authorization';
import * as SidebarItemGroupsService from '../../services/sidebar-item-groups-service';
import * as WorkspacePersistence from '../workspace-persistence';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
  type DaemonWorktreeSettingsClient,
} from '../daemon-worktree-settings-route';
import { assertWorkEntryUpdateInTime } from '@canopy/core-runtime/node/work-entries/daemon-lifecycle-writes';
import {
  WORK_ENTRY_LIST_DEADLINE,
  WORK_ENTRY_UPDATE_SETTLE,
  WORK_ENTRY_REORDER_SETTLE,
} from '../../canopy-runtime/daemon-work-entry-route';
import { createDesktopPipelineHostActions } from '../../pipelines/host-actions';
import { dispatchSidebarItemGroupAction } from '../../canopy-tools/sidebar-item-group-actions';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { createW5WorkEntryHost } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { removeWorkspaceTarget } from '../auto-archive';
import { MAIN_BOT_DELETION_HOST } from '../../bots/deletion-host';
import * as PipelineOwner from '../../pipelines/daemon-pipeline-owner';
import {
  registerDaemonBotOwnerHandler,
  resetDaemonBotsRouteForTesting,
} from '../daemon-bots-route';
import {
  traceWorkEntryRemoval,
  type RemovalDisk,
  type RemovalFaults,
  type RemovalOutcome,
  type RemovalRoute,
} from './fixtures/work-entry-removal-trace';
import { legacyW5StorageControls } from './fixtures/w5-legacy-storage';
import { registerChatHistoryLegacySuite } from './fixtures/chat-history-legacy-suite';
import { registerFlatChatSplitSuite } from './fixtures/flat-chat-split-suite';
import { registerCoworkCreateFolderLimitSuite } from './cowork-create-folder-limit-suite';

jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<typeof LegacyStorage>('./fixtures/w5-legacy-storage')
    .createLegacyW5StorageMock(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordAppDiagnostic: (): void => undefined,
    recordUsageMetricEvent: (): void => undefined,
    recordSessionDiagnostic: (): void => undefined,
    interruptMatchingEntries: (): void => undefined,
    appendFinalizedChatTranscriptRecord: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
const mockBotAdmission = { calls: 0, refuse: false };
jest.mock('../../bots/bot-work-limit', () => ({
  admitBotStart: <T>(
    _creator: unknown,
    start: () => Promise<T>,
  ): Promise<T> => {
    mockBotAdmission.calls += 1;
    return mockBotAdmission.refuse
      ? Promise.reject(new Error('This Bot is at its limit.'))
      : start();
  },
}));
const mockAdmittedBots: { botId: string; kind: 'custom'; deletedAt: null }[] =
  [];
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<typeof BotsGate>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => true,
}));
jest.mock('../../bots/store-runtime', () => ({
  ...jest.requireActual<typeof BotRegistryStore>('../../bots/store-runtime'),
  getBotRegistryStore: (): unknown => ({
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly object[] => mockAdmittedBots,
  }),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: (): void => undefined,
}));
jest.mock('../../canopy-runtime/electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../../canopy-runtime/electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonConnections: jest.fn(actual.getElectronDaemonConnections),
    getElectronDaemonFilesContext: jest.fn(
      actual.getElectronDaemonFilesContext,
    ),
  };
});
jest.mock('../../canopy-runtime/electron-daemon-health', () => {
  const actual = jest.requireActual<typeof DaemonHealth>(
    '../../canopy-runtime/electron-daemon-health',
  );
  return {
    ...actual,
    getElectronDaemonHealth: jest.fn(actual.getElectronDaemonHealth),
  };
});
jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: jest.fn(actual.hostPlatformOperatingSystem),
  };
});

const T0 = '2026-11-20T10:00:00.000Z';
const T1 = '2026-11-20T11:00:00.000Z';

function installFixtureRemoval(): void {
  jest
    .spyOn(WorkEntryRoute, 'prepareWorkEntryRemovalOnDaemon')
    .mockImplementation((workspaceId, entryId) =>
      Promise.resolve(async (createdAt: string): Promise<void> => {
        const file =
          await CoworkWorkEntries.readWorkEntriesFileStrict(workspaceId);
        expect(file.entries.find((row) => row.id === entryId)?.createdAt).toBe(
          createdAt,
        );
        await CoworkWorkEntries.removeWorkEntryRow(workspaceId, entryId);
      }),
    );
}

const mockDaemonConnect = jest.fn<Promise<never>, [unknown]>();

function inProcessScopeRoute(): ReturnType<typeof createChatScopeRoute> {
  return createChatScopeRoute({ route: () => 'in_process' });
}
function silenceDaemon(): void {
  const restores: (() => void)[] = [];
  beforeEach(() => {
    mockDaemonConnect.mockImplementation(() =>
      Promise.reject(new Error('The CAN-4727 channel goldens never connect.')),
    );
    const connections = DaemonAccess.getElectronDaemonConnections();
    const health = DaemonHealth.getElectronDaemonHealth();
    const spies = [
      jest
        .spyOn(connections, 'get')
        .mockImplementation((caller) => mockDaemonConnect(caller)),
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined),
      jest.spyOn(health, 'isLatched').mockReturnValue(false),
      jest.spyOn(health, 'noteFallback').mockImplementation(() => undefined),
    ];
    for (const spy of spies)
      restores.push(() => {
        spy.mockRestore();
      });
  });
  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
    mockDaemonConnect.mockReset();
  });
}
const T2 = '2026-11-20T12:00:00.000Z';
const MISSING_SUMMARY = {
  version: 1,
  title: 'New Chat',
  chatCount: 0,
  chats: [],
  sourceMtimeNs: 'missing',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAEMON_OUTAGE = {
  kind: 'unavailable',
  code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
  message: 'The background service is unavailable. Try again.',
  details: { reason: 'start_failed', effects: 'none' },
  retry: { kind: 'same_request' },
};

type Kind = 'cowork' | 'app-advisor' | 'bot' | 'unregistered';
interface Workspace {
  id: string;
  root: string;
}
let serial = 0;
function workspace(kind: Kind): Workspace {
  serial += 1;
  if (kind === 'unregistered') {
    const id = `unregistered-${String(serial)}`;
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map(),
      new Map(),
      { completeIndex: true },
    );
    return { id, root: join(dataRoot, 'workspaces', id) };
  }
  if (kind === 'cowork') {
    const id = `cowork-${String(serial)}`;
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([[id, 'cowork']]),
      new Map([[id, null]]),
      { completeIndex: true },
    );
    return { id, root: join(dataRoot, 'workspaces', id) };
  }
  registerWorkspaceTypes(new Map());
  const id =
    kind === 'app-advisor'
      ? 'app-advisor'
      : `bot--01jqrstvwxyz${String(serial).padStart(14, '0')}`;
  const botId = botIdForProjectId(id);
  if (kind === 'bot' && botId)
    mockAdmittedBots.push({ botId, kind: 'custom', deletedAt: null });
  return { id, root: join(dataRoot, 'app-workspaces', id) };
}

const registryPath = (ws: Workspace): string =>
  join(ws.root, 'work-entries.json');
const bytes = (entries: object[]): string =>
  JSON.stringify({ version: 1, entries }, null, 2);
const raw = (ws: Workspace): Promise<string> =>
  readFile(registryPath(ws), 'utf8');
async function seed(ws: Workspace, text: string): Promise<void> {
  await mkdir(ws.root, { recursive: true });
  await writeFile(registryPath(ws), text, 'utf8');
}
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected a rejection');
}
async function strays(ws: Workspace): Promise<string[]> {
  return (await readdir(ws.root)).filter((name) => name.endsWith('.tmp'));
}

interface ReconcilerPlan {
  rollback?: () => Promise<void>;
  afterWrite?: () => Promise<void>;
}
const reconciler: {
  calls: Array<{ workspaceId: string; ids: string[]; options: unknown }>;
  plan?: ReconcilerPlan;
} = { calls: [] };
const listChanged: string[] = [];
let groupPublishes: string[] = [];

function setClock(iso: string): void {
  jest.setSystemTime(new Date(iso));
}

beforeAll(() => {
  onWorkEntryListChanged((workspaceId) => listChanged.push(workspaceId));
});
beforeEach(async () => {
  jest.useFakeTimers({
    now: new Date(T0),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  listChanged.length = 0;
  reconciler.calls = [];
  reconciler.plan = undefined;
  groupPublishes = [];
  jest
    .spyOn(SidebarItemGroups, 'publishSidebarItemGroupsChanged')
    .mockImplementation((workspaceId) => {
      groupPublishes.push(workspaceId);
    });
  await rm(join(dataRoot, 'app-workspaces', 'app-advisor'), {
    recursive: true,
    force: true,
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  legacyW5StorageControls().setAgentHostInProcessForTest(false);
});
afterAll(async () => {
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  await rm(join(dataRoot, '..'), { recursive: true, force: true });
});

describe('before a group reconciler is installed', () => {
  test('a grouped create refuses before any write', async () => {
    const ws = workspace('cowork');
    expect(
      await rejection(
        createWorkEntry(ws.id, { id: 'grouped', sidebarItemGroupId: 'g1' }),
      ),
    ).toBe('Sidebar item group service is not initialized');
    await expect(stat(registryPath(ws))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(listChanged).toEqual([]);
  });
});

test('saving a first summary keeps an empty Task reusable until it has two chats', () => {
  const fingerprint = (chatCount?: number): string =>
    workEntryReuseFingerprint([
      {
        id: 'empty',
        createdAt: T0,
        ...(chatCount === undefined
          ? {}
          : {
              summary: { version: 1, title: 'New Chat', chatCount, chats: [] },
            }),
      },
    ]);
  expect(fingerprint(0)).toBe(fingerprint());
  expect(fingerprint(1)).toBe(fingerprint());
  expect(fingerprint(2)).not.toBe(fingerprint());
});

describe.each<Kind>(['cowork', 'app-advisor', 'bot'])('%s registry', (kind) => {
  let ws: Workspace;
  beforeAll(() => {
    setWorkEntryRegistryReconciler((workspaceId, entries, options) => {
      reconciler.calls.push({
        workspaceId,
        ids: entries.map((entry) => entry.id),
        options,
      });
      return Promise.resolve({ rows: entries, ...reconciler.plan });
    });
  });
  beforeEach(() => {
    ws = workspace(kind);
  });

  test('creates explicit and default entries, then reuses an empty one', async () => {
    const created = await createWorkEntry(ws.id, {
      id: 'alpha',
      title: '  Alpha  ',
    });
    expect(created).toEqual({
      entry: {
        id: 'alpha',
        hasUserChanges: true,
        title: 'Alpha',
        createdAt: T0,
        lastTouchedAt: T0,
        chatCount: 0,
      },
      reusedExistingEmpty: false,
    });
    const alpha = {
      id: 'alpha',
      title: 'Alpha',
      createdAt: T0,
      lastTouchedAt: T0,
    };
    expect(await raw(ws)).toBe(bytes([alpha]));
    const botAdmissionCheck: unknown = expect.any(Function);
    expect(reconciler.calls).toEqual([
      {
        workspaceId: ws.id,
        ids: ['alpha'],
        options: {
          sidebarItemGroupId: undefined,
          newItemId: 'alpha',
          assertCanCommit: kind === 'bot' ? botAdmissionCheck : undefined,
        },
      },
    ]);
    expect(groupPublishes).toEqual([ws.id]);
    expect(listChanged).toEqual([ws.id]);

    const again = await createWorkEntry(ws.id, { id: 'alpha' });
    expect(again.reusedExistingEmpty).toBe(true);
    expect(again.entry.id).toBe('alpha');
    expect(await raw(ws)).toBe(bytes([alpha]));
    expect(listChanged).toEqual([ws.id]);
    expect(await rejection(createWorkEntry(ws.id, { id: 'bad/id' }))).toMatch(
      /work entry id/,
    );

    setClock(T1);
    const fresh = await createWorkEntry(ws.id);
    expect(fresh.reusedExistingEmpty).toBe(false);
    expect(fresh.entry.id).toMatch(UUID);
    const freshRow = { id: fresh.entry.id, createdAt: T1, lastTouchedAt: T1 };
    const alphaSummarized = { ...alpha, summary: MISSING_SUMMARY };
    expect(await raw(ws)).toBe(bytes([freshRow, alphaSummarized]));

    setClock(T2);
    const reused = await createWorkEntry(ws.id);
    expect(reused).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: fresh.entry.id, lastTouchedAt: T2 },
    });
    expect(await raw(ws)).toBe(
      bytes([
        { ...freshRow, lastTouchedAt: T2, summary: MISSING_SUMMARY },
        alphaSummarized,
      ]),
    );
    expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
    expect(groupPublishes).toHaveLength(3);
    expect(await strays(ws)).toEqual([]);
  });

  test('reuse skips a candidate with a saved layout and persists its marker', async () => {
    const older = { id: 'older', createdAt: T0 };
    const newer = { id: 'newer', createdAt: T1 };
    await seed(ws, bytes([older, newer]));
    const layouts: Array<[string, object]> = [
      ['newer', {}],
      ['older', { hasUserChanges: false }],
    ];
    for (const [id, layout] of layouts) {
      const path = getWorktreePanelLayoutFilePath(ws.id, id);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(layout), 'utf8');
    }
    setClock(T2);
    const reused = await createWorkEntry(ws.id);
    expect(reused).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: 'older' },
    });
    expect(await raw(ws)).toBe(
      bytes([
        { ...older, summary: MISSING_SUMMARY, lastTouchedAt: T2 },
        { ...newer, summary: MISSING_SUMMARY, hasUserChanges: true },
      ]),
    );
    expect(groupPublishes).toHaveLength(1);
  });

  test('reuse never takes an empty Task a Bot made (CAN-8689)', async () => {
    const made = {
      id: 'made',
      createdAt: T1,
      createdBy: { kind: 'bot', botId: 'bot_01m8s1g2qf0nex3ns0tne8ac24' },
    };
    const person = { id: 'person', createdAt: T0 };
    await seed(ws, bytes([made, person]));
    setClock(T2);
    const reused = await createWorkEntry(ws.id);
    expect(reused).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: 'person' },
    });
    const fresh = await createWorkEntry(ws.id, {});
    expect(fresh.reusedExistingEmpty).toBe(true);
    expect(fresh.entry.id).toBe('person');
    await seed(ws, bytes([made]));
    const created = await createWorkEntry(ws.id);
    expect(created.reusedExistingEmpty).toBe(false);
    expect(created.entry.id).toMatch(UUID);
  });

  test('serializes concurrent mutations in call order, past a failure', async () => {
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    const settled = await Promise.all([
      appendWorkEntryRows(ws.id, [{ id: 'b', createdAt: T1 }]),
      rejection(reorderWorkEntries(ws.id, ['a'])),
      appendWorkEntryRows(ws.id, [{ id: 'c', createdAt: T2 }]),
      updateWorkEntry(ws.id, 'a', { pinned: true }),
      reorderWorkEntries(ws.id, ['c', 'b', 'a']),
      removeWorkEntryRow(ws.id, 'b'),
    ]);
    expect(settled[1]).toBe('Work entry reorder does not match entries');
    expect(await raw(ws)).toBe(
      bytes([
        { id: 'c', createdAt: T2 },
        { id: 'a', createdAt: T0, hasUserChanges: true, pinned: true },
      ]),
    );
    expect(groupPublishes).toHaveLength(5);
    expect(listChanged).toEqual([ws.id, ws.id, ws.id, ws.id]);
  });

  test('updates fields, user changes and activity watermarks', async () => {
    const row = { id: 'one', createdAt: T0, lastTouchedAt: T0 };
    const two = { id: 'two', createdAt: T0 };
    await seed(ws, bytes([row, two]));
    setClock(T1);
    await expect(
      updateWorkEntry(ws.id, 'one', {
        title: ' Renamed ',
        status: 'done',
        pinned: true,
      }),
    ).resolves.toBe(true);
    const updated = {
      id: 'one',
      createdAt: T0,
      lastTouchedAt: T1,
      hasUserChanges: true,
      title: 'Renamed',
      status: 'done',
      pinned: true,
    };
    expect(await raw(ws)).toBe(bytes([updated, two]));
    await expect(
      updateWorkEntry(ws.id, 'one', {
        title: null,
        status: 'active',
        pinned: false,
      }),
    ).resolves.toBe(true);
    const cleared = {
      id: 'one',
      createdAt: T0,
      lastTouchedAt: T1,
      hasUserChanges: true,
    };
    expect(await raw(ws)).toBe(bytes([cleared, two]));
    await expect(
      updateWorkEntry(ws.id, 'one', { hasUserChanges: true }),
    ).resolves.toBe(false);
    await expect(
      updateWorkEntry(ws.id, 'two', { hasUserChanges: true }),
    ).resolves.toBe(true);
    await expect(
      updateWorkEntry(ws.id, 'missing', { pinned: true }),
    ).resolves.toBe(false);
    await expect(updateWorkEntry(ws.id, 'one', {})).resolves.toBe(false);
    const twoChanged = { ...two, hasUserChanges: true };
    expect(await raw(ws)).toBe(bytes([cleared, twoChanged]));

    await touchWorkEntry(ws.id, 'one', T0);
    expect(await raw(ws)).toBe(bytes([cleared, twoChanged]));
    await touchWorkEntry(ws.id, 'two', T2);
    expect(await raw(ws)).toBe(
      bytes([cleared, { ...twoChanged, lastTouchedAt: T2 }]),
    );
    expect(await rejection(touchWorkEntry(ws.id, 'one', 'not-a-date'))).toBe(
      'Invalid work entry lastTouchedAt',
    );
    expect(await rejection(touchAllWorkEntries(ws.id, 'not-a-date'))).toBe(
      'Invalid work entry lastTouchedAt',
    );
    await touchAllWorkEntries(ws.id, '2026-11-21T00:00:00Z');
    expect(await raw(ws)).toBe(
      bytes([
        { ...cleared, lastTouchedAt: '2026-11-21T00:00:00.000Z' },
        { ...twoChanged, lastTouchedAt: '2026-11-21T00:00:00.000Z' },
      ]),
    );
    expect(groupPublishes).toHaveLength(6);
    expect(listChanged).toEqual([]);
  });

  test('reorders only a complete, unique permutation', async () => {
    const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, `${bytes(rows)}\n`);
    for (const ids of [
      ['a', 'b'],
      ['a', 'b', 'b'],
      ['a', 'b', 'x'],
      ['a', 'b', 'c', 'd'],
    ])
      expect(await rejection(reorderWorkEntries(ws.id, ids))).toBe(
        'Work entry reorder does not match entries',
      );
    expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    expect(listChanged).toEqual([]);
    await reorderWorkEntries(ws.id, ['c', 'a', 'b']);
    expect(await raw(ws)).toBe(bytes([rows[2], rows[0], rows[1]]));
    expect(groupPublishes).toHaveLength(1);
    expect(listChanged).toEqual([ws.id]);
  });

  test('group updates share the queue, writer and invalidation', async () => {
    const rows = [{ id: 'a', createdAt: T0 }];
    await seed(ws, bytes(rows));
    await updateWorkEntryRegistry(ws.id, (entries) => Promise.resolve(entries));
    expect(reconciler.calls).toEqual([]);
    expect(groupPublishes).toEqual([ws.id]);
    expect(listChanged).toEqual([]);

    const added = { id: 'b', createdAt: T1 };
    await updateWorkEntryRegistry(
      ws.id,
      (entries) => Promise.resolve([...entries, added]),
      { newItemId: 'b', sidebarItemGroupId: 'g1' },
    );
    expect(await raw(ws)).toBe(bytes([...rows, added]));
    expect(reconciler.calls).toEqual([
      {
        workspaceId: ws.id,
        ids: ['a', 'b'],
        options: { newItemId: 'b', sidebarItemGroupId: 'g1' },
      },
    ]);
    expect(groupPublishes).toEqual([ws.id, ws.id, ws.id]);
    expect(listChanged).toEqual([ws.id]);

    expect(
      await rejection(
        updateWorkEntryRegistry(
          ws.id,
          (entries) => Promise.resolve(entries.slice(1)),
          {
            afterWrite: () => Promise.reject(new Error('caller afterWrite')),
          },
        ),
      ),
    ).toBe('caller afterWrite');
    expect(await raw(ws)).toBe(bytes([added]));
    expect(listChanged).toEqual([ws.id, ws.id]);

    reconciler.plan = {
      afterWrite: (): Promise<void> =>
        Promise.reject(new Error('group afterWrite')),
    };
    expect(
      await rejection(
        updateWorkEntryRegistry(ws.id, (entries) =>
          Promise.resolve([...entries, ...rows]),
        ),
      ),
    ).toBe('group afterWrite');
    expect(await raw(ws)).toBe(bytes([added, ...rows]));
    expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
    expect(groupPublishes).toEqual([ws.id, ws.id, ws.id, ws.id]);
  });

  test('removes rows, and never an unstarted row of another incarnation', async () => {
    const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, bytes(rows));
    await removeWorkEntryRow(ws.id, 'a');
    await removeWorkEntryRow(ws.id, 'missing');
    expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    expect(listChanged).toEqual([ws.id, ws.id]);

    await removeUnstartedWorkEntry(ws.id, 'b', T1);
    await removeUnstartedWorkEntry(ws.id, 'missing', T0);
    expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    expect(listChanged).toEqual([ws.id, ws.id]);
    expect(groupPublishes).toHaveLength(2);
  });

  test('an unstarted removal reads its chat scope through core.chat.snapshot.get (CAN-9908)', async () => {
    const rows = ['b', 'c', 'd'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, bytes(rows));
    const started = new Set(['c']);
    let failing = false;
    const query = jest.fn(
      (
        operation: string,
        params: { scope: { workspaceId: string; worktreeId: string } },
      ) => {
        if (failing) return Promise.reject(new Error('daemon unavailable'));
        const live = started.has(params.scope.worktreeId);
        return Promise.resolve({
          tabs: {
            activeTabId: live ? 'chat-c' : '',
            items: live ? [{ chatId: 'chat-c', title: 'Started' }] : [],
          },
          archives: [],
        });
      },
    );
    setDesktopCanopyRuntime({ query } as unknown as Parameters<
      typeof setDesktopCanopyRuntime
    >[0]);
    try {
      await removeUnstartedWorkEntry(ws.id, 'c', T0);
      expect(await raw(ws)).toBe(bytes(rows));
      failing = true;
      await expect(removeUnstartedWorkEntry(ws.id, 'd', T0)).rejects.toThrow(
        'daemon unavailable',
      );
      expect(await raw(ws)).toBe(bytes(rows));
      failing = false;
      await removeUnstartedWorkEntry(ws.id, 'b', T0);
      expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    } finally {
      setDesktopCanopyRuntime(null);
    }
    expect(query.mock.calls).toEqual(
      ['c', 'd', 'b'].map((worktreeId) => [
        'core.chat.snapshot.get',
        { scope: { workspaceId: expect.any(String) as unknown, worktreeId } },
        {
          caller: expect.objectContaining({
            clientInstanceId: 'desktop-main:work-entry-unstarted-rollback',
            grants: ['core.chat.read'],
          }) as unknown,
        },
      ]),
    );
    expect(ChatState.getAdmittedChatStateService()).toBeNull();
  });

  test('appends only unknown, first-seen rows', async () => {
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    const b = { id: 'b', createdAt: T1 };
    await appendWorkEntryRows(ws.id, [
      { ...a, title: 'dup' },
      b,
      { ...b, title: 'dup' },
    ]);
    expect(await raw(ws)).toBe(bytes([a, b]));
    expect(listChanged).toEqual([ws.id]);
    await appendWorkEntryRows(ws.id, [a, b]);
    expect(listChanged).toEqual([ws.id]);
    expect(groupPublishes).toHaveLength(1);
    expect(await listWorkEntryIds(ws.id)).toEqual(['a', 'b']);
  });

  test('an unreadable registry refuses mutations and reads as empty', async () => {
    await expect(readWorkEntryRegistryRowState(ws.id, 'a')).resolves.toBe(
      'missing-registry',
    );
    await expect(workEntryRegistryExists(ws.id)).resolves.toBe(false);
    await expect(readWorkEntriesFileStrict(ws.id)).resolves.toEqual({
      version: 1,
      entries: [],
    });
    for (const corrupt of ['{"version":1,"entries":[{"id":7}]}', '{not json']) {
      await seed(ws, corrupt);
      const refusals = await Promise.all([
        rejection(createWorkEntry(ws.id, { id: 'a' })),
        rejection(updateWorkEntry(ws.id, 'a', { pinned: true })),
        rejection(reorderWorkEntries(ws.id, [])),
        rejection(removeWorkEntryRow(ws.id, 'a')),
        rejection(appendWorkEntryRows(ws.id, [{ id: 'a', createdAt: T0 }])),
        rejection(touchAllWorkEntries(ws.id)),
        rejection(updateWorkEntryRegistry(ws.id, () => Promise.resolve([]))),
        rejection(readWorkEntryRegistryRowState(ws.id, 'a')),
        rejection(listWorkEntries(ws.id, { strictRead: true })),
        rejection(listWorkEntryChatSummaries(ws.id, { strictRead: true })),
      ]);
      expect(new Set(refusals)).toEqual(
        new Set([
          corrupt.startsWith('{not')
            ? expect.stringContaining('JSON')
            : 'Invalid work-entry registry',
        ]),
      );
      expect(await raw(ws)).toBe(corrupt);
      await expect(listWorkEntries(ws.id)).resolves.toEqual([]);
      await expect(listWorkEntryChatSummaries(ws.id)).resolves.toEqual([]);
      await expect(listWorkEntryIds(ws.id)).resolves.toEqual([]);
      await expect(workEntryRegistryExists(ws.id)).resolves.toBe(true);
    }
    expect(listChanged).toEqual([]);
    expect(groupPublishes).toEqual([]);
    expect(await strays(ws)).toEqual([]);
  });

  test('a tombstone fences every write until reactivation', async () => {
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    await clearWorkEntrySummariesForWorkspace(ws.id);
    const deleted = `Work Entry project has been deleted: ${ws.id}`;
    expect(await rejection(createWorkEntry(ws.id, { id: 'b' }))).toBe(deleted);
    expect(await rejection(updateWorkEntry(ws.id, 'a', { pinned: true }))).toBe(
      deleted,
    );
    expect(await rejection(removeWorkEntryRow(ws.id, 'a'))).toBe(deleted);
    expect(
      await rejection(
        updateWorkEntryRegistry(ws.id, (rows) => Promise.resolve(rows)),
      ),
    ).toBe(deleted);
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', {
      version: 1,
      activeTabId: '',
      tabs: [],
    });
    await expect(listWorkEntries(ws.id)).resolves.toEqual([]);
    expect(await raw(ws)).toBe(bytes([a]));
    expect(listChanged).toEqual([]);

    await activateWorkEntryWorkspace(ws.id);
    await createWorkEntry(ws.id, { id: 'b' });
    expect(await raw(ws)).toBe(
      bytes([{ id: 'b', createdAt: T0, lastTouchedAt: T0 }, a]),
    );
    expect(listChanged).toEqual([ws.id]);
    expect(groupPublishes).toHaveLength(1);
  });

  test('a tombstone during an install keeps the bytes and refuses the queue', async () => {
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    const rename = AtomicFile.renameWithRetry;
    let cleared: Promise<void> | undefined;
    jest
      .spyOn(AtomicFile, 'renameWithRetry')
      .mockImplementation(async (...args) => {
        await rename(...args);
        cleared ??= clearWorkEntrySummariesForWorkspace(ws.id);
      });
    const rollbacks: string[] = [];
    reconciler.plan = {
      rollback: (): Promise<void> => {
        rollbacks.push('rollback');
        return Promise.resolve();
      },
    };
    const deleted = `Work Entry project has been deleted: ${ws.id}`;
    const settled = Promise.all([
      rejection(updateWorkEntry(ws.id, 'a', { pinned: true })),
      rejection(removeWorkEntryRow(ws.id, 'a')),
    ]);
    expect(await settled).toEqual([deleted, deleted]);
    await cleared;
    expect(await raw(ws)).toBe(
      bytes([{ ...a, hasUserChanges: true, pinned: true }]),
    );
    expect(rollbacks).toEqual(['rollback']);
    expect(reconciler.calls).toHaveLength(1);
    expect(groupPublishes).toEqual([]);
    expect(listChanged).toEqual([]);
    await activateWorkEntryWorkspace(ws.id);
  });

  test('summary sync and stamp refresh persist under the registry lock', async () => {
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    const tabs: ChatTabsFile = {
      version: 1,
      activeTabId: 'chat-1',
      tabs: [
        {
          id: 'chat-1',
          title: 'Hello',
          createdAt: T0,
          providerType: 'claude',
          messages: [],
        },
      ],
    };
    await syncWorkEntrySummaryFromWrite(ws.id, 'missing', tabs);
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs, () => false);
    let checks = 0;
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs, () => ++checks < 4);
    expect(checks).toBe(4);
    expect(await raw(ws)).toBe(bytes([a]));
    expect(await strays(ws)).toEqual([]);
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs);
    const before = await raw(ws);
    expect(before).toBe(
      bytes([
        {
          ...a,
          summary: {
            version: 1,
            title: 'Hello',
            providerType: 'claude',
            chatCount: 1,
            chats: [
              {
                id: 'chat-1',
                title: 'Hello',
                createdAt: T0,
                lastMessageAt: T0,
                providerType: 'claude',
                pluginSelections: {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: [],
                },
              },
            ],
            sourceMtimeNs: 'missing',
          },
        },
      ]),
    );
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs);
    expect(await raw(ws)).toBe(before);

    await refreshWorkEntrySummaryStamp(ws.id, 'a', {
      previousMtimeNs: '1',
      mtimeNs: '2',
    });
    expect(await raw(ws)).toBe(before);
    await refreshWorkEntrySummaryStamp(ws.id, 'a', {
      previousMtimeNs: 'missing',
      mtimeNs: '42',
    });
    expect(await raw(ws)).toBe(
      before.replace('"sourceMtimeNs": "missing"', '"sourceMtimeNs": "42"'),
    );
    await seed(ws, '{not json');
    await refreshWorkEntrySummaryStamp(ws.id, 'a', {
      previousMtimeNs: '42',
      mtimeNs: '43',
    });
    expect(await raw(ws)).toBe('{not json');
    expect(listChanged).toEqual([]);
    expect(groupPublishes).toHaveLength(2);
  });

  test('a create compensates a post-install refusal with its parsed read', async () => {
    const a = { id: 'a', createdAt: T0, pinned: false };
    await seed(ws, `${bytes([a])}\n`);
    let calls = 0;
    expect(
      await rejection(
        createWorkEntry(ws.id, {
          id: 'b',
          assertCanCommit: () => {
            calls += 1;
            if (calls === 3) throw new Error('retired after install');
          },
        }),
      ),
    ).toBe('retired after install');
    expect(await raw(ws)).toBe(bytes([{ id: 'a', createdAt: T0 }]));
    expect(reconciler.calls.map((call) => call.ids)).toEqual([
      ['b', 'a'],
      ['a'],
    ]);
    expect(groupPublishes).toHaveLength(2);
    expect(listChanged).toEqual([]);
    expect(await strays(ws)).toEqual([]);
  });

  test('a refused install rolls the group back, or reports both failures', async () => {
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    const rename = AtomicFile.renameWithRetry;
    const sources: string[] = [];
    jest
      .spyOn(AtomicFile, 'renameWithRetry')
      .mockImplementation(async (...args) => {
        if (!args[1].endsWith('/work-entries.json')) return rename(...args);
        sources.push(args[0]);
        throw Object.assign(new Error('registry EACCES'), { code: 'EACCES' });
      });
    const rollbacks: string[] = [];
    reconciler.plan = {
      rollback: (): Promise<void> => {
        rollbacks.push('rollback');
        return Promise.resolve();
      },
    };
    expect(await rejection(createWorkEntry(ws.id, { id: 'b' }))).toBe(
      'registry EACCES',
    );
    expect(rollbacks).toEqual(['rollback']);

    reconciler.plan = {
      rollback: (): Promise<void> =>
        Promise.reject(new Error('group rollback')),
    };
    let composite: unknown;
    try {
      await updateWorkEntry(ws.id, 'a', { pinned: true });
    } catch (error) {
      composite = error;
    }
    expect(composite).toBeInstanceOf(Error);
    expect(composite).toMatchObject({
      message: 'Registry write and group rollback failed',
      errors: [
        expect.objectContaining({ message: 'registry EACCES' }),
        expect.objectContaining({ message: 'group rollback' }),
      ],
    });
    expect(sources).toHaveLength(2);
    for (const source of sources)
      expect(source).toMatch(/[/\\]\.work-entries-[0-9a-f-]{36}\.tmp$/);
    expect(await raw(ws)).toBe(bytes([a]));
    expect(await strays(ws)).toEqual([]);
    expect(listChanged).toEqual([]);
  });

  test('lists backfill missing summaries into the registry', async () => {
    const a = { id: 'a', title: 'Kept', createdAt: T0 };
    await seed(ws, bytes([a]));
    await expect(listWorkEntries(ws.id)).resolves.toEqual([
      {
        id: 'a',
        hasUserChanges: true,
        title: 'Kept',
        createdAt: T0,
        chatCount: 0,
      },
    ]);
    expect(await raw(ws)).toBe(bytes([{ ...a, summary: MISSING_SUMMARY }]));
    expect(groupPublishes).toHaveLength(1);
    await expect(
      listWorkEntryChatSummaries(ws.id, { strict: true }),
    ).resolves.toEqual([
      { entryId: 'a', title: 'Kept', order: 0, createdAt: T0, chats: [] },
    ]);
  });

  test("CAN-6995: backfills a daemon-written chat scope's summary from its committed indexes, without main's chat state", async () => {
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    const chats = createChatStateServiceFixture({
      canonicalPaths: true,
      daemonStorage: true,
      stubDaemonScope: true,
    });
    try {
      await chats.createChat({ projectId: ws.id, worktreeId: 'a' });
      await expect(listWorkEntries(ws.id)).resolves.toEqual([
        {
          id: 'a',
          title: 'Durable chat',
          createdAt: T0,
          providerType: 'claude',
          chatCount: 1,
        },
      ]);
      const [row] = z
        .object({
          entries: z.array(
            z.object({
              summary: z.object({
                chatCount: z.number(),
                chats: z.array(z.object({ id: z.string() })),
                sourceMtimeNs: z.string(),
              }),
            }),
          ),
        })
        .parse(JSON.parse(await raw(ws))).entries;
      expect(row?.summary.chatCount).toBe(1);
      expect(row?.summary.chats.map((chat) => chat.id)).toEqual(['chat-1']);
      expect(row?.summary.sourceMtimeNs).not.toBe('missing');
    } finally {
      await chats.dispose();
    }
  });
});

test('the home migration moves the advisor registry byte for byte', async () => {
  const legacy = join(dataRoot, 'workspaces', 'app-advisor');
  const registry = `${bytes([{ id: 'moved', createdAt: T0 }])}\n`;
  const stray = '.work-entries-00000000-0000-4000-8000-000000000000.tmp';
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'work-entries.json'), registry, 'utf8');
  await writeFile(join(legacy, stray), 'partial', 'utf8');
  await writeFile(join(legacy, 'notes.md'), 'user file', 'utf8');
  const conflictLegacy = join(
    dataRoot,
    'workspaces',
    PLAN_EXPLORE_CHAT_PROJECT_ID,
  );
  const conflictRoot = join(
    dataRoot,
    'app-workspaces',
    PLAN_EXPLORE_CHAT_PROJECT_ID,
  );
  for (const [directory, id] of [
    [conflictLegacy, 'legacy'],
    [conflictRoot, 'current'],
  ]) {
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'work-entries.json'),
      bytes([{ id, createdAt: T0 }]),
      'utf8',
    );
  }
  registerWorkspaceTypes(new Map());
  await migrateAppManagedChatWorkspaces();
  for (const [directory, id] of [
    [conflictLegacy, 'legacy'],
    [conflictRoot, 'current'],
  ])
    expect(await readFile(join(directory, 'work-entries.json'), 'utf8')).toBe(
      bytes([{ id, createdAt: T0 }]),
    );
  const root = join(dataRoot, 'app-workspaces', 'app-advisor');
  expect(await readFile(join(root, 'work-entries.json'), 'utf8')).toBe(
    registry,
  );
  expect((await readdir(root)).sort()).toEqual(
    [stray, 'home', 'work-entries.json'].sort(),
  );
  expect(await readdir(join(root, 'home'))).toEqual(['notes.md']);
  await expect(stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(listWorkEntryIds('app-advisor')).resolves.toEqual(['moved']);
});

describe('bundle export and import', () => {
  let bundleRepository: ChatStateV2Repository | undefined;
  let bundleClient:
    | {
        instruction: (
          operation: string,
          params: unknown,
          options?: { metadata?: { idempotencyKey?: string } },
        ) => Promise<unknown>;
        query: (operation: string, params: unknown) => Promise<unknown>;
      }
    | undefined;
  beforeEach(() => {
    const repository = new ChatStateV2Repository({
      ...DAEMON_CHAT_REPOSITORY_OPTIONS,
      writerPrincipal: 'daemon',
    });
    bundleRepository = repository;
    const bundleModule = createDaemonChatBundleModule({
      dataRoot,
      getRepository: () => repository,
    });
    const daemon = createCanopyDispatcher({
      profile: 'core',
      definitions: bundleModule.definitions,
      handlers: bundleModule.handlers,
    });
    const historyModule = createDaemonChatHistoryArchiveModule({
      storage: createDaemonChatHistoryArchiveStorage({
        dataRoot,
        getRepository: () => repository,
      }),
    });
    const historyDaemon = createCanopyDispatcher({
      profile: 'core',
      definitions: historyModule.definitions,
      handlers: historyModule.handlers,
    });
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:chat-reads',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.chat.read'],
    };
    const history = historyDaemonForGolden(dataRoot);
    const query = async (
      operation: string,
      params: unknown,
    ): Promise<unknown> => {
      if (operation !== 'core.chat.history.archive.get')
        return history.query(operation, params);
      try {
        return await historyDaemon.query(
          'core.chat.history.archive.get',
          CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS[
            'core.chat.history.archive.get'
          ].params.parse(params),
          { caller },
        );
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new CanopyClientError(error.payload)
          : error;
      } finally {
        expect(operation).toBe('core.chat.history.archive.get');
      }
    };
    const instruction = async (
      operation: string,
      params: unknown,
      options: { metadata?: { idempotencyKey?: string } } = {},
    ): Promise<unknown> => {
      if (operation.startsWith('core.chat.history.'))
        return history.instruction(operation, params, options);
      try {
        return await daemon.instruction(
          operation as 'core.chat.bundle.export',
          params,
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:chat-lifecycle',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: ['core.chat.write'],
              dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
            },
            metadata: {
              idempotencyKey: options.metadata?.idempotencyKey ?? randomUUID(),
            },
          },
        );
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new CanopyClientError(error.payload)
          : error;
      }
    };
    bundleClient = { instruction, query };
    jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
      get: jest.fn().mockResolvedValue({ client: { instruction, query } }),
    } as unknown as ReturnType<
      typeof DaemonAccess.getElectronDaemonConnections
    >);
    jest.mocked(DaemonAccess.getElectronDaemonFilesContext).mockResolvedValue({
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    } as unknown as Awaited<
      ReturnType<typeof DaemonAccess.getElectronDaemonFilesContext>
    >);
  });
  afterEach(async () => {
    await bundleRepository?.drainAll();
    bundleRepository = undefined;
    bundleClient = undefined;
    const actual = jest.requireActual<typeof DaemonAccess>(
      '../../canopy-runtime/electron-daemon-access',
    );
    jest
      .mocked(DaemonAccess.getElectronDaemonConnections)
      .mockImplementation(actual.getElectronDaemonConnections);
    jest
      .mocked(DaemonAccess.getElectronDaemonFilesContext)
      .mockImplementation(actual.getElectronDaemonFilesContext);
  });

  async function collectHistory<T>(rows: AsyncIterable<T>): Promise<T[]> {
    const result: T[] = [];
    for await (const row of rows) result.push(row);
    return result;
  }

  test('legacy history sends scaffold, migration, selections, paging and retention to the daemon', async () => {
    await mkdir(dataRoot, { recursive: true });
    const ws = workspace('cowork');
    const workspaceId = ws.id;
    const chatId = 'history-chat';
    const root = join(ws.root, 'chat-history');
    const legacyId = ws.id;
    const source = join(
      dataRoot,
      'standalone-chat',
      'projects',
      legacyId,
      'history',
      chatId,
    );
    expect(DAEMON_CHAT_HISTORY_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(DAEMON_CHAT_HISTORY_WRITE_PLATFORMS).toEqual(
      DAEMON_CHAT_HISTORY_READ_PLATFORMS,
    );
    await scaffoldChatHistoryOnDaemon({ workspaceId });
    await scaffoldChatHistoryOnDaemon({ workspaceId });
    expect(await readdir(root)).toEqual([]);
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(false);
    await mkdir(source, { recursive: true });
    const meta = {
      version: 1,
      id: chatId,
      title: 'Archive',
      customTitle: 'Kept title',
      description: 'Summary',
      createdAt: T0,
      archived: true,
      settings: {
        pluginRefs: [{ marketplaceId: 'old', pluginName: 'removed' }],
        collectionIds: ['remove', 'keep'],
      },
    };
    await writeFile(join(source, 'meta.json'), JSON.stringify(meta));
    const snapshot = {
      version: 1,
      projectId: workspaceId,
      chatId,
      archivedAt: '2000-01-02T00:00:00Z',
      tab: {
        id: chatId,
        title: 'Archive',
        createdAt: T0,
        messages: [
          {
            id: 'one',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Question' }],
          },
        ],
      },
    };
    await writeFile(
      join(source, 'conversation.json'),
      JSON.stringify(snapshot),
    );
    await expect(
      migrateChatHistoryOnDaemon({ workspaceId, chatId, legacyId }),
    ).resolves.toEqual({ complete: true });
    await writeFile(join(source, 'meta.json'), 'different');
    await expect(
      migrateChatHistoryOnDaemon({ workspaceId, chatId, legacyId }),
    ).resolves.toEqual({ complete: false });
    expect(await readFile(join(source, 'meta.json'), 'utf8')).toBe('different');
    await pruneChatHistorySelectionsOnDaemon({
      workspaceId,
      chatId,
      removal: { kind: 'marketplace', marketplaceId: 'old' },
    });
    await pruneChatHistorySelectionsOnDaemon({
      workspaceId,
      chatId,
      removal: {
        kind: 'item',
        ref: { kind: 'collection', collectionId: 'remove' },
      },
    });
    expect(
      JSON.parse(await readFile(join(root, chatId, 'meta.json'), 'utf8')),
    ).toEqual({
      ...meta,
      settings: { pluginRefs: [], collectionIds: ['keep'] },
    });
    const stamps = await collectHistory(
      historyRecords(workspaceId, 'fingerprint'),
    );
    const files = await Promise.all(
      ['', 'meta.json', 'conversation.json'].map((name) =>
        stat(join(root, chatId, name)),
      ),
    );
    expect(stamps).toEqual([
      {
        chatId,
        fingerprint: {
          mtimeMs: Math.max(...files.map((file) => Math.trunc(file.mtimeMs))),
          sizeBytes: files.reduce((total, file) => total + file.size, 0),
        },
      },
    ]);
    const records = await collectHistory(
      historyRecords(workspaceId, 'metadata'),
    );
    expect(records).toEqual([
      {
        chatId,
        metadata: {
          version: 1,
          id: chatId,
          title: 'Archive',
          customTitle: 'Kept title',
          description: 'Summary',
          createdAt: T0,
          archived: true,
        },
      },
    ]);
    expect(
      await collectHistory(historyRecords(workspaceId, 'index')),
    ).toMatchObject([
      {
        chatId,
        index: {
          chatId,
          title: 'Archive',
          messageCount: 1,
          hasConversationSnapshot: true,
        },
      },
    ]);
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(true);
    expect(
      await readFile(join(root, chatId, 'conversation.json'), 'utf8'),
    ).toBe(JSON.stringify(snapshot));
    expect(
      await collectHistory(historyMessages(workspaceId, chatId)),
    ).toMatchObject([{ id: 'one', role: 'user' }]);
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(false);
    await mkdir(join(root, 'broken'));
    await writeFile(join(root, 'broken', 'conversation.json'), '{');
    await expect(pruneChatHistoryOnDaemon({ workspaceId })).resolves.toEqual({
      removed: 0,
    });
    await writeFile(
      join(ws.root, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'cowork',
        cowork: { archiveRetentionDays: 1 },
      }),
    );
    await expect(pruneChatHistoryOnDaemon({ workspaceId })).resolves.toEqual({
      removed: 1,
    });
    expect(await readdir(root)).toEqual(['broken']);
  });

  describe('a legacy archive on its way to core-daemon (CAN-9908)', () => {
    const CHAT_ID = 'retire-chat';
    const NEWER = '{"newer":"yes"}';
    const OLD = '{"old":true}';
    const project = (): string => join(dataRoot, 'standalone-chat', 'default');
    const historyDir = (): string => join(project(), 'history');
    const place = (): string => join(historyDir(), CHAT_ID);
    const legacy = (): LegacyHistoryFolder => ({
      historyDir: historyDir(),
      parents: [join(dataRoot, 'standalone-chat'), project()],
    });
    let ws: ReturnType<typeof workspace>;
    const target = (
      chatId = CHAT_ID,
    ): { workspaceId: string; legacyId: string; chatId: string } => ({
      workspaceId: ws.id,
      legacyId: 'default',
      chatId,
    });
    const seed = async (dir: string, text = OLD): Promise<void> => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'meta.json'), text);
    };
    const meta = (dir: string): Promise<string> =>
      readFile(join(dir, 'meta.json'), 'utf8');
    const copyOf = (chatId = CHAT_ID): string =>
      join(ws.root, 'chat-history', chatId);
    const moveProject = (): Promise<number> =>
      moveHistoryDirs('default', ws.id, project(), join(ws.root, 'home'));
    const fsModule = (): typeof NodeFsPromises =>
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const beforeMovedAside = (act: () => Promise<void>): jest.SpyInstance => {
      const realFs = fsModule();
      const actualRename = realFs.rename.bind(realFs);
      let acted = false;
      return jest
        .spyOn(realFs, 'rename')
        .mockImplementation(
          async (...args: Parameters<typeof actualRename>) => {
            if (!acted && args[0] === place()) {
              acted = true;
              await act();
            }
            await actualRename(...args);
          },
        );
    };
    const clear = async (): Promise<void> => {
      for (const name of ['standalone-chat', 'outside', 'moved-history'])
        await rm(join(dataRoot, name), { recursive: true, force: true });
    };
    beforeEach(async () => {
      await clear();
      ws = workspace('cowork');
    });
    afterEach(clear);

    test.each([
      ['changed', 'meta.json'],
      ['added', 'late.json'],
    ])('stays when a file is %s after the copy', async (_what, name) => {
      await seed(place());
      const spy = beforeMovedAside(() => writeFile(join(place(), name), NEWER));
      try {
        await expect(
          moveHistoryChatToDaemon(target(), legacy()),
        ).rejects.toThrow('changed while it was copied');
      } finally {
        spy.mockRestore();
      }
      expect(await readdir(historyDir())).toEqual([CHAT_ID]);
      expect(await readFile(join(place(), name), 'utf8')).toBe(NEWER);
    });

    test('stays when an edit of the same size leaves the same times', async () => {
      await seed(place());
      const realFs = fsModule();
      const actualLstat = realFs.lstat.bind(realFs);
      const coarse = jest
        .spyOn(realFs, 'lstat')
        .mockImplementation(async (...args: Parameters<typeof actualLstat>) => {
          const info = await actualLstat(...args);
          return 'mtimeNs' in info
            ? Object.assign(info, { mtimeNs: 0n, ctimeNs: 0n })
            : info;
        });
      const spy = beforeMovedAside(() =>
        writeFile(join(place(), 'meta.json'), '{"new":true}'),
      );
      try {
        await expect(
          moveHistoryChatToDaemon(target(), legacy()),
        ).rejects.toThrow('changed while it was copied');
      } finally {
        spy.mockRestore();
        coarse.mockRestore();
      }
      expect(await meta(place())).toBe('{"new":true}');
    });

    test.each([209, 210])(
      'is moved and removed with an ID of %i characters',
      async (length) => {
        const chatId = 'a'.repeat(length);
        await seed(join(historyDir(), chatId));
        await moveHistoryChatToDaemon(target(chatId), legacy());
        expect(await readdir(historyDir())).toEqual([]);
        expect(await meta(copyOf(chatId))).toBe(OLD);
      },
    );

    test('keeps both when it is written again between the lookup and the restore', async () => {
      const aside = join(
        historyDir(),
        '.retired-0b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
      );
      await seed(join(aside, CHAT_ID));
      const realFs = fsModule();
      const actualLstat = realFs.lstat.bind(realFs);
      let wrote = false;
      const spy = jest
        .spyOn(realFs, 'lstat')
        .mockImplementation(async (...args: Parameters<typeof actualLstat>) => {
          try {
            return await actualLstat(...args);
          } finally {
            if (!wrote && args[0] === place()) {
              wrote = true;
              await seed(place(), NEWER);
            }
          }
        });
      try {
        await expect(restoreRetiredHistory(legacy())).resolves.toEqual([
          CHAT_ID,
        ]);
      } finally {
        spy.mockRestore();
      }
      expect(wrote).toBe(true);
      expect(await meta(place())).toBe(NEWER);
      expect(await meta(join(aside, CHAT_ID))).toBe(OLD);
      await expect(moveProject()).resolves.toBe(1);
      expect(await meta(place())).toBe(NEWER);
      expect(await meta(join(aside, CHAT_ID))).toBe(OLD);
    });

    test('is restored after an interrupted restore, then moved', async () => {
      const aside = join(
        historyDir(),
        '.retired-0b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
      );
      await seed(join(aside, CHAT_ID));
      const spy = jest
        .spyOn(fsModule(), 'rename')
        .mockRejectedValueOnce(new Error('EIO: rename'));
      try {
        await expect(restoreRetiredHistory(legacy())).resolves.toEqual([
          CHAT_ID,
        ]);
      } finally {
        spy.mockRestore();
      }
      expect(await meta(join(aside, CHAT_ID))).toBe(OLD);
      await mkdir(
        join(historyDir(), '.retired-1b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11'),
      );
      await expect(restoreRetiredHistory(legacy())).resolves.toEqual([]);
      expect(await readdir(historyDir())).toEqual([CHAT_ID]);
      await moveHistoryChatToDaemon(target(), legacy());
      expect(await readdir(historyDir())).toEqual([]);
      expect(await meta(copyOf())).toBe(OLD);
    });

    test('leaves names that are no chat ID alone and never follows a link', async () => {
      const outside = join(dataRoot, 'outside');
      await mkdir(outside, { recursive: true });
      const odd = [
        join(
          historyDir(),
          '.retired-2b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
          'Not A Chat',
        ),
        join(
          historyDir(),
          '.retired-3b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
          'aux',
        ),
        join(historyDir(), '.retired-unrelated', 'nested'),
        join(
          historyDir(),
          '.retired-retire-chat.0b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
          'blobs',
        ),
      ];
      for (const dir of odd) await seed(dir);
      await expect(restoreRetiredHistory(legacy())).resolves.toEqual([]);
      for (const dir of odd) expect(await meta(dir)).toBe(OLD);

      const aside = join(
        historyDir(),
        '.retired-4b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
      );
      await seed(join(aside, CHAT_ID));
      await symlink(outside, place(), 'junction');
      await expect(restoreRetiredHistory(legacy())).resolves.toEqual([CHAT_ID]);
      expect(await meta(join(aside, CHAT_ID))).toBe(OLD);
      expect(await readdir(outside)).toEqual([]);

      await rename(historyDir(), join(dataRoot, 'moved-history'));
      await symlink(join(dataRoot, 'moved-history'), historyDir(), 'junction');
      await expect(restoreRetiredHistory(legacy())).rejects.toThrow('Unsafe');
    });

    test('waits when the copy already there differs, and the other archives still move', async () => {
      await seed(place());
      await seed(copyOf(), NEWER);
      await seed(join(historyDir(), 'other-chat'));
      await expect(moveProject()).resolves.toBe(1);
      expect(await readdir(historyDir())).toEqual([CHAT_ID]);
      expect(JSON.parse(await meta(place()))).toEqual({ old: true });
      expect(await meta(copyOf())).toBe(NEWER);
      expect(JSON.parse(await meta(copyOf('other-chat')))).toEqual({
        old: true,
      });
    });

    test('is not rewritten over a change made since it was read', async () => {
      await seed(place());
      const realFs = fsModule();
      const actualWrite = realFs.writeFile.bind(realFs);
      let wrote = false;
      const spy = jest
        .spyOn(realFs, 'writeFile')
        .mockImplementation(async (...args: Parameters<typeof actualWrite>) => {
          await actualWrite(...args);
          if (
            !wrote &&
            typeof args[0] === 'string' &&
            args[0].endsWith('.migrate-tmp')
          ) {
            wrote = true;
            await actualWrite(join(place(), 'meta.json'), NEWER);
          }
        });
      try {
        await expect(moveProject()).resolves.toBe(1);
      } finally {
        spy.mockRestore();
      }
      expect(wrote).toBe(true);
      expect(await readdir(place())).toEqual(['meta.json']);
      expect(await meta(place())).toBe(NEWER);
    });

    describe('and the rest of its project, over whole starts', () => {
      const home = (): string => join(ws.root, 'home');
      const managed = (name: 'notes' | 'attachments'): string =>
        getCoworkManagedSubdir(home(), name);
      const tabs = (): string => join(project(), 'chat-tabs.json');
      const put = async (path: string, text: string): Promise<void> => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text);
      };
      const text = (path: string): Promise<string> => readFile(path, 'utf8');
      const start = (): Promise<void> => migrateStandaloneChatToCowork();
      const finished = (): Promise<boolean> =>
        hasMigrationRun(COWORK_WORKSPACES_MIGRATION_KEY);
      let recorded: jest.SpyInstance;
      let warned: jest.SpyInstance;

      beforeEach(async () => {
        const reset = async (): Promise<void> => {
          for (const path of [
            getMigrationsFilePath(),
            createMigrationsLastGoodPath(getMigrationsFilePath()),
          ])
            await rm(path, { force: true });
          await writeCoworkMigrationMap({});
        };
        await reset();
        recorded = jest
          .spyOn(CoworkRecords, 'recordMigratedCoworkWorkspace')
          .mockResolvedValue(ws.id);
        jest
          .spyOn(ChatPluginRoute, 'relocateChatPluginDir')
          .mockResolvedValue('absent');
        warned = jest
          .spyOn(MainLogging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        await put(join(project(), 'workspace', 'notes', 'note.md'), 'a note');
        await put(join(project(), 'workspace', 'attachments', 'a.txt'), 'file');
        await put(join(project(), '.git', 'HEAD'), 'old repository');
        await put(join(project(), 'project.json'), '{"version":1}');
        await put(
          tabs(),
          JSON.stringify({ version: 1, activeTabId: 't', tabs: [{ id: 't' }] }),
        );
      });
      afterEach(async () => {
        setAwaitedCoworkTabs();
        await writeCoworkMigrationMap({});
      });

      test('one archive that differs waits alone, and a later start touches nothing else', async () => {
        await seed(place());
        await seed(copyOf(), NEWER);
        await seed(join(historyDir(), 'other-chat'));
        await start();

        expect(await text(join(managed('notes'), 'note.md'))).toBe('a note');
        expect(await text(join(managed('attachments'), 'a.txt'))).toBe('file');
        expect(getCoworkWorkspaceIdForLegacyChatProject('default')).toBe(ws.id);
        expect(await readdir(historyDir())).toEqual([CHAT_ID]);
        expect(await readdir(home())).not.toContain('history');
        expect(await readdir(home())).not.toContain('.git');
        expect(await finished()).toBe(false);
        expect(warned).toHaveBeenCalledWith(expect.any(String), {
          legacyId: 'default',
          archives: 1,
        });

        const own: Record<string, string> = {
          [join(home(), '.git', 'HEAD')]: 'my repository',
          [join(home(), 'project.json')]: 'my file',
          [join(home(), 'derived', 'x')]: 'my folder',
          [join(home(), 'workspace', 'notes', 'n.md')]: 'my own workspace',
          [join(home(), 'new.txt')]: 'new',
        };
        for (const [path, content] of Object.entries(own))
          await put(path, content);
        const homeTabs = getWorkspaceChatTabsFilePath(ws.id, 'home');
        await put(homeTabs, 'tabs as they are now');
        recorded.mockClear();
        await start();
        for (const [path, content] of Object.entries(own))
          expect(await text(path)).toBe(content);
        expect(await text(homeTabs)).toBe('tabs as they are now');
        expect(recorded).not.toHaveBeenCalled();
        expect(await finished()).toBe(false);

        await rm(copyOf(), { recursive: true });
        await start();
        expect(await finished()).toBe(true);
        await expect(readdir(historyDir())).rejects.toThrow('ENOENT');
        for (const [path, content] of Object.entries(own))
          expect(await text(path)).toBe(content);
      });

      test('archives wait on a disk without hard links, and the rest moves', async () => {
        await seed(place());
        const links = jest
          .spyOn(fsModule(), 'link')
          .mockRejectedValue(
            Object.assign(new Error('no links'), { code: 'ENOTSUP' }),
          );
        try {
          await start();
        } finally {
          links.mockRestore();
        }
        expect(await text(join(managed('notes'), 'note.md'))).toBe('a note');
        expect(await readdir(historyDir())).toEqual([CHAT_ID]);
        expect(await finished()).toBe(false);
        await start();
        expect(await finished()).toBe(true);
        expect(JSON.parse(await meta(copyOf()))).toEqual({ old: true });
      });

      test('a first move that stops partway is finished, beside a home already in use', async () => {
        await put(join(home(), '.git', 'HEAD'), 'my repository');
        const realFs = fsModule();
        const actualRename = realFs.rename.bind(realFs);
        const spy = jest
          .spyOn(realFs, 'rename')
          .mockImplementation(
            async (...args: Parameters<typeof actualRename>) => {
              if (args[0] === join(project(), 'workspace', 'attachments'))
                throw new Error('EIO: stopped');
              await actualRename(...args);
            },
          );
        try {
          await start();
        } finally {
          spy.mockRestore();
        }
        expect(await text(join(managed('notes'), 'note.md'))).toBe('a note');
        expect(await finished()).toBe(false);
        await start();
        expect(await text(join(managed('attachments'), 'a.txt'))).toBe('file');
        expect(await text(join(home(), '.git', 'HEAD'))).toBe('my repository');
        expect(await finished()).toBe(true);
      });

      test.each([
        ['the default project', 'default', ['default']],
        ['a listed project', 'p1', ['projects', 'p1']],
        ['the projects folder, with an archive', 'p1', ['projects']],
      ])(
        'a link in place of %s is refused at every start',
        async (_what, id, linked) => {
          const root = join(dataRoot, 'standalone-chat');
          const outside = join(dataRoot, 'outside');
          const folder =
            id === 'default' ? project() : join(root, 'projects', id);
          await seed(place());
          if (id !== 'default') {
            await mkdir(join(root, 'projects'));
            await rename(project(), folder);
            await put(
              join(root, 'projects.json'),
              JSON.stringify({ version: 1, projects: [{ id, name: id }] }),
            );
          }
          await rename(join(root, ...linked), outside);
          await symlink(outside, join(root, ...linked), 'junction');
          const kept = [
            '.git/HEAD',
            'project.json',
            'chat-tabs.json',
            'workspace/notes/note.md',
            `history/${CHAT_ID}/meta.json`,
          ].map((name) => join(folder, name));
          const before = await Promise.all(kept.map(text));
          await start();
          await start();
          expect(await Promise.all(kept.map(text))).toEqual(before);
          await expect(readdir(home())).rejects.toThrow('ENOENT');
          expect(await finished()).toBe(false);
        },
      );

      test('an artifact index that differs is kept, on both sides', async () => {
        const index = getCoworkArtifactsIndexFilePath(home());
        await put(index, '{"version":1,"items":{"home":{}}}');
        await put(join(home(), 'artifacts-index.json'), 'my own file');
        const old = join(project(), 'artifacts-index.json');
        await put(old, '{"version":1,"items":{"old":{}}}');
        await start();
        expect(await text(index)).toContain('home');
        expect(await text(join(home(), 'artifacts-index.json'))).toBe(
          'my own file',
        );
        expect(await text(old)).toContain('old');
      });

      describe('what a move never takes or drops (row 227)', () => {
        const oldIndex = (): string => join(project(), 'artifacts-index.json');
        const managedIndex = (): string =>
          getCoworkArtifactsIndexFilePath(home());
        const denied = (): Error =>
          Object.assign(new Error('EACCES'), { code: 'EACCES' });

        const root = (): string => join(dataRoot, 'standalone-chat');
        const listed = (): string => join(root(), 'projects', 'p1');
        const outside = (): string => join(dataRoot, 'outside');
        const KEPT = [
          '.git/HEAD',
          'project.json',
          'chat-tabs.json',
          'top.txt',
          'workspace/notes/note.md',
        ];
        const textOf = (folder: string): Promise<string[]> =>
          Promise.all(KEPT.map((name) => text(join(folder, name))));
        const listProject = async (): Promise<void> => {
          await mkdir(join(root(), 'projects'));
          await put(join(project(), 'top.txt'), 'a file');
          await rename(project(), listed());
          await put(
            join(root(), 'projects.json'),
            JSON.stringify({
              version: 1,
              projects: [{ id: 'p1', name: 'p1' }],
            }),
          );
        };
        const linkProjects = async (): Promise<void> => {
          await rename(join(root(), 'projects'), outside());
          await symlink(outside(), join(root(), 'projects'), 'junction');
        };
        const unlinkProjects = async (): Promise<void> => {
          await rm(join(root(), 'projects'));
          await rename(outside(), join(root(), 'projects'));
        };
        const deny = (
          call: 'access' | 'readdir' | 'rename' | 'rmdir' | 'unlink',
          on: (path: unknown) => boolean,
        ): jest.SpyInstance => {
          const realFs = fsModule() as unknown as Record<
            string,
            (...args: unknown[]) => Promise<unknown>
          >;
          const actual = realFs[call]?.bind(realFs);
          return jest
            .spyOn(realFs, call)
            .mockImplementation((...args) =>
              on(args[0]) || !actual
                ? Promise.reject(denied())
                : actual(...args),
            );
        };
        const expectUntouched = async (before: string[]): Promise<void> => {
          expect(await textOf(listed())).toEqual(before);
          await expect(readdir(home())).rejects.toThrow('ENOENT');
          expect(getCoworkWorkspaceIdForLegacyChatProject('p1')).toBeNull();
          expect(await finished()).toBe(false);
        };
        test.each([
          ['a real parent folder', 'the last move', false],
          ['a real parent folder', 'the listing', false],
          ['a linked parent folder', 'the last move', true],
          ['a linked parent folder', 'the listing', true],
        ])(
          'under %s, a project keeps its repository when %s fails, and a later start finishes it',
          async (_where, what, linked) => {
            await listProject();
            if (linked) await linkProjects();
            const before = await textOf(listed());
            const spy =
              what === 'the listing'
                ? deny('readdir', (path) => path === listed())
                : deny('unlink', (path) => path === join(listed(), 'top.txt'));
            await start();
            await start();
            if (linked) await expectUntouched(before);
            for (const [index, name] of KEPT.slice(0, 2).entries())
              expect(await text(join(listed(), name))).toBe(before[index]);
            expect(await text(join(listed(), 'top.txt'))).toBe('a file');
            expect(await finished()).toBe(false);

            spy.mockRestore();
            if (linked) await unlinkProjects();
            await start();
            expect(await finished()).toBe(true);
            expect(await text(join(home(), 'top.txt'))).toBe('a file');
            expect(await text(join(managed('notes'), 'note.md'))).toBe(
              'a note',
            );
            expect(await readdir(home())).not.toContain('.git');
            expect((await readdir(listed())).sort()).toEqual([
              '.git',
              'project.json',
            ]);
          },
        );

        test.each([
          ['a link to an archive', 'archive'],
          ['a link that points nowhere', 'nowhere'],
          ['a plain file', undefined],
        ])(
          'behind a linked projects folder, nothing moves with %s in the history',
          async (_what, target) => {
            const archive = join(dataRoot, 'moved-history', 'archive');
            await seed(archive);
            await listProject();
            const entry = join(listed(), 'history', CHAT_ID);
            await mkdir(dirname(entry));
            if (target === undefined) await writeFile(entry, 'mine');
            else
              await symlink(join(dirname(archive), target), entry, 'junction');
            await linkProjects();
            const before = await textOf(listed());
            await start();
            await start();
            await expectUntouched(before);
            expect((await lstat(entry)).isSymbolicLink()).toBe(
              target !== undefined,
            );
            expect(await meta(archive)).toBe(OLD);
            expect(warned).toHaveBeenCalledWith(expect.any(String), {
              legacyId: 'p1',
              reason:
                'A folder above the old project is a link. Put the real folder in its place.',
            });
          },
        );

        test('a history that is a link to nowhere waits', async () => {
          await symlink(outside(), historyDir(), 'junction');
          await start();
          expect((await lstat(historyDir())).isSymbolicLink()).toBe(true);
          expect(await finished()).toBe(false);
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'default',
            archives: 1,
          });
        });

        test('nothing moves out of a folder that does not allow it', async () => {
          await listProject();
          const archive = join(listed(), 'history', CHAT_ID);
          await seed(archive);
          const before = await textOf(listed());
          const parent = join(root(), 'projects');
          const asked = deny('access', (path) => path === parent);
          for (const call of ['rename', 'rmdir'] as const)
            deny(call, (path) => path === listed());
          await start();
          await start();
          await expectUntouched(before);
          expect(await meta(archive)).toBe(OLD);
          expect(asked).toHaveBeenCalledWith(
            parent,
            fsConstants.W_OK | fsConstants.X_OK,
          );
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'p1',
            reason: 'The folder above the old project does not allow changes.',
          });
        });

        test('an empty old folder that cannot be removed holds nothing up', async () => {
          await listProject();
          for (const name of ['.git', 'project.json'])
            await rm(join(listed(), name), { recursive: true });
          deny('rmdir', (path) => path === listed());
          await start();
          expect(await readdir(listed())).toEqual([]);
          expect(await text(join(home(), 'top.txt'))).toBe('a file');
          expect(await finished()).toBe(true);
        });

        test('a plain file in place of a project is not called a link', async () => {
          await rm(project(), { recursive: true });
          await writeFile(project(), 'mine');
          await start();
          expect(await text(project())).toBe('mine');
          expect(await finished()).toBe(false);
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'default',
            reason:
              'The old project folder is not a folder. Put the real folder in its place.',
          });
        });

        const tab = (id: string, ...replies: string[]): object => ({
          id,
          title: id,
          messages: replies.map((reply) => ({ id: reply, blocks: [reply] })),
        });
        const putTabs = (path: string, ...tabsOf: object[]): Promise<void> =>
          put(
            path,
            JSON.stringify({ version: 1, activeTabId: 't', tabs: tabsOf }),
          );
        const homeTabs = (): string =>
          getWorkspaceChatTabsFilePath(ws.id, 'home');

        test.each([
          ['came with the artifacts', 'derived', false],
          ['was in the home before', 'derived', true],
          ['was in the home before, to the repository', '.git', true],
        ])(
          'nothing is moved through a link that %s',
          async (_what, target, inHome) => {
            await put(join(project(), 'derived', 'x'), 'x');
            const only = join(project(), 'personal', 'record');
            await put(only, 'the only copy');
            const at = inHome
              ? join(home(), 'personal')
              : join(project(), 'workspace', 'artifacts', 'personal');
            await mkdir(dirname(at), { recursive: true });
            await symlink(join(project(), target), at, 'junction');
            await start();
            await start();
            const arrived = join(home(), 'personal', 'record');
            const kept = await text(only).catch(() => text(arrived));
            expect(kept).toBe('the only copy');
            expect(await readdir(join(project(), target))).not.toContain(
              'record',
            );
          },
        );

        test.each([
          ['the home', (): string => home()],
          ['the chats folder', (): string => dirname(homeTabs())],
        ])('%s being a link is refused', async (_what, folder) => {
          await mkdir(outside(), { recursive: true });
          await mkdir(dirname(folder()), { recursive: true });
          await rm(folder(), { recursive: true, force: true });
          await symlink(outside(), folder(), 'junction');
          await start();
          expect(await readdir(outside())).toEqual([]);
          expect(await finished()).toBe(false);
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'default',
            reason: 'A folder in the workspace is a link or no folder.',
          });
        });

        test('an archive that is a link is counted as waiting', async () => {
          await mkdir(historyDir(), { recursive: true });
          await symlink(outside(), place(), 'junction');
          await start();
          expect((await lstat(place())).isSymbolicLink()).toBe(true);
          expect(await finished()).toBe(false);
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'default',
            archives: 1,
          });
        });

        test('old chats stay when the home gets newer storage before they are in place', async () => {
          const manifest = join(ws.root, 'chat-storage-manifests', 'home.json');
          const realFs = fsModule();
          const actualRename = realFs.rename.bind(realFs);
          const spy = jest
            .spyOn(realFs, 'rename')
            .mockImplementation(
              async (...args: Parameters<typeof actualRename>) => {
                if (args[1] === homeTabs())
                  await put(
                    manifest,
                    JSON.stringify({
                      version: 2,
                      scopeId: 'home',
                      migrationId: '4b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
                      sourceRevision: 0,
                      sourceDigest: 'a'.repeat(64),
                      cleanupComplete: true,
                    }),
                  );
                await actualRename(...args);
              },
            );
          try {
            await start();
          } finally {
            spy.mockRestore();
          }
          expect(await text(tabs())).toContain('"t"');
          expect(await finished()).toBe(false);
        });

        test('a chat both sides have in another version stays on both sides', async () => {
          await putTabs(homeTabs(), tab('t', 'm1'));
          await putTabs(tabs(), tab('t', 'm1', 'the only reply'));
          await start();
          await start();
          expect(await text(tabs())).toContain('the only reply');
          expect(await text(homeTabs())).not.toContain('the only reply');
          expect(await text(join(project(), '.git', 'HEAD'))).toBe(
            'old repository',
          );
          expect(await finished()).toBe(false);
          expect(warned).toHaveBeenCalledWith(expect.any(String), {
            legacyId: 'default',
            reason: 'The workspace has another version of an old chat.',
          });
        });

        test('a chat the workspace holds in full is not doubled', async () => {
          await putTabs(homeTabs(), tab('t', 'm1', 'm2'), tab('own', 'x'));
          await putTabs(tabs(), tab('t', 'm1'), tab('new', 'y'));
          await start();
          expect(await finished()).toBe(true);
          expect(JSON.parse(await text(homeTabs()))).toEqual({
            version: 1,
            activeTabId: 't',
            tabs: [tab('t', 'm1', 'm2'), tab('own', 'x'), tab('new', 'y')],
          });
        });

        test('a damaged chats file of the workspace is not replaced', async () => {
          await put(homeTabs(), '{"tabs":[');
          await start();
          expect(await text(homeTabs())).toBe('{"tabs":[');
          expect(await text(tabs())).toContain('"t"');
          expect(await finished()).toBe(false);
        });

        test('the mapping is stored before the old folder goes', async () => {
          for (const name of ['.git', 'project.json'])
            await rm(join(project(), name), { recursive: true });
          const spy = jest
            .spyOn(CoworkMigrationMap, 'writeCoworkMigrationMap')
            .mockRejectedValue(new Error('EIO'));
          await expect(start()).rejects.toThrow('EIO');
          expect(await readdir(project())).toEqual([]);
          spy.mockRestore();
          await start();
          expect(getCoworkWorkspaceIdForLegacyChatProject('default')).toBe(
            ws.id,
          );
          await expect(readdir(project())).rejects.toThrow('ENOENT');
          expect(await finished()).toBe(true);
        });

        const linkTest = process.platform === 'win32' ? test.skip : test;
        linkTest(
          "the old artifact index stays when the home's is a link to it",
          async () => {
            await put(oldIndex(), '{"version":1,"items":{"a":{}}}');
            await mkdir(dirname(managedIndex()), { recursive: true });
            await symlink(oldIndex(), managedIndex());
            await start();
            expect(await text(managedIndex())).toContain('"a"');
            expect(await text(oldIndex())).toContain('"a"');
          },
        );

        test('the old artifact index stays byte for byte beside another one', async () => {
          const index = (byte: number): Buffer =>
            Buffer.concat([
              Buffer.from('{"version":1,"x":"'),
              Buffer.from([byte]),
              Buffer.from('"}'),
            ]);
          await put(oldIndex(), '');
          await put(managedIndex(), '');
          await writeFile(oldIndex(), index(0x80));
          await writeFile(managedIndex(), index(0x81));
          await start();
          expect(await readFile(oldIndex())).toEqual(index(0x80));
          expect(await readFile(managedIndex())).toEqual(index(0x81));
          expect(await readdir(home())).not.toContain('artifacts-index.json');
          expect(await finished()).toBe(true);
        });

        test('an artifact index that cannot be read holds nothing up', async () => {
          await put(oldIndex(), 'old');
          await put(managedIndex(), 'managed');
          const realFs = fsModule();
          const actualRead = realFs.readFile.bind(realFs);
          const unreadable = jest
            .spyOn(realFs, 'readFile')
            .mockImplementation((...args: Parameters<typeof actualRead>) =>
              args[0] === oldIndex() || args[0] === managedIndex()
                ? Promise.reject(denied())
                : actualRead(...args),
            );
          try {
            await start();
          } finally {
            unreadable.mockRestore();
          }
          expect(await finished()).toBe(true);
          expect(await text(join(managed('notes'), 'note.md'))).toBe('a note');
          expect(await text(oldIndex())).toBe('old');
          expect(await text(managedIndex())).toBe('managed');
        });
      });

      test("the home's own artifact index is kept when the old folder is gone", async () => {
        await put(
          join(dataRoot, 'standalone-chat', 'projects.json'),
          JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'p1' }] }),
        );
        await rm(project(), { recursive: true });
        await put(getCoworkArtifactsIndexFilePath(home()), '{"version":1}');
        await put(join(home(), 'artifacts-index.json'), 'my own file');
        await start();
        expect(await text(join(home(), 'artifacts-index.json'))).toBe(
          'my own file',
        );
      });

      const posixTest = process.platform === 'win32' ? test.skip : test;
      posixTest('a new home is as private as the old folder', async () => {
        await chmod(project(), 0o700);
        await start();
        expect((await stat(home())).mode & 0o777).toBe(0o700);
      });

      test('nothing moves when core-daemon is refused as the chat writer', async () => {
        await seed(place());
        const before = await text(tabs());
        const refuse = (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The daemon chat host is not running.',
              details: { reason: 'peer_chat_writer' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            }),
          );
        jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: { instruction: refuse, query: refuse },
          }),
        } as unknown as ReturnType<
          typeof DaemonAccess.getElectronDaemonConnections
        >);
        await start();
        expect(await text(tabs())).toBe(before);
        expect(await meta(place())).toBe(OLD);
        expect(await text(join(project(), '.git', 'HEAD'))).toBe(
          'old repository',
        );
        await expect(readdir(home())).rejects.toThrow('ENOENT');
        expect(getCoworkWorkspaceIdForLegacyChatProject('default')).toBeNull();
        expect(await finished()).toBe(false);
      });

      test('tabs that change while they are read are neither replaced nor removed', async () => {
        const homeTabs = getWorkspaceChatTabsFilePath(ws.id, 'home');
        const realFs = fsModule();
        const actualWrite = realFs.writeFile.bind(realFs);
        let wrote = false;
        const spy = jest
          .spyOn(realFs, 'writeFile')
          .mockImplementation(
            async (...args: Parameters<typeof actualWrite>) => {
              await actualWrite(...args);
              if (
                !wrote &&
                typeof args[0] === 'string' &&
                args[0].startsWith(homeTabs)
              ) {
                wrote = true;
                await actualWrite(homeTabs, 'written meanwhile');
              }
            },
          );
        try {
          await start();
        } finally {
          spy.mockRestore();
        }
        expect(wrote).toBe(true);
        expect(await text(homeTabs)).toBe('written meanwhile');
        expect(await text(tabs())).toContain('"t"');
        expect(await finished()).toBe(false);
      });
    });
  });

  test('a Cowork home is still made when core-daemon is refused as the chat writer, and other failures still fail (CAN-9908)', async () => {
    const ws = workspace('cowork');
    const answer = (
      payload: ConstructorParameters<typeof CanopyClientError>[0],
    ): void => {
      jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            instruction: () => Promise.reject(new CanopyClientError(payload)),
            query: () => Promise.reject(new CanopyClientError(payload)),
          },
        }),
      } as unknown as ReturnType<
        typeof DaemonAccess.getElectronDaemonConnections
      >);
    };
    answer({
      kind: 'failed_precondition',
      code: 'core.chat.history.writeFailed',
      message: 'Archived chat history could not be updated.',
      retry: { kind: 'never' },
    });
    await expect(ensureCoworkHomeScaffold(ws.id)).rejects.toMatchObject({
      payload: { code: 'core.chat.history.writeFailed' },
    });
    answer({
      kind: 'unavailable',
      message: 'The daemon chat host is not running.',
      details: { reason: 'peer_chat_writer' },
      retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
    });
    await expect(ensureCoworkHomeScaffold(ws.id)).resolves.toBeUndefined();
    expect(await readdir(join(ws.root, 'home'))).toContain('CLAUDE.md');
  });

  test('legacy history refuses an unproven reader, a wrong scope and linked storage', async () => {
    const ws = workspace('cowork');
    const workspaceId = ws.id;
    const scope = { workspaceId, worktreeId: 'home' };
    const daemon = historyDaemonForGolden(dataRoot);
    await expect(
      daemon.untrustedQuery('core.chat.history.records.page', {
        scope,
        view: 'ids',
      }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      daemon.query('core.chat.history.records.page', {
        scope: { ...scope, worktreeId: 'wrong' },
        view: 'ids',
      }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await mkdir(ws.root, { recursive: true });
    const outside = join(ws.root, 'unrelated');
    await mkdir(outside);
    await symlink(outside, join(ws.root, 'chat-history'), 'junction');
    await expect(
      scaffoldChatHistoryOnDaemon({ workspaceId }),
    ).rejects.toThrow();
    await expect(historyMayHoldSharedRun(workspaceId)).resolves.toBe(true);
    await expect(
      HistoryIndex.listHistoryChatIds(workspaceId),
    ).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  test('legacy history continues a full page and distinguishes corrupt metadata from absence', async () => {
    await mkdir(dataRoot, { recursive: true });
    const ws = workspace('cowork');
    await scaffoldChatHistoryOnDaemon({ workspaceId: ws.id });
    const ids = Array.from(
      { length: 65 },
      (_, i) => 'id-' + String(i).padStart(2, '0'),
    );
    for (const id of ids) await mkdir(join(ws.root, 'chat-history', id));
    await writeFile(join(ws.root, 'chat-history', 'id-64', 'meta.json'), '{');
    expect(await HistoryIndex.listHistoryChatIds(ws.id)).toEqual(ids);
    expect(
      await collectHistory(historyRecords(ws.id, 'metadata', 'id-64')),
    ).toEqual([{ chatId: 'id-64', unreadable: true }]);
    expect(
      await collectHistory(historyRecords(ws.id, 'metadata', 'id-63')),
    ).toEqual([{ chatId: 'id-63' }]);
  });

  test('whole-project transfer keeps chat history but not account-bound verification links', async () => {
    const ws = workspace('cowork');
    const chatId = 'chat-one';
    const scope = 'entry-one';
    const url = 'https://accounts.google.com/v3/signin/continue?plt=fixture';
    const ordinary = {
      type: 'text' as const,
      text: 'Here is the project brief.',
    };
    const guidance = {
      type: 'text' as const,
      text: 'Verify your Google account, then try again.',
    };
    const manualNotice = { ...guidance, antigravityVerification: {} };
    const tab: PersistedChatTab = {
      id: chatId,
      title: 'Project brief',
      createdAt: T0,
      messages: [
        { id: 'brief', role: 'user', timestamp: 1, blocks: [ordinary] },
        {
          id: 'verify',
          role: 'system',
          timestamp: 2,
          blocks: [{ ...guidance, antigravityVerification: { url } }],
        },
        {
          id: 'verify-manually',
          role: 'system',
          timestamp: 3,
          blocks: [manualNotice],
        },
      ],
    };
    const historyId = 'archived-one';
    const historyDir = join(ws.root, 'chat-history', historyId);
    const summary = 'A summary of our project brief.';
    await seed(ws, bytes([{ id: scope, createdAt: T0 }]));
    await writeFile(
      join(ws.root, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
    );
    await mkdir(join(ws.root, 'chats'));
    const retainedEvidence = '{"note":"Archived project brief."}';
    await writeFile(
      join(ws.root, 'chats', `${scope}.json.previous`),
      retainedEvidence,
    );
    await writeFile(
      join(ws.root, 'chats', `${scope}.json.interrupted`),
      JSON.stringify(tab),
    );
    await writeFile(
      join(ws.root, 'chats', `${scope}.json`),
      JSON.stringify({
        version: 1,
        activeTabId: chatId,
        tabs: [tab],
      } satisfies ChatTabsFile),
    );
    await mkdir(historyDir, { recursive: true });
    await writeFile(join(historyDir, 'summary.md'), summary);
    await writeFile(
      join(historyDir, 'conversation.json'),
      JSON.stringify({
        version: 1,
        projectId: ws.id,
        chatId: historyId,
        archivedAt: T1,
        tab: { ...tab, id: historyId },
      }),
    );

    const destination = join(dataRoot, '..', 'transfers');
    await mkdir(destination, { recursive: true });
    const { exportedPath } = z.object({ exportedPath: z.string() }).parse(
      await exportProject(undefined, {
        projectId: ws.id,
        destinationPath: destination,
      }),
    );
    async function expectPortableFiles(root: string): Promise<void> {
      const leaks: string[] = [];
      let keptEvidence = false;
      for (const relative of await readdir(root, { recursive: true })) {
        const path = join(root, relative);
        if (!(await stat(path)).isFile()) continue;
        const contents = await readFile(path);
        if (contents.includes(url)) leaks.push(relative);
        if (contents.equals(Buffer.from(retainedEvidence))) keptEvidence = true;
      }
      expect(leaks).toEqual([]);
      expect(keptEvidence).toBe(true);
    }
    await expectPortableFiles(exportedPath);
    const expectedBlocks = [[ordinary], [manualNotice], [manualNotice]];
    const exported = await new ChatStateV2Backend(
      new ChatStorageV2(exportedPath, scope),
    ).state({ chatIds: [chatId], fullTranscript: true });
    expect(
      exported.tabsFile.tabs
        .find((entry) => entry.id === chatId)
        ?.messages.map((message) => message.blocks),
    ).toEqual(expectedBlocks);

    async function storedTranscript(
      projectId: string,
    ): Promise<PersistedChatTab['messages'] | undefined> {
      if (!bundleRepository) throw new Error('No daemon repository');
      const state = await bundleRepository.getState(
        { projectId, worktreeId: scope },
        { chatIds: [chatId], fullTranscript: true },
        { initializeIfMissing: false },
      );
      return state.tabsFile.tabs.find((entry) => entry.id === chatId)?.messages;
    }
    async function transcripts(
      projectId: string,
    ): Promise<Array<PersistedChatTab['messages'] | undefined>> {
      return [
        await storedTranscript(projectId),
        (
          await readArchiveSnapshot(projectId, historyId, {
            chatIds: [historyId],
            fullTranscript: true,
          })
        )?.tab.messages,
      ];
    }
    async function checkImported(sourcePath: string): Promise<void> {
      const { project } = z
        .object({ project: z.object({ id: z.string() }) })
        .parse(await importProject(undefined, { sourcePath }));
      for (const messages of await transcripts(project.id)) {
        expect(messages?.map((message) => message.blocks)).toEqual(
          expectedBlocks,
        );
      }
      const root = join(dataRoot, 'workspaces', project.id);
      expect(
        await readFile(
          join(root, 'chat-history', historyId, 'summary.md'),
          'utf8',
        ),
      ).toBe(summary);
      await expectPortableFiles(root);
    }
    await checkImported(exportedPath);

    const older = join(destination, 'older-export');
    await mkdir(older);
    await cp(
      join(exportedPath, 'cowork-workspace.json'),
      join(older, 'cowork-workspace.json'),
    );
    for (const family of [
      'work-entries.json',
      'chat-storage-v2',
      'chat-storage-manifests',
      'chat-history',
    ])
      await cp(join(ws.root, family), join(older, family), { recursive: true });
    await checkImported(older);
    for (const messages of await transcripts(ws.id))
      expect(messages?.map((message) => message.blocks)).toEqual(
        tab.messages.map((message) => message.blocks),
      );
  }, 30000);

  test.each(['chat-history', 'history'])(
    'invalid later archive in %s leaves no partially imported workspace',
    async (historyDirectory) => {
      const bundle = join(dataRoot, '..', `bad-archive-${historyDirectory}`);
      const history = join(bundle, historyDirectory);
      const workspaces = join(dataRoot, 'workspaces');
      await mkdir(workspaces, { recursive: true });
      const before = (await readdir(workspaces)).sort();
      const existingIndex = before.includes('index.json')
        ? await readFile(join(workspaces, 'index.json'))
        : undefined;
      const chatId = 'a-valid';
      await mkdir(join(history, chatId), { recursive: true });
      await writeFile(
        join(history, chatId, 'conversation.json'),
        JSON.stringify({
          version: 1,
          projectId: 'source',
          chatId,
          archivedAt: T1,
          tab: {
            id: chatId,
            title: 'First archive',
            createdAt: T0,
            messages: [],
          },
        }),
      );
      await mkdir(join(history, 'z-invalid'));
      await writeFile(join(history, 'z-invalid', 'conversation.json'), '{}');
      if (historyDirectory === 'chat-history') {
        await writeFile(
          join(bundle, 'cowork-workspace.json'),
          JSON.stringify({ version: 2, name: 'Imported project' }),
        );
        await mkdir(join(bundle, 'chat-storage-manifests'));
        await mkdir(join(bundle, 'chat-storage-v2'));
      }

      await expect(
        importProject(undefined, { sourcePath: bundle }),
      ).rejects.toThrow(/Invalid standalone archive snapshot: .*z-invalid/);
      expect((await readdir(workspaces)).sort()).toEqual(before);
      if (existingIndex) {
        expect(await readFile(join(workspaces, 'index.json'))).toEqual(
          existingIndex,
        );
      }
    },
  );

  test('export copies the registry bytes; import preflight refuses bad registries', async () => {
    const ws = workspace('cowork');
    const registry = `${bytes([{ id: 'a', createdAt: T0, pinned: false }])}\n`;
    await seed(ws, registry);
    await writeFile(
      join(ws.root, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
      'utf8',
    );
    const destination = join(dataRoot, '..', 'exports');
    await mkdir(destination, { recursive: true });
    const exported = await exportProject(undefined, {
      projectId: ws.id,
      destinationPath: destination,
    });
    expect(exported).toEqual({
      exportedPath: join(destination, `${ws.id}-export`),
    });
    const bundle = join(destination, `${ws.id}-export`);
    expect(await readFile(join(bundle, 'work-entries.json'), 'utf8')).toBe(
      registry,
    );
    expect(await raw(ws)).toBe(registry);

    const { project } = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await importProject(undefined, { sourcePath: bundle }));
    expect(project.id).not.toBe(ws.id);
    const importedRoot = join(dataRoot, 'workspaces', project.id);
    expect(
      await readFile(join(importedRoot, 'work-entries.json'), 'utf8'),
    ).toBe(registry);
    await expect(listWorkEntryIds(project.id)).resolves.toEqual(['a']);
    const before = (await readdir(join(dataRoot, 'workspaces'))).sort();
    await writeFile(join(bundle, 'work-entries.json'), '{"version":2}', 'utf8');
    expect(
      await rejection(importProject(undefined, { sourcePath: bundle })),
    ).toBe('Invalid work-entry registry');
    await rm(join(bundle, 'work-entries.json'));
    await symlink(registryPath(ws), join(bundle, 'work-entries.json'));
    expect(
      await rejection(importProject(undefined, { sourcePath: bundle })),
    ).toBe('Imported project bundles cannot contain symlinks');
    expect((await readdir(join(dataRoot, 'workspaces'))).sort()).toEqual(
      before,
    );
  });

  test('the core-runtime portable filter strips the union of both filters', async () => {
    const url = 'https://accounts.google.com/v3/signin/continue?plt=fixture';
    const root = await mkdtemp(join(dataRoot, '..', 'filter-parity-'));
    const evidence: Array<{ name: string; text: string; pr14172: boolean }> = [
      {
        name: 'verification.json',
        text: JSON.stringify({ antigravityVerification: { url } }),
        pr14172: true,
      },
      {
        name: 'binding.json',
        text: JSON.stringify({ request: { agentWindowBinding: 'window-1' } }),
        pr14172: true,
      },
      {
        name: 'empty-binding.json',
        text: JSON.stringify({ agentWindowBinding: '' }),
        pr14172: false,
      },
      {
        name: 'prose.json',
        text: JSON.stringify({
          text: 'The antigravityVerification and agentWindowBinding fields.',
        }),
        pr14172: false,
      },
      {
        name: 'torn.jsonl',
        text: `{"ok":true}\n{"agentWindowBinding": "w`,
        pr14172: true,
      },
      {
        name: 'torn-verification.jsonl',
        text: `{"antigravityVerification": {"url": "${url}`,
        pr14172: true,
      },
      {
        name: 'clean.json',
        text: '{"note":"Archived brief."}',
        pr14172: false,
      },
    ];
    for (const { name, text, pr14172 } of evidence) {
      const path = join(root, name);
      await writeFile(path, text);
      const develop = await chatEvidenceFileHasVerification(path);
      const union = develop || pr14172;
      expect([name, await portableEvidenceFileHasHostData(path)]).toEqual([
        name,
        union,
      ]);
      expect([name, await keepPortableEvidence(path)]).toEqual([name, !union]);
    }
    const verify = {
      id: 'verify',
      role: 'system' as const,
      timestamp: 1,
      blocks: [
        {
          type: 'text' as const,
          text: 'Verify your account.',
          antigravityVerification: { url },
        },
        { type: 'text' as const, text: 'Plain text.' },
      ],
    };
    const plain = {
      id: 'plain',
      role: 'user' as const,
      timestamp: 2,
      blocks: [{ type: 'text' as const, text: 'Hello.' }],
    };
    expect(coreRuntimePortableChatMessage(verify)).toEqual({
      ...verify,
      blocks: [
        {
          type: 'text',
          text: 'Verify your account.',
          antigravityVerification: {},
        },
        { type: 'text', text: 'Plain text.' },
      ],
    });
    expect(coreRuntimePortableChatMessage(plain)).toEqual(plain);
    expect(
      JSON.stringify(coreRuntimePortableChatMessage(verify)),
    ).not.toContain(url);
    const tab = {
      id: 'chat',
      title: 'Chat',
      createdAt: T0,
      messages: [],
      agentContextWindowChatId: 'window-chat',
      remoteTurnLatch: 'remote-input',
      remoteTurnPendingBind: { turnId: 'turn', inputId: 'input' },
      inputDelivery: {
        rows: [{ id: 'bound', agentWindowBinding: 'w' }, { id: 'free' }],
      },
    };
    const indexes = {
      live: {
        tabs: [tab],
        runtimeByChatId: {
          chat: {
            queuedMessages: [
              { id: 'q-bound', request: { agentWindowBinding: 'w' } },
              { id: 'q-free', request: {} },
            ],
          },
        },
      },
      archive: { archived: [{ archivedAt: T1, tab: { ...tab, id: 'old' } }] },
      recovery: {},
    };
    projectPortableChatIndexes(indexes as never, true);
    for (const projected of [
      indexes.live.tabs[0],
      indexes.archive.archived[0].tab,
    ]) {
      expect(projected).not.toHaveProperty('agentContextWindowChatId');
      expect(projected).not.toHaveProperty('remoteTurnPendingBind');
      expect(projected.remoteTurnLatch).toBe('remote-input');
      expect(projected.inputDelivery.rows).toEqual([{ id: 'free' }]);
    }
    expect(indexes.live.runtimeByChatId.chat.queuedMessages).toEqual([
      { id: 'q-free', request: {} },
    ]);
  });

  test('the daemon staging area is cleaned on success, on failure and at start', async () => {
    const staging = join(dataRoot, 'chat-bundle-staging');
    async function stagedFolders(): Promise<string[]> {
      return readdir(staging).catch((): string[] => []);
    }
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    await writeFile(
      join(ws.root, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
    );
    const historyDir = join(ws.root, 'chat-history', 'archived');
    await mkdir(historyDir, { recursive: true });
    await writeFile(
      join(historyDir, 'conversation.json'),
      JSON.stringify({
        version: 1,
        projectId: ws.id,
        chatId: 'archived',
        archivedAt: T1,
        tab: { id: 'archived', title: 'Archived', createdAt: T0, messages: [] },
      }),
    );
    const destination = await mkdtemp(join(dataRoot, '..', 'staging-export-'));
    const { exportedPath } = z.object({ exportedPath: z.string() }).parse(
      await exportProject(undefined, {
        projectId: ws.id,
        destinationPath: destination,
      }),
    );
    expect(await stagedFolders()).toEqual([]);
    await importProject(undefined, { sourcePath: exportedPath });
    expect(await stagedFolders()).toEqual([]);

    await writeFile(
      join(exportedPath, 'chat-history', 'archived', 'conversation.json'),
      '{}',
    );
    await rm(
      join(exportedPath, 'chat-history', 'archived', 'chat-storage-v2'),
      { recursive: true, force: true },
    );
    await rm(
      join(exportedPath, 'chat-history', 'archived', 'chat-storage-manifests'),
      { recursive: true, force: true },
    );
    await expect(
      importProject(undefined, { sourcePath: exportedPath }),
    ).rejects.toThrow(/Invalid standalone archive snapshot: archived/);
    expect(await stagedFolders()).toEqual([]);

    const orphan = join(staging, randomUUID());
    await mkdir(join(orphan, 'portable'), { recursive: true });
    await writeFile(join(orphan, 'bundle.json'), '{}');
    const restarted = createDaemonChatBundleModule({
      dataRoot,
      getRepository: () => undefined,
    });
    const daemon = createCanopyDispatcher({
      profile: 'core',
      definitions: restarted.definitions,
      handlers: restarted.handlers,
    });
    await daemon.instruction(
      'core.chat.bundle.discard',
      { stagingId: randomUUID() },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:chat-lifecycle',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
        },
        metadata: { idempotencyKey: randomUUID() },
      },
    );
    expect(await stagedFolders()).toEqual([]);
  });

  async function legacyBundle(chatIds: readonly string[]): Promise<string> {
    await mkdir(dataRoot, { recursive: true });
    const source = await mkdtemp(join(dataRoot, '..', 'legacy-bundle-'));
    const tabs: PersistedChatTab[] = chatIds.map((id) => ({
      id,
      title: `Chat ${id}`,
      createdAt: T0,
      messages: [
        {
          id: `${id}-message`,
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: `About ${id}` }],
        },
      ],
    }));
    await writeFile(
      join(source, 'chat-tabs.json'),
      JSON.stringify({
        version: 1,
        activeTabId: chatIds[0] ?? '',
        tabs,
      } satisfies ChatTabsFile),
    );
    return source;
  }

  test("a legacy bundle's flat home chats become Work Entries in daemon storage before the import succeeds (CAN-6995 push 5)", async () => {
    const source = await legacyBundle(['first', 'second']);
    const { project } = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await importProject(undefined, { sourcePath: source }));
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    expect((await listWorkEntryIds(project.id)).sort()).toEqual([
      'first',
      'second',
    ]);
    for (const id of ['first', 'second']) {
      const { tabsFile } = await repository.getState(
        { projectId: project.id, worktreeId: id },
        { chatIds: [id], fullTranscript: true },
        { initializeIfMissing: false },
      );
      expect(tabsFile.tabs.map((tab) => tab.id)).toEqual([id]);
      expect(tabsFile.activeTabId).toBe(id);
      expect(tabsFile.tabs[0]?.messages.map((message) => message.id)).toEqual([
        `${id}-message`,
      ]);
    }
    const home = await repository.getState({
      projectId: project.id,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    });
    expect(home.tabsFile.tabs).toEqual([]);
  });

  test('an install whose outcome is unknown keeps its staging, and a discard waits for that install (CAN-6995 push 5)', async () => {
    const staging = join(dataRoot, 'chat-bundle-staging');
    const stagedFolders = (): Promise<string[]> =>
      readdir(staging).catch((): string[] => []);
    const scripted = bundleClient;
    const repository = bundleRepository;
    if (!scripted || !repository) throw new Error('No scripted daemon.');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (...args) => {
        await held;
        return importScope(...args);
      });
    const sent: string[] = [];
    let installing: Promise<unknown> | undefined;
    jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
      get: jest.fn().mockResolvedValue({
        client: {
          query: scripted.query,
          instruction: (
            operation: string,
            params: unknown,
            options?: { metadata?: { idempotencyKey?: string } },
          ): Promise<unknown> => {
            sent.push(operation);
            if (operation !== 'core.chat.bundle.install')
              return scripted.instruction(operation, params, options);
            installing = scripted.instruction(operation, params, options);
            return Promise.reject(new CanopyOutcomeUnknownError());
          },
        },
      }),
    } as unknown as ReturnType<
      typeof DaemonAccess.getElectronDaemonConnections
    >);

    const source = await legacyBundle(['only']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(sent).toEqual([
      'core.chat.bundle.prepare',
      'core.chat.history.scaffold',
      'core.chat.bundle.install',
    ]);
    const [stagingId] = await stagedFolders();
    expect(stagingId).toBeDefined();

    let discarded = false;
    const discard = scripted
      .instruction('core.chat.bundle.discard', { stagingId })
      .then((result) => {
        discarded = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(discarded).toBe(false);
    expect(await stagedFolders()).toEqual([stagingId]);
    release();
    await expect(installing).resolves.toMatchObject({
      workEntries: [{ id: 'only', createdAt: T0 }],
    });
    await expect(discard).resolves.toEqual({ discarded: true });
    expect(await stagedFolders()).toEqual([]);
  });

  async function stagedLegacy(chatIds: readonly string[]): Promise<{
    stagingId: string;
    workspaceId: string;
  }> {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const source = await legacyBundle(chatIds);
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath: source,
        layout: 'legacy',
        storageClosure: false,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Staged', T0);
    return { stagingId, workspaceId };
  }

  function holdImports(): {
    release: () => void;
    calls: () => number;
  } {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const importScope = repository.importScope.bind(repository);
    const spy = jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (...args) => {
        await held;
        return importScope(...args);
      });
    return { release, calls: () => spy.mock.calls.length };
  }

  test('an install and a discard of one staging started together run one after the other (CAN-6995 push 6, S3b)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const staging = join(dataRoot, 'chat-bundle-staging');
    const { stagingId, workspaceId } = await stagedLegacy(['only']);
    const { release } = holdImports();
    const install = scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    const discard = scripted.instruction('core.chat.bundle.discard', {
      stagingId,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await readdir(staging)).toContain(stagingId);
    release();
    await expect(install).resolves.toMatchObject({
      workEntries: [{ id: 'only', createdAt: T0 }],
    });
    await expect(discard).resolves.toEqual({ discarded: true });
    expect(await readdir(staging)).not.toContain(stagingId);
  });

  test('two installs of one staging started together import it once (CAN-6995 push 6, S3b)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const { stagingId, workspaceId } = await stagedLegacy(['only']);
    const { release, calls } = holdImports();
    const first = scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    const second = scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await expect(first).resolves.toMatchObject({
      workEntries: [{ id: 'only', createdAt: T0 }],
    });
    await expect(second).rejects.toMatchObject({
      payload: { code: 'core.chat.bundle.stagingNotFound' },
    });
    expect(calls()).toBe(1);
  });

  test('a lost install reply still leaves the split chats their Work Entry rows (CAN-6995 push 6, S4)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    let workspaceId: string | undefined;
    jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
      get: jest.fn().mockResolvedValue({
        client: {
          query: scripted.query,
          instruction: async (
            operation: string,
            params: unknown,
            options?: { metadata?: { idempotencyKey?: string } },
          ): Promise<unknown> => {
            if (operation !== 'core.chat.bundle.install')
              return scripted.instruction(operation, params, options);
            workspaceId = z
              .object({ workspaceId: z.string() })
              .parse(params).workspaceId;
            await scripted.instruction(operation, params, options);
            throw new CanopyOutcomeUnknownError();
          },
        },
      }),
    } as unknown as ReturnType<
      typeof DaemonAccess.getElectronDaemonConnections
    >);
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test("a split legacy bundle's scopes keep only their own chats' metadata, so later writes succeed (CAN-6995 push 6, M2)", async () => {
    await mkdir(dataRoot, { recursive: true });
    const source = await mkdtemp(join(dataRoot, '..', 'legacy-bundle-'));
    const tab = (id: string): PersistedChatTab => ({
      id,
      title: `Chat ${id}`,
      createdAt: T0,
      messages: [
        {
          id: `${id}-message`,
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: `About ${id}` }],
        },
      ],
    });
    await writeFile(
      join(source, 'chat-tabs.json'),
      JSON.stringify({
        version: 1,
        activeTabId: 'second',
        lastActiveEditableChatId: 'second',
        tabs: [tab('first'), tab('second')],
        pendingQuestions: [
          {
            requestId: 'question-first',
            chatId: 'first',
            questions: [{ question: 'Which?', options: ['A', 'B'] }],
          },
        ],
      } satisfies ChatTabsFile),
    );
    const { project } = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await importProject(undefined, { sourcePath: source }));
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    for (const id of ['first', 'second']) {
      const scope = { projectId: project.id, worktreeId: id };
      const { tabsFile } = await repository.getState(scope);
      expect(tabsFile.activeTabId).toBe(id);
      expect(tabsFile.lastActiveEditableChatId ?? id).toBe(id);
      expect(
        (tabsFile.pendingQuestions ?? []).map((question) => question.chatId),
      ).toEqual(id === 'first' ? ['first'] : []);
      await repository.transact(
        scope,
        [
          {
            type: 'message.upserted',
            chatId: id,
            message: {
              id: `${id}-later`,
              role: 'user',
              timestamp: 2,
              blocks: [{ type: 'text', text: 'Later' }],
            },
          },
        ],
        { source: 'migration' },
      );
    }
  });

  test("a bundle's founding home chat joins its entry when the staged entry scope doesn't hold it (CAN-6995 push 6, M3)", async () => {
    const scripted = bundleClient;
    const repository = bundleRepository;
    if (!scripted || !repository) throw new Error('No scripted daemon.');
    await mkdir(dataRoot, { recursive: true });
    const source = await mkdtemp(join(dataRoot, '..', 'mixed-bundle-'));
    const tab = (id: string): PersistedChatTab => ({
      id,
      title: `Chat ${id}`,
      createdAt: T0,
      messages: [
        {
          id: `${id}-message`,
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: `About ${id}` }],
        },
      ],
    });
    const file = (tabs: PersistedChatTab[]): string =>
      JSON.stringify({
        version: 1,
        activeTabId: tabs[0]?.id ?? '',
        tabs,
      } satisfies ChatTabsFile);
    await mkdir(join(source, 'chats'));
    await writeFile(
      join(source, 'chats', 'home.json'),
      file([tab('alpha'), tab('gamma')]),
    );
    await writeFile(join(source, 'chats', 'alpha.json'), file([tab('beta')]));
    await writeFile(join(source, 'chats', 'gamma.json'), file([]));
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath: source,
        layout: 'bundle',
        storageClosure: false,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Mixed', T0);
    await scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    const ids = async (worktreeId: string): Promise<string[]> =>
      (
        await repository.getState({ projectId: workspaceId, worktreeId })
      ).tabsFile.tabs
        .map(({ id }) => id)
        .sort();
    expect(await ids('alpha')).toEqual(['alpha', 'beta']);
    expect(await ids('gamma')).toEqual(['gamma']);
  });

  test('a failure after a committed install keeps the split Work Entry rows (CAN-6995 push 7, S4)', async () => {
    jest
      .spyOn(HistoryIndex, 'rebuildHistoryIndex')
      .mockRejectedValueOnce(new Error('history index unwritable'));
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    const installs: string[] = [];
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        installs.push(scope.projectId);
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toThrow('history index unwritable');
    const [workspaceId] = installs;
    if (!workspaceId) throw new Error('The install never committed.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('a partially committed install keeps exactly the rows of the scopes it committed (CAN-6995 push 7, S4)', async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId === 'second')
          throw new Error('disk full on the second entry');
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.chat.bundle.installFailed',
        details: { committedWorkEntryIds: ['first'] },
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect(await listWorkEntryIds(workspaceId)).toEqual(['first']);
    const { tabsFile } = await repository.getState({
      projectId: workspaceId,
      worktreeId: 'first',
    });
    expect(tabsFile.tabs.map(({ id }) => id)).toEqual(['first']);
  });

  test("a failure right after an entry's journal is published keeps its row, which recovery may still apply (CAN-6995 push 8, S4)", async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, source, metadata, options, guard) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId !== 'second')
          return importScope(scope, source, metadata, options, guard);
        return importScope(
          scope,
          source,
          metadata,
          {
            ...options,
            onPublished: () => {
              options?.onPublished?.();
              throw new Error('apply failed after the journal was published');
            },
          },
          guard,
        );
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.chat.bundle.installFailed',
        details: { committedWorkEntryIds: ['first', 'second'] },
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('a rollback keeps a split row the user changed after the import inserted it (CAN-6995 push 8, S4)', async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId === 'second') {
          await updateWorkEntryRegistry(scope.projectId, (entries) =>
            Promise.resolve(
              entries.map((entry) =>
                entry.id === 'second'
                  ? { ...entry, title: 'Renamed while importing', hasUserChanges: true } // prettier-ignore
                  : entry,
              ),
            ),
          );
          throw new Error('disk full on the second entry');
        }
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.chat.bundle.installFailed',
        details: { committedWorkEntryIds: ['first'] },
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('a rollback keeps a split row another window reused as an empty entry before the refusal (CAN-6995 push 9, S4)', async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId === 'second') {
          await updateWorkEntryRegistry(scope.projectId, (entries) =>
            Promise.resolve(
              entries.map((entry) =>
                entry.id === 'second'
                  ? { ...entry, lastTouchedAt: '2099-01-01T00:00:00.000Z' }
                  : entry,
              ),
            ),
          );
          throw new Error('disk full on the second entry');
        }
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.chat.bundle.installFailed',
        details: { committedWorkEntryIds: ['first'] },
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('a rollback keeps a split row whose creator another window replaced, with its watermark unchanged (CAN-6995 push 10, S4)', async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId === 'second') {
          await updateWorkEntryRegistry(scope.projectId, (entries) =>
            Promise.resolve(
              entries.map((entry) =>
                entry.id === 'second'
                  ? {
                      ...entry,
                      createdBy: {
                        kind: 'bot' as const,
                        botId: 'bot_01hzx5k9m2n3p4q5r6s7t8v9wx' as const,
                      },
                    }
                  : entry,
              ),
            ),
          );
          throw new Error('disk full on the second entry');
        }
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.chat.bundle.installFailed',
        details: { committedWorkEntryIds: ['first'] },
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect((await listWorkEntryIds(workspaceId)).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  test('a refused install rolls its rows back inside its own project operation, before a queued one runs (CAN-6995 push 9, S4)', async () => {
    const repository = bundleRepository;
    if (!repository) throw new Error('No scripted daemon repository.');
    let workspaceId: string | undefined;
    let reachedSecond: () => void = () => undefined;
    const atSecond = new Promise<void>((resolve) => {
      reachedSecond = resolve;
    });
    let releaseSecond: () => void = () => undefined;
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const importScope = repository.importScope.bind(repository);
    jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (scope, ...rest) => {
        workspaceId = scope.projectId;
        if (scope.worktreeId === 'second') {
          reachedSecond();
          await second;
          throw new Error('disk full on the second entry');
        }
        return importScope(scope, ...rest);
      });
    const source = await legacyBundle(['first', 'second']);
    const imported = importProject(undefined, { sourcePath: source });
    await atSecond;
    const projectId = workspaceId;
    if (!projectId) throw new Error('The install never reached the daemon.');
    const queued = serializeChatProjectOperation(async () =>
      (await listWorkEntryIds(projectId)).sort(),
    );
    releaseSecond();
    await expect(imported).rejects.toMatchObject({
      payload: { code: 'core.chat.bundle.installFailed' },
    });
    await expect(queued).resolves.toEqual(['first']);
    expect((await listWorkEntryIds(projectId)).sort()).toEqual(['first']);
  });

  test('an install the daemon refuses as not ready, before any write, removes the rows main added (CAN-6995 push 8, S4)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const notReady = createDaemonChatBundleModule({
      dataRoot,
      getRepository: () => undefined,
    });
    const notReadyDaemon = createCanopyDispatcher({
      profile: 'core',
      definitions: notReady.definitions,
      handlers: notReady.handlers,
    });
    let workspaceId: string | undefined;
    const instruction = async (
      operation: string,
      params: unknown,
      options: { metadata?: { idempotencyKey?: string } } = {},
    ): Promise<unknown> => {
      if (operation !== 'core.chat.bundle.install')
        return scripted.instruction(operation, params, options);
      workspaceId = z
        .object({ workspaceId: z.string() })
        .parse(params).workspaceId;
      try {
        return await notReadyDaemon.instruction(
          'core.chat.bundle.install',
          params,
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:chat-lifecycle',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: ['core.chat.write'],
              dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
            },
            metadata: {
              idempotencyKey: options.metadata?.idempotencyKey ?? randomUUID(),
            },
          },
        );
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new CanopyClientError(error.payload)
          : error;
      }
    };
    jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
      get: jest
        .fn()
        .mockResolvedValue({ client: { instruction, query: scripted.query } }),
    } as unknown as ReturnType<
      typeof DaemonAccess.getElectronDaemonConnections
    >);
    const source = await legacyBundle(['first', 'second']);
    await expect(
      importProject(undefined, { sourcePath: source }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.chat.bundle.hostNotReady',
      },
    });
    if (!workspaceId) throw new Error('The install never reached the daemon.');
    expect(await listWorkEntryIds(workspaceId)).toEqual([]);
  });

  async function mixedBundle(
    scopes: Record<string, ChatTabsFile>,
  ): Promise<string> {
    await mkdir(dataRoot, { recursive: true });
    const source = await mkdtemp(join(dataRoot, '..', 'mixed-bundle-'));
    await mkdir(join(source, 'chats'));
    for (const [scopeId, file] of Object.entries(scopes))
      await writeFile(
        join(source, 'chats', `${scopeId}.json`),
        JSON.stringify(file),
      );
    return source;
  }

  const chatTab = (id: string, kind?: 'file'): PersistedChatTab => ({
    id,
    title: `Chat ${id}`,
    createdAt: T0,
    ...(kind && { kind }),
    messages: kind
      ? []
      : [
          {
            id: `${id}-message`,
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: `About ${id}` }],
          },
        ],
  });

  test("a founding home chat merged into its entry keeps both scopes' pending approvals (CAN-6995 push 7, I2)", async () => {
    const scripted = bundleClient;
    const repository = bundleRepository;
    if (!scripted || !repository) throw new Error('No scripted daemon.');
    const approval = (chatId: string): PersistedPendingApproval => ({
      requestId: `approval-${chatId}`,
      chatId,
      event: {
        requestId: `approval-${chatId}`,
        projectId: 'staged',
        worktreeId: 'staged',
        chatId,
        provider: 'claude',
        title: 'Run a command',
        details: { kind: 'command', command: 'ls' },
      },
    });
    const source = await mixedBundle({
      home: {
        version: 1,
        activeTabId: 'alpha',
        tabs: [chatTab('alpha')],
        pendingApprovals: [approval('alpha')],
      },
      alpha: {
        version: 1,
        activeTabId: 'beta',
        tabs: [chatTab('beta')],
        pendingApprovals: [approval('beta')],
      },
    });
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath: source,
        layout: 'bundle',
        storageClosure: false,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Approvals', T0);
    await scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    const { tabsFile } = await repository.getState({
      projectId: workspaceId,
      worktreeId: 'alpha',
    });
    expect(tabsFile.tabs.map(({ id }) => id).sort()).toEqual(['alpha', 'beta']);
    expect(
      (tabsFile.pendingApprovals ?? [])
        .map(({ requestId }) => requestId)
        .sort(),
    ).toEqual(['approval-alpha', 'approval-beta']);
  });

  test("a split two-chat legacy backup's recovery evidence stays with the home scope, never in a chat's entry (CAN-6995 push 7, M2)", async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const backup = JSON.stringify({
      version: 1,
      activeTabId: 'first',
      tabs: [chatTab('first'), chatTab('second')],
    });
    const source = await mixedBundle({
      home: {
        version: 1,
        activeTabId: 'first',
        tabs: [chatTab('first'), chatTab('second')],
      },
    });
    await writeFile(join(source, 'chats', 'home.json.previous'), backup);
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath: source,
        layout: 'bundle',
        storageClosure: false,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Backup', T0);
    await scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    const evidenceScopes: string[] = [];
    const walk = async (
      directory: string,
      inProject: boolean,
    ): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true }))
        if (entry.isDirectory()) {
          const path = join(directory, entry.name);
          if (entry.name === 'recovery-evidence') {
            if (inProject) evidenceScopes.push(basename(directory));
          } else await walk(path, inProject || entry.name === workspaceId);
        }
    };
    await walk(dataRoot, false);
    expect(evidenceScopes).toEqual([COWORK_HOME_WORKTREE_ID]);
  });

  test('an archived chat a bundle carries out or in loses its pending turn bind and keeps its remote mark (CAN-9907)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    const remoteTurnLatch = 'remote-input';
    const archiveIn = async (history: string): Promise<void> => {
      await mkdir(join(history, 'archived'), { recursive: true });
      await writeFile(
        join(history, 'archived', 'conversation.json'),
        JSON.stringify({
          version: 1,
          projectId: 'exported',
          chatId: 'archived',
          archivedAt: T1,
          tab: {
            ...chatTab('archived'),
            remoteTurnLatch,
            remoteTurnPendingBind: { turnId: 'turn', inputId: 'input' },
          },
        }),
      );
    };
    const marksIn = async (history: string): Promise<unknown[]> => {
      const { archive } = await new ChatStorageV2(
        join(history, 'archived'),
        'archived',
      ).indexes();
      return archive.archived.map(({ tab }) => ({
        id: tab.id,
        remoteTurnLatch: tab.remoteTurnLatch,
        remoteTurnPendingBind: tab.remoteTurnPendingBind,
      }));
    };
    const historyOf = (workspaceId: string): string =>
      join(dataRoot, 'workspaces', workspaceId, 'chat-history');
    await mkdir(dataRoot, { recursive: true });

    const { id: exportedId } = await createCoworkWorkspace('Exported', T0);
    await archiveIn(historyOf(exportedId));
    const destinationPath = await mkdtemp(join(dataRoot, '..', 'exported-'));
    await scripted.instruction('core.chat.bundle.export', {
      workspaceId: exportedId,
      destinationPath,
      scopeIds: [],
    });
    expect(await marksIn(join(destinationPath, 'chat-history'))).toEqual([
      { id: 'archived', remoteTurnLatch },
    ]);

    const sourcePath = await mixedBundle({
      home: { version: 1, activeTabId: 'alpha', tabs: [chatTab('alpha')] },
    });
    await archiveIn(join(sourcePath, 'chat-history'));
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath,
        layout: 'bundle',
        storageClosure: false,
      }),
    );
    const { id: importedId } = await createCoworkWorkspace('Imported', T0);
    await scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId: importedId,
    });
    expect(await marksIn(historyOf(importedId))).toEqual([
      { id: 'archived', remoteTurnLatch },
    ]);
  });

  async function stagedExport(
    scopes: readonly { id: string; chatId: string; format4: boolean }[],
  ): Promise<{ stagingId: string; workspaceId: string }> {
    const scripted = bundleClient;
    const repository = bundleRepository;
    if (!scripted || !repository) throw new Error('No scripted daemon.');
    const { id: projectId } = await createCoworkWorkspace('Exported', T0);
    const promoting = new ChatStateV2Repository({
      ...DAEMON_CHAT_REPOSITORY_OPTIONS,
      writerPrincipal: 'daemon',
      format4Promotion: (): boolean => true,
    });
    try {
      for (const { id, chatId, format4 } of scopes) {
        const writer = format4 ? promoting : repository;
        const scope = { projectId, worktreeId: id };
        await writer.transact(
          scope,
          [{ type: 'tab.created', tab: chatTab(chatId) }],
          { source: 'migration' },
        );
        if (format4)
          for (const content of FORMAT_4_ONLY_CONTENT)
            await addFormat4OnlyContent(content, {
              repository: writer,
              scope,
              chatId,
              directory: scopeDirectory(projectId, id),
            });
      }
    } finally {
      await promoting.drainAll();
    }
    const sourcePath = await mkdtemp(join(dataRoot, '..', 'exported-'));
    await scripted.instruction('core.chat.bundle.export', {
      workspaceId: projectId,
      destinationPath: sourcePath,
      scopeIds: scopes.map(({ id }) => id),
    });
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath,
        layout: 'bundle',
        storageClosure: true,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Imported', T0);
    return { stagingId, workspaceId };
  }
  const scopeDirectory = (projectId: string, scopeId: string): string =>
    join(dataRoot, 'workspaces', projectId, 'chat-storage-v2', scopeId);

  test.each([
    {
      what: 'an entry',
      scopes: [{ id: 'delta', chatId: 'delta', format4: true }],
      entry: 'delta',
      chat: 'delta',
      holds: ['delta'],
    },
    {
      what: 'a home chat that becomes an entry',
      scopes: [{ id: COWORK_HOME_WORKTREE_ID, chatId: 'alpha', format4: true }],
      entry: 'alpha',
      chat: 'alpha',
      holds: ['alpha'],
    },
    {
      what: 'a home chat that joins an entry imported from format 3',
      scopes: [
        { id: 'alpha', chatId: 'beta', format4: false },
        { id: COWORK_HOME_WORKTREE_ID, chatId: 'alpha', format4: true },
      ],
      entry: 'alpha',
      chat: 'alpha',
      holds: ['alpha', 'beta'],
    },
  ])(
    'a format 4 bundle keeps the child stream and the paged message of $what (CAN-9912)',
    async ({ scopes, entry, chat, holds }) => {
      const scripted = bundleClient;
      const repository = bundleRepository;
      if (!scripted || !repository) throw new Error('No scripted daemon.');
      await mkdir(dataRoot, { recursive: true });
      const { stagingId, workspaceId } = await stagedExport(scopes);
      const failures: string[] = [];
      const importScope = repository.importScope.bind(repository);
      jest
        .spyOn(repository, 'importScope')
        .mockImplementation(async (...args) => {
          try {
            await importScope(...args);
          } catch (error) {
            failures.push(String(error));
            throw error;
          }
        });
      await scripted
        .instruction('core.chat.bundle.install', { stagingId, workspaceId })
        .catch((error: unknown) => failures.push(String(error)));
      expect(failures).toEqual([]);
      const scope = { projectId: workspaceId, worktreeId: entry };
      const { tabsFile } = await repository.getState(scope);
      expect(tabsFile.tabs.map(({ id }) => id).sort()).toEqual(holds);
      for (const content of FORMAT_4_ONLY_CONTENT)
        expect(
          await readFormat4OnlyContent(content, {
            repository,
            scope,
            chatId: chat,
            directory: scopeDirectory(workspaceId, entry),
          }),
        ).toEqual(FORMAT_4_ONLY_TEXT[content]);
    },
  );

  test('a format 3 bundle leaves every imported scope in format 3 (CAN-9912)', async () => {
    const scripted = bundleClient;
    if (!scripted) throw new Error('No scripted daemon.');
    await mkdir(dataRoot, { recursive: true });
    const { stagingId, workspaceId } = await stagedExport([
      { id: 'alpha', chatId: 'beta', format4: false },
      { id: 'delta', chatId: 'delta', format4: false },
      { id: COWORK_HOME_WORKTREE_ID, chatId: 'alpha', format4: false },
    ]);
    await scripted.instruction('core.chat.bundle.install', {
      stagingId,
      workspaceId,
    });
    await bundleRepository?.drainAll();
    const restarted = new ChatStateV2Repository({
      ...DAEMON_CHAT_REPOSITORY_OPTIONS,
      writerPrincipal: 'daemon',
    });
    bundleRepository = restarted;
    for (const [worktreeId, holds] of [
      ['alpha', ['alpha', 'beta']],
      ['delta', ['delta']],
    ] as const) {
      const scope = { projectId: workspaceId, worktreeId };
      const { tabsFile } = await restarted.getState(scope);
      expect(tabsFile.tabs.map(({ id }) => id).sort()).toEqual(holds);
      expect(await restarted.generationStoreReadiness(scope)).toMatchObject({
        formatVersion: 3,
      });
    }
  });

  test('a file tab sharing its id with a founding home chat refuses the install before anything is written (CAN-6995 push 7, M3)', async () => {
    const scripted = bundleClient;
    const repository = bundleRepository;
    if (!scripted || !repository) throw new Error('No scripted daemon.');
    const source = await mixedBundle({
      home: { version: 1, activeTabId: 'alpha', tabs: [chatTab('alpha')] },
      alpha: {
        version: 1,
        activeTabId: 'alpha',
        tabs: [chatTab('alpha', 'file'), chatTab('beta')],
      },
    });
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await scripted.instruction('core.chat.bundle.prepare', {
        sourcePath: source,
        layout: 'bundle',
        storageClosure: false,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Collision', T0);
    const imports = jest.spyOn(repository, 'importScope');
    await expect(
      scripted.instruction('core.chat.bundle.install', {
        stagingId,
        workspaceId,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.chat.bundle.invalidBundle',
        details: { committedWorkEntryIds: [] },
      },
    });
    expect(imports).not.toHaveBeenCalled();
  });
});

describe('CAN-9912: desktop Work Entry lifecycle routes', () => {
  test.each(['darwin', 'linux', 'win32'] as const)(
    'checks the revision before teardown and sends one commit on %s',
    async (platform) => {
      const ws = workspace('cowork');
      const revisions = new Map<string, number>();
      const instruction = jest.fn(async (operation: string) => {
        if (operation === 'core.workEntry.create') {
          await seed(
            ws,
            bytes([
              {
                id: 'created',
                createdAt: T0,
                title: 'Requested',
                summary: MISSING_SUMMARY,
              },
            ]),
          );
          return {
            entryId: 'created',
            createdAt: T0,
            reusedExistingEmpty: false,
            revision: 'wer1-test',
          };
        }
        await seed(ws, bytes([]));
        if (platform === 'win32') throw new Error('Reply lost after install');
        return { browserCleanupPending: true };
      });
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform,
          session: () =>
            Promise.resolve({
              instruction,
              signal: new AbortController().signal,
              manifest: { has: () => true, schemaRevisions: revisions },
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: daemonUnreachableReason,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          WorkEntryRoute.prepareWorkEntryRemovalOnDaemon(
            ws.id,
            'created',
            true,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        expect(instruction).not.toHaveBeenCalled();
        revisions.set('core.workEntry.create', 2);
        revisions.set('core.workEntry.delete', 2);
        await expect(
          WorkEntryRoute.createWorkEntryOnDaemon(ws.id, {
            projectId: ws.id,
            title: 'Requested',
          }),
        ).resolves.toMatchObject({
          entry: { id: 'created', title: 'Requested' },
          reusedExistingEmpty: false,
        });
        const commit = await WorkEntryRoute.prepareWorkEntryRemovalOnDaemon(
          ws.id,
          'created',
          true,
        );
        expect(instruction).toHaveBeenCalledTimes(1);
        await commit(T0);
        expect(instruction).toHaveBeenLastCalledWith(
          'core.workEntry.delete',
          {
            workspaceId: ws.id,
            entryId: 'created',
            expectedCreatedAt: T0,
            lockAfterArchive: true,
          },
          expect.objectContaining({
            metadata: { idempotencyKey: expect.any(String) as unknown },
          }),
        );
      } finally {
        unregister();
      }
    },
  );
});

describe('CAN-4727: work-entries:delete through the desktop dispatcher', () => {
  describe('the work-entries:delete channel', () => {
    const deletion = { commit: jest.fn(), rollback: jest.fn() };
    const steps: string[] = [];
    let failCleanup: Error | undefined;
    let failRowRemoval: Error | undefined;
    let failCapture: Error | undefined;
    let runtime: ReturnType<typeof createDesktopRuntime> | undefined;

    function deleteHandler(): (event: unknown, request: unknown) => unknown {
      const calls = jest.mocked(registerIpcHandler).mock.calls;
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const [channel, handler] = calls[index];
        if (channel === IPC_CHANNELS.workEntriesDelete)
          return (event, request): unknown => {
            const result: unknown = Reflect.apply(handler, undefined, [
              event,
              request,
            ]);
            return result;
          };
      }
      throw new Error('No work-entries:delete handler');
    }
    function remove(request: CoworkWorkEntryDeleteRequest): Promise<unknown> {
      return Promise.resolve(deleteHandler()({ sender: { id: 1 } }, request));
    }

    const rows = ['a', 'b'].map((id) => ({
      id,
      title: id,
      createdAt: T0,
      summary: MISSING_SUMMARY,
    }));

    silenceDaemon();
    beforeEach(() => {
      legacyW5StorageControls().setAgentHostInProcessForTest(true);
      installFixtureRemoval();
      deletion.commit.mockClear();
      deletion.rollback.mockClear();
      steps.length = 0;
      failCleanup = undefined;
      failRowRemoval = undefined;
      failCapture = undefined;
      jest
        .spyOn(SessionManager, 'destroyWorktreeSessions')
        .mockImplementation(() => {
          steps.push('sessions');
          return Promise.resolve();
        });
      jest
        .spyOn(BackgroundWork, 'assertWorktreeCanBeRemoved')
        .mockImplementation(() => undefined);
      jest.spyOn(TelemetrySync, 'getTelemetrySyncService').mockReturnValue({
        drainWorktreeForDeletion: () => Promise.resolve(),
      } as unknown as ReturnType<typeof TelemetrySync.getTelemetrySyncService>);
      jest
        .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
        .mockImplementation(() => {
          steps.push('cleanup');
          return failCleanup
            ? Promise.reject(failCleanup)
            : Promise.resolve([]);
        });
      jest
        .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
        .mockImplementation((options) => {
          steps.push(
            `capture:${options.entryId}${options.lockAfterArchive === true ? ':locked' : ''}`,
          );
          return failCapture ? Promise.reject(failCapture) : Promise.resolve();
        });
      jest
        .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
        .mockResolvedValue(7);
      jest.spyOn(ChatQueue, 'getChatQueueService').mockReturnValue({
        beginWorktreeDeletion: () => deletion,
      } as unknown as ReturnType<typeof ChatQueue.getChatQueueService>);
      jest.spyOn(ChatState, 'getChatStateService').mockReturnValue({
        runWithScopeDeletionLifecycle: (
          _scope: unknown,
          operation: () => Promise<unknown>,
        ) => operation(),
        runWithScopeDeletion: (
          _scope: unknown,
          operation: () => Promise<unknown>,
        ) => operation(),
        ingestProviderEvent: () => undefined,
      } as unknown as ReturnType<typeof ChatState.getChatStateService>);
      jest
        .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
        .mockResolvedValue('retirement-a');
      jest
        .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
        .mockResolvedValue(false);
      jest
        .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
        .mockResolvedValue(undefined);
      jest.spyOn(Watchers, 'getAppAdvisorWatcherService').mockReturnValue({
        cancelLocalScope: () => Promise.resolve(),
        commitLocalScopeCancellation: () => Promise.resolve(),
        releaseLocalScopeFence: () => Promise.resolve(),
      } as unknown as ReturnType<typeof Watchers.getAppAdvisorWatcherService>);
      jest
        .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
        .mockImplementation(() => undefined);
      jest
        .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
        .mockImplementation(() => undefined);
      const removeRow = CoworkWorkEntries.removeWorkEntryRow;
      jest
        .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
        .mockImplementation((workspaceId, entryId) => {
          steps.push('remove');
          return failRowRemoval
            ? Promise.reject(failRowRemoval)
            : removeRow(workspaceId, entryId);
        });
      runtime = createDesktopRuntime();
      registerWorkEntryHandlers();
    });
    afterEach(async () => {
      await runtime?.shutdown();
      runtime = undefined;
    });

    test.each(['cowork', 'app-advisor', 'bot'] as const)(
      'deletes a %s entry, archives it and removes its row',
      async (kind) => {
        const ws = workspace(kind);
        await seed(ws, `${bytes(rows)}\n`);
        await expect(
          remove({ projectId: ws.id, entryId: 'a' }),
        ).resolves.toEqual({ browserCleanupPending: false });
        expect(await raw(ws)).toBe(bytes([rows[1]]));
        expect(steps).toEqual(['sessions', 'capture:a', 'cleanup', 'remove']);
        expect(deletion.commit).toHaveBeenCalledTimes(1);
        expect(deletion.rollback).not.toHaveBeenCalled();
      },
    );

    async function removeInRuntime(workspaceId: string): Promise<unknown> {
      const answer: unknown = await runtime?.instruction(
        'core.workEntry.delete',
        { workspaceId, entryId: 'a' },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'agent-action:tasks',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.workEntry.write'],
          },
          metadata: { idempotencyKey: `remove-a-${workspaceId}` },
        },
      );
      return answer;
    }

    test('keeps every Task of another project when the ID of this project is also the older ID of that one', async () => {
      const ofProject = (id: string): Workspace => ({
        id,
        root: join(dataRoot, 'workspaces', id),
      });
      const chosen = ofProject('default');
      const other = ofProject('cowork-default');
      registerWorkspaceTypes(
        new Map([
          [chosen.id, 'cowork'],
          [other.id, 'cowork'],
        ]),
      );
      await seed(other, `${bytes(rows)}\n`);
      await writeCoworkMigrationMap({ [chosen.id]: other.id });
      try {
        await Promise.allSettled([
          remove({ projectId: chosen.id, entryId: 'a' }),
        ]);
        expect(await raw(other)).toBe(`${bytes(rows)}\n`);
        expect(steps).toEqual([]);
      } finally {
        await writeCoworkMigrationMap({});
        coworkMigrationMapTestExports.resetCache();
        await rm(other.root, { recursive: true, force: true });
      }
    });

    test('says that a Task belongs to another project, and deletes the Task there', async () => {
      const chosen = workspace('cowork');
      const other = workspace('cowork');
      registerWorkspaceTypes(
        new Map([
          [chosen.id, 'cowork'],
          [other.id, 'cowork'],
        ]),
      );
      await seed(other, `${bytes(rows)}\n`);
      await writeCoworkMigrationMap({ [chosen.id]: other.id });
      const belongs =
        "Couldn't change this because it belongs to another project. Change it there.";
      try {
        expect(
          await rejection(remove({ projectId: chosen.id, entryId: 'a' })),
        ).toBe(belongs);
        expect(await rejection(removeInRuntime(chosen.id))).toBe(belongs);
        await expect(
          remove({ projectId: other.id, entryId: 'a' }),
        ).resolves.toEqual({ browserCleanupPending: false });
        expect(await raw(other)).toBe(bytes([rows[1]]));
      } finally {
        await writeCoworkMigrationMap({});
        coworkMigrationMapTestExports.resetCache();
      }
    });

    test('keeps every Task of “Chats” when a window still shows a deleted project with its older ID', async () => {
      const other = {
        id: 'cowork-default',
        root: join(dataRoot, 'workspaces', 'cowork-default'),
      };
      registerWorkspaceTypes(new Map([[other.id, 'cowork']]));
      await seed(other, `${bytes(rows)}\n`);
      await writeCoworkMigrationMap({ default: other.id });
      const belongs =
        "Couldn't change this because it belongs to “Chats”. Change it there.";
      try {
        const [answer] = await Promise.allSettled([
          remove({ projectId: 'default', entryId: 'a' }),
        ]);
        expect(await raw(other)).toBe(`${bytes(rows)}\n`);
        expect(steps).toEqual([]);
        expect(answer).toMatchObject({ reason: { message: belongs } });
        expect(await rejection(removeInRuntime('default'))).toBe(belongs);
        expect(await raw(other)).toBe(`${bytes(rows)}\n`);
      } finally {
        await writeCoworkMigrationMap({});
        coworkMigrationMapTestExports.resetCache();
        await rm(other.root, { recursive: true, force: true });
      }
    });

    test.each([
      [true, 'capture:a:locked'],
      [false, 'capture:a'],
    ])(
      'passes lockAfterArchive %s through to the archive capture',
      async (lockAfterArchive, capture) => {
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        await expect(
          remove({ projectId: ws.id, entryId: 'a', lockAfterArchive }),
        ).resolves.toEqual({ browserCleanupPending: false });
        expect(steps).toEqual(['sessions', capture, 'cleanup', 'remove']);
        expect(await raw(ws)).toBe(bytes([rows[1]]));
      },
    );

    test('refuses everything the direct path refuses, writing nothing', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      expect(
        await rejection(
          remove({
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            entryId: 'a',
          }),
        ),
      ).toBe(READ_ONLY_SCOPE_ERROR);
      expect(
        await rejection(remove({ projectId: 'Bad Id', entryId: 'a' })),
      ).toBe('Invalid projectId: must be lowercase alphanumeric with hyphens');
      expect(
        await rejection(remove({ projectId: ws.id, entryId: 'Bad Id' })),
      ).toBe('Invalid entryId: must be lowercase alphanumeric with hyphens');
      const unregistered = `cowork-unregistered-${String(serial)}`;
      expect(
        await rejection(remove({ projectId: unregistered, entryId: 'a' })),
      ).toBe(`Project ${unregistered} is not a cowork project`);
      expect(
        await rejection(remove({ projectId: ws.id, entryId: 'missing' })),
      ).toBe('Unknown work entry missing');
      jest
        .spyOn(BackgroundWork, 'assertWorktreeCanBeRemoved')
        .mockImplementation(() => {
          throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
        });
      expect(await rejection(remove({ projectId: ws.id, entryId: 'a' }))).toBe(
        BACKGROUND_WORK_REMOVAL_REFUSAL,
      );
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(steps).toEqual([]);
      expect(deletion.commit).not.toHaveBeenCalled();
      const code = `code-${String(serial)}`;
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map([[code, 'single-repo']]),
        new Map([[code, null]]),
        { completeIndex: true },
      );
      expect(await rejection(remove({ projectId: code, entryId: 'a' }))).toBe(
        `Project ${code} is not a cowork project`,
      );
    });

    test('refuses the protected Bot and App Advisor scopes', async () => {
      const bot = workspace('bot');
      const primary = { id: BOT_PRIMARY_SCOPE_ID, createdAt: T0 };
      await seed(bot, `${bytes([primary])}\n`);
      const refused = await rejection(
        remove({ projectId: bot.id, entryId: BOT_PRIMARY_SCOPE_ID }),
      );
      expect(refused).toBe(new PrimaryChatProtectedError('delete').message);
      const advisor = workspace('app-advisor');
      const slot = { id: APP_ADVISOR_WORKTREE_ID, createdAt: T0 };
      await seed(advisor, `${bytes([slot])}\n`);
      expect(
        await rejection(
          remove({
            projectId: APP_ADVISOR_PROJECT_ID,
            entryId: APP_ADVISOR_WORKTREE_ID,
          }),
        ),
      ).toBe('The legacy App Advisor global slot cannot be deleted');
      expect(await raw(bot)).toBe(`${bytes([primary])}\n`);
      expect(await raw(advisor)).toBe(`${bytes([slot])}\n`);
      expect(steps).toEqual([]);
    });

    test('a paired device unpaired before its archive runs is refused and nothing is removed', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest.spyOn(BridgeWindow, 'listGoneRemoteBridgeIds').mockReturnValue([1]);
      const dispatched = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete');

      expect(
        await rejection(
          remove({ projectId: ws.id, entryId: 'a', lockAfterArchive: true }),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      expect(dispatched).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    });

    test('a paired device unpaired before the teardown is refused and nothing is removed', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      let paired = true;
      jest
        .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(() => paired);
      jest
        .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
        .mockImplementation(() => {
          paired = false;
          return Promise.resolve(7);
        });

      expect(
        await rejection(
          remove({ projectId: ws.id, entryId: 'a', lockAfterArchive: true }),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      expect(steps).toEqual([]);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(deletion.commit).not.toHaveBeenCalled();
    });

    test('a paired device unpaired before the first write is refused and nothing is removed', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest
        .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(() => !steps.includes('sessions'));

      expect(
        await rejection(
          remove({ projectId: ws.id, entryId: 'a', lockAfterArchive: true }),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      expect(steps).toEqual(['sessions']);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(deletion.rollback).toHaveBeenCalledTimes(1);
      expect(deletion.commit).not.toHaveBeenCalled();
    });

    test.each([
      ['stays paired', (): boolean => true],
      [
        'is unpaired after the first write',
        (): boolean => !steps.includes('capture:a:locked'),
      ],
    ])(
      'an archive finishes when the paired device %s',
      async (_name, isPaired) => {
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        jest
          .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
          .mockReturnValue(isPaired);

        await expect(
          remove({ projectId: ws.id, entryId: 'a', lockAfterArchive: true }),
        ).resolves.toEqual({ browserCleanupPending: false });
        expect(steps).toEqual([
          'sessions',
          'capture:a:locked',
          'cleanup',
          'remove',
        ]);
        expect(await raw(ws)).toBe(bytes([rows[1]]));
      },
    );

    test('a row-removal failure keeps the archive and rolls the queue back', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      failRowRemoval = new Error('registry write failed');
      expect(await rejection(remove({ projectId: ws.id, entryId: 'a' }))).toBe(
        'registry write failed',
      );
      expect(steps).toEqual(['sessions', 'capture:a', 'cleanup', 'remove']);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(deletion.rollback).toHaveBeenCalledTimes(1);
      expect(deletion.commit).not.toHaveBeenCalled();
    });

    test('after a failure past the archive capture, a second delete captures again and removes the row', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest
        .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
        .mockImplementation(async (options) => {
          steps.push(`capture:${options.entryId}`);
          await commitArchivedContainer({
            version: 1,
            id: options.entryId,
            kind: 'work-entry',
            projectId: options.workspaceId,
            name: options.entryTitle,
            createdAt: options.entryCreatedAt,
            ...createArchivedContainerTiming(options.retentionDays),
            retentionDays: options.retentionDays,
            chatCount: 0,
            archivedChatCount: 0,
            executionCount: 0,
            originalEntry: {
              id: options.entryId,
              title: options.entryTitle,
              createdAt: options.entryCreatedAt,
            },
          });
        });
      failCleanup = new Error('live-data cleanup failed');
      expect(await rejection(remove({ projectId: ws.id, entryId: 'a' }))).toBe(
        'live-data cleanup failed',
      );
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      const kept = await listArchivedContainerManifests(ws.id);
      expect(kept.map((manifest) => manifest.id)).toEqual(['a']);
      failCleanup = undefined;
      await expect(remove({ projectId: ws.id, entryId: 'a' })).resolves.toEqual(
        { browserCleanupPending: false },
      );
      expect(steps).toEqual([
        'sessions',
        'capture:a',
        'cleanup',
        'sessions',
        'capture:a',
        'cleanup',
        'remove',
      ]);
      expect(await raw(ws)).toBe(bytes([rows[1]]));
      const manifests = await listArchivedContainerManifests(ws.id);
      expect(manifests.map((manifest) => manifest.id)).toEqual(['a']);
    });

    const DESKTOP_CALLER: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'work-entry-delete-test',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.workEntry.write'],
    };
    function dispatch(
      params: { workspaceId: string; entryId: string },
      options: { caller?: CanopyCallerDescriptor; key?: string } = {},
    ): Promise<unknown> {
      return getActiveDesktopRuntime().instruction(
        'core.workEntry.delete',
        params,
        {
          caller: options.caller ?? DESKTOP_CALLER,
          metadata: { idempotencyKey: options.key ?? randomUUID() },
        },
      );
    }
    async function typed(
      promise: Promise<unknown>,
    ): Promise<{ kind: string; code: string | undefined; retry: unknown }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { kind, code, retry } = error.payload;
        return { kind, code, retry };
      }
      throw new Error('Expected a typed refusal');
    }
    function wrapArchiveCommitted(wrap: (committed: () => void) => void): void {
      const served = DESKTOP_WORK_ENTRY_HOST.delete.bind(
        DESKTOP_WORK_ENTRY_HOST,
      );
      jest
        .spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete')
        .mockImplementation((workspaceId, entryId, options) =>
          served(workspaceId, entryId, {
            ...options,
            onArchiveCommitted: () => {
              wrap(options.onArchiveCommitted);
            },
          }),
        );
    }

    test('serves the channel through core.workEntry.delete', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete');
      await expect(
        remove({ projectId: ws.id, entryId: 'a', lockAfterArchive: true }),
      ).resolves.toEqual({ browserCleanupPending: false });
      expect(served).toHaveBeenCalledTimes(1);
      const hook: unknown = expect.any(Function);
      expect(served).toHaveBeenCalledWith(ws.id, 'a', {
        lockAfterArchive: true,
        onArchiveCommitted: hook,
      });
      expect(steps).toEqual([
        'sessions',
        'capture:a:locked',
        'cleanup',
        'remove',
      ]);
      expect(mockDaemonConnect).not.toHaveBeenCalled();
    });

    test('fires the archive hook after the capture and before cleanup', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      wrapArchiveCommitted((committed) => {
        steps.push('committed');
        committed();
      });
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'a' }),
      ).resolves.toEqual({ browserCleanupPending: false });
      expect(steps).toEqual([
        'sessions',
        'capture:a',
        'committed',
        'cleanup',
        'remove',
      ]);
    });

    test('refuses a read-only scope with its code before anything else', async () => {
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'resolveWorkspace');
      expect(
        await typed(
          dispatch({
            workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            entryId: 'a',
          }),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.readOnlyScope',
        retry: { kind: 'never' },
      });
      expect(served).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
    });

    test('answers each host refusal with its code, writing nothing', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const never = { kind: 'never' };
      expect(
        await typed(dispatch({ workspaceId: ws.id, entryId: 'missing' })),
      ).toEqual({
        kind: 'not_found',
        code: 'core.workEntry.notFound',
        retry: never,
      });
      const unregistered = `cowork-unregistered-${String(serial)}`;
      expect(
        await typed(dispatch({ workspaceId: unregistered, entryId: 'a' })),
      ).toEqual({
        kind: 'unavailable',
        code: 'core.workEntry.workspaceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      jest
        .spyOn(BackgroundWork, 'assertWorktreeCanBeRemoved')
        .mockImplementationOnce(() => {
          throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
        });
      expect(
        await typed(dispatch({ workspaceId: ws.id, entryId: 'a' })),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.activeWork',
        retry: never,
      });
      const list = CoworkWorkEntries.listWorkEntries;
      jest
        .spyOn(CoworkWorkEntries, 'listWorkEntries')
        .mockImplementationOnce(list)
        .mockImplementationOnce(async (workspaceId, options) =>
          (await list(workspaceId, options)).map((entry) => ({
            ...entry,
            createdAt: T1,
          })),
        );
      expect(
        await typed(dispatch({ workspaceId: ws.id, entryId: 'a' })),
      ).toEqual({
        kind: 'conflict',
        code: 'core.workEntry.incarnationChanged',
        retry: { kind: 'after_refresh', resource: 'core.workEntry' },
      });
      const bot = workspace('bot');
      await seed(
        bot,
        `${bytes([{ id: BOT_PRIMARY_SCOPE_ID, createdAt: T0 }])}\n`,
      );
      expect(
        await typed(
          dispatch({ workspaceId: bot.id, entryId: BOT_PRIMARY_SCOPE_ID }),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.protected',
        retry: never,
      });
      const advisor = workspace('app-advisor');
      await seed(
        advisor,
        `${bytes([{ id: APP_ADVISOR_WORKTREE_ID, createdAt: T0 }])}\n`,
      );
      expect(
        await typed(
          dispatch({
            workspaceId: APP_ADVISOR_PROJECT_ID,
            entryId: APP_ADVISOR_WORKTREE_ID,
          }),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.protected',
        retry: never,
      });
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(steps).toEqual([]);
      const code = `code-${String(serial)}`;
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map([[code, 'single-repo']]),
        new Map([[code, null]]),
        { completeIndex: true },
      );
      expect(
        await typed(dispatch({ workspaceId: code, entryId: 'a' })),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.notWorkEntryWorkspace',
        retry: never,
      });
    });

    test('a failure before the archive capture commits frees the key', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const key = randomUUID();
      failCapture = new Error('archive capture failed');
      expect(
        await rejection(
          preserveRuntimeCauseError(
            dispatch({ workspaceId: ws.id, entryId: 'a' }, { key }),
          ),
        ),
      ).toBe('archive capture failed');
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(deletion.rollback).toHaveBeenCalledTimes(1);
      failCapture = undefined;
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'a' }, { key }),
      ).resolves.toEqual({ browserCleanupPending: false });
      expect(steps).toEqual([
        'sessions',
        'capture:a',
        'sessions',
        'capture:a',
        'cleanup',
        'remove',
      ]);
      expect(await raw(ws)).toBe(bytes([rows[1]]));
    });

    test("from the archive capture on, a failure is the key's outcome", async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const key = randomUUID();
      failCleanup = new Error('live-data cleanup failed');
      const first = dispatch({ workspaceId: ws.id, entryId: 'a' }, { key });
      expect(await rejection(preserveRuntimeCauseError(first))).toBe(
        'live-data cleanup failed',
      );
      failCleanup = undefined;
      expect(
        await rejection(
          preserveRuntimeCauseError(
            dispatch({ workspaceId: ws.id, entryId: 'a' }, { key }),
          ),
        ),
      ).toBe('live-data cleanup failed');
      expect(steps).toEqual(['sessions', 'capture:a', 'cleanup']);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'a' }),
      ).resolves.toEqual({ browserCleanupPending: false });
      expect(await raw(ws)).toBe(bytes([rows[1]]));
    });

    test('a hook throw is another failure after the capture: recorded, archive kept', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest
        .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
        .mockImplementation(async (options) => {
          steps.push(`capture:${options.entryId}`);
          await commitArchivedContainer({
            version: 1,
            id: options.entryId,
            kind: 'work-entry',
            projectId: options.workspaceId,
            name: options.entryTitle,
            createdAt: options.entryCreatedAt,
            ...createArchivedContainerTiming(options.retentionDays),
            retentionDays: options.retentionDays,
            chatCount: 0,
            archivedChatCount: 0,
            executionCount: 0,
            originalEntry: {
              id: options.entryId,
              title: options.entryTitle,
              createdAt: options.entryCreatedAt,
            },
          });
        });
      wrapArchiveCommitted((committed) => {
        committed();
        throw new Error('archive hook failed');
      });
      const key = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await rejection(
            preserveRuntimeCauseError(
              dispatch({ workspaceId: ws.id, entryId: 'a' }, { key }),
            ),
          ),
        ).toBe('archive hook failed');
      expect(steps).toEqual(['sessions', 'capture:a']);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(deletion.rollback).toHaveBeenCalledTimes(1);
      expect(deletion.commit).not.toHaveBeenCalled();
      const kept = await listArchivedContainerManifests(ws.id);
      expect(kept.map((manifest) => manifest.id)).toEqual(['a']);
    });

    test.each<[string, CanopyCallerDescriptor]>([
      [
        'a Remote Control (portal) caller',
        createRemoteControlCaller({ sessionId: 'session-1' }, [
          'core.worktree.read',
        ]),
      ],
      [
        'an agent action (mcp) caller',
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'agent-action:chat-1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'mcp',
          grants: [
            'core.workspace.read',
            'core.worktree.read',
            'core.chat.read',
          ],
        },
      ],
    ])('refuses %s at the dispatcher', async (_name, caller) => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete');
      expect(
        (
          await typed(
            dispatch({ workspaceId: ws.id, entryId: 'a' }, { caller }),
          )
        ).kind,
      ).toBe('permission_denied');
      expect(served).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    });
    describe('main holds no chat queue under the daemon route (CAN-9199 CQ-2c-0)', () => {
      function daemonRoute(): jest.SpyInstance {
        jest.spyOn(ChatQueue, 'isMainChatQueueAdmitted').mockReturnValue(false);
        return jest
          .spyOn(ChatQueue, 'getChatQueueService')
          .mockImplementation(() => {
            throw new StorageWriteRefusedError(
              'chat_storage_v2',
              'electron_main',
              'daemon_owned',
            );
          });
      }
      const UNSERVED_MESSAGE =
        'Removing these chats is not available from the background service yet.';
      const unserved = {
        kind: 'capability_unavailable',
        message: UNSERVED_MESSAGE,
        details: { reason: 'scope_queue_unserved' },
        retry: { kind: 'never' },
      };
      async function typedRejection(
        promise: Promise<unknown>,
      ): Promise<unknown> {
        try {
          await promise;
        } catch (error) {
          return error;
        }
        throw new Error('Expected a rejection');
      }

      test('refuses deleting an entry no daemon queue serves yet, typed, before any teardown', async () => {
        const queue = daemonRoute();
        const ws = workspace('unregistered');
        await seed(ws, `${bytes(rows)}\n`);
        const refused = await typedRejection(
          deleteWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
        );
        expect(refused).toBeInstanceOf(CanopyOperationError);
        expect((refused as CanopyOperationError).payload).toMatchObject(
          unserved,
        );
        expect(queue).not.toHaveBeenCalled();
        expect(
          BrowserLifecycle.prepareTaskBrowserRetirement,
        ).not.toHaveBeenCalled();
        expect(
          BrowserLifecycle.abortTaskBrowserRetirement,
        ).not.toHaveBeenCalled();
        expect(steps).toEqual([]);
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
        expect(deletion.commit).not.toHaveBeenCalled();
      });

      test("keeps a Bot Primary Work Entry's own refusal ahead of the queue refusal", async () => {
        const queue = daemonRoute();
        const refused = await typedRejection(
          deleteWorkEntry({
            workspaceId: projectIdForBotId('bot_01m8s1g2qf0nex3ns0tne8ac24'),
            entryId: BOT_PRIMARY_SCOPE_ID,
          }),
        );
        expect(refused).toBeInstanceOf(PrimaryChatProtectedError);
        expect(queue).not.toHaveBeenCalled();
        expect(
          BrowserLifecycle.prepareTaskBrowserRetirement,
        ).not.toHaveBeenCalled();
        expect(steps).toEqual([]);
      });

      test('refuses archiving an entry no daemon queue serves yet, typed, before any teardown', async () => {
        const queue = daemonRoute();
        const ws = workspace('unregistered');
        await seed(ws, `${bytes(rows)}\n`);
        const refused = await typedRejection(
          archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
        );
        expect(refused).toBeInstanceOf(CanopyOperationError);
        expect((refused as CanopyOperationError).payload).toMatchObject(
          unserved,
        );
        expect(queue).not.toHaveBeenCalled();
        expect(steps).toEqual([]);
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      });

      test("the removal envelope's queue member hands a served scope to the daemon's fence and refuses any other scope, typed, before its work", async () => {
        const queue = daemonRoute();
        jest
          .spyOn(WorkspaceRegistry, 'getWorkspaceType')
          .mockImplementation((projectId) =>
            projectId === 'cq2c0-repo' ? 'single-repo' : null,
          );
        const work = jest.fn(() => Promise.resolve('removed'));
        await expect(
          electronRemovalEnvelopeHost.withQueueDeletion(
            { workspaceId: 'cq2c0-repo', worktreeId: 'wt-1' },
            work as never,
          ),
        ).resolves.toBe('removed');
        expect(work).toHaveBeenCalledTimes(1);
        const refused = await typedRejection(
          electronRemovalEnvelopeHost.withQueueDeletion(
            { workspaceId: 'cq2c0-unregistered', worktreeId: 'wt-1' },
            work as never,
          ),
        );
        expect(refused).toBeInstanceOf(CanopyOperationError);
        expect((refused as CanopyOperationError).payload).toMatchObject(
          unserved,
        );
        expect(work).toHaveBeenCalledTimes(1);
        expect(queue).not.toHaveBeenCalled();
        expect(deletion.commit).not.toHaveBeenCalled();
        expect(deletion.rollback).not.toHaveBeenCalled();
      });

      test('a worktree removal through its real entry runs a served scope inside the daemon fence and settles it, and refuses any other scope typed before any work', async () => {
        const queue = daemonRoute();
        const workspaceType = (projectId: string): 'single-repo' | null =>
          projectId === 'cq2c0-repo' ? 'single-repo' : null;
        jest
          .spyOn(WorkspaceRegistry, 'getWorkspaceType')
          .mockImplementation(workspaceType);
        jest
          .spyOn(ChatState, 'getAdmittedChatStateService')
          .mockReturnValue(null);
        const daemonCalls: string[] = [];
        const daemon = jest.fn(
          (
            operation: string,
            _params: unknown,
            attempt: { markReached(): void; markDispatched(): void },
          ): Promise<unknown> => {
            daemonCalls.push(operation);
            attempt.markReached();
            attempt.markDispatched();
            if (operation === 'core.chat.scope.deletion.begin')
              return Promise.resolve({
                fenceId: 'fence-1',
                expiresAt: '2026-12-18T12:00:00.000Z',
              });
            if (operation === 'core.chat.scope.deletion.complete')
              return Promise.resolve({
                outcome: 'applied',
                removedChatIds: [],
              });
            return Promise.resolve({ released: true });
          },
        );
        const { createChatScopeDeletion, setChatScopeDeletionForTests } =
          await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
        setChatScopeDeletionForTests(
          createChatScopeDeletion({
            route: () =>
              createChatScopeRoute({
                route: () => 'daemon',
                platform: () => 'linux',
                daemon: daemon as never,
                workspaceType,
                registryComplete: () => true,
              }),
            revokeScopeSecrets: () => Promise.resolve(),
          }),
        );
        try {
          const work = jest.fn((): Promise<string> => {
            expect(daemonCalls).toEqual(['core.chat.scope.deletion.begin']);
            return Promise.resolve('removed');
          });
          await expect(
            runWithWorktreeArchiveDeletionLifecycle('cq2c0-repo', 'wt-1', work),
          ).resolves.toBe('removed');
          expect(work).toHaveBeenCalledTimes(1);
          expect(daemonCalls).toEqual([
            'core.chat.scope.deletion.begin',
            'core.chat.scope.deletion.complete',
          ]);

          daemonCalls.length = 0;
          jest
            .mocked(BrowserLifecycle.prepareTaskBrowserRetirement)
            .mockClear();
          const unservedRefusal = await typedRejection(
            runWithWorktreeArchiveDeletionLifecycle(
              'cq2c0-unregistered',
              'wt-1',
              work,
            ),
          );
          expect(unservedRefusal).toBeInstanceOf(CanopyOperationError);
          expect(
            (unservedRefusal as CanopyOperationError).payload,
          ).toMatchObject(unserved);
          expect(daemonCalls).toEqual([]);
          expect(work).toHaveBeenCalledTimes(1);
          expect(queue).not.toHaveBeenCalled();
          expect(
            BrowserLifecycle.prepareTaskBrowserRetirement,
          ).not.toHaveBeenCalled();
          expect(deletion.commit).not.toHaveBeenCalled();
          expect(deletion.rollback).not.toHaveBeenCalled();
        } finally {
          setChatScopeDeletionForTests();
        }
      });

      test("in process, a worktree removal still freezes main's own queue", async () => {
        await expect(
          electronRemovalEnvelopeHost.withQueueDeletion(
            { workspaceId: 'cq2c0-repo', worktreeId: 'wt-1' },
            () => Promise.resolve('removed'),
          ),
        ).resolves.toBe('removed');
        expect(deletion.commit).toHaveBeenCalledTimes(1);
        expect(deletion.rollback).not.toHaveBeenCalled();
      });
    });
  });

  describe('core.workEntry.delete on a dispatcher', () => {
    const WS = 'cowork-1';
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'work-entry-delete-test',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.workEntry.write'],
    };
    const definitions = {
      queries: {},
      instructions: {
        'core.workEntry.delete':
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
      },
      streams: {},
    };
    let retired: boolean;
    let deletes: number;
    let gate: Promise<void> | undefined;
    let removal: (onArchiveCommitted: () => void) => Promise<void>;

    function dispatcher(): ReturnType<
      typeof createCanopyDispatcher<
        Record<never, never>,
        (typeof definitions)['instructions'],
        Record<never, never>
      >
    > {
      const host: WorkEntryLifecycleHost = {
        assertWritableScope: (): Promise<void> => Promise.resolve(),
        resolveWorkspace: (workspaceId): Promise<string> =>
          Promise.resolve(workspaceId),
        reorder: (): Promise<never> =>
          Promise.reject(new Error('Not served in the delete cases')),
        async delete(_workspaceId, _entryId, options) {
          deletes += 1;
          await gate;
          await removal(options.onArchiveCommitted);
          return { browserCleanupPending: false };
        },
        update: (): Promise<never> =>
          Promise.reject(new Error('Not served in the delete cases')),
        isRetired: (): Promise<boolean> => Promise.resolve(retired),
        onListChanged: (): void => undefined,
      };
      return createCanopyDispatcher({
        profile: 'core',
        definitions,
        handlers: {
          queries: {},
          instructions: {
            'core.workEntry.delete':
              createWorkEntryLifecycleHandlers(host)['core.workEntry.delete'],
          },
          streams: {},
        },
      });
    }
    function remove(
      runtime: ReturnType<typeof dispatcher>,
      entryId: string,
      key: string,
    ): Promise<unknown> {
      return runtime.instruction(
        'core.workEntry.delete',
        { workspaceId: WS, entryId },
        { caller, metadata: { idempotencyKey: key } },
      );
    }
    async function failure(
      promise: Promise<unknown>,
    ): Promise<{ kind: string; code: string | undefined; retry: unknown }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { kind, code, retry } = error.payload;
        return { kind, code, retry };
      }
      throw new Error('Expected a failure');
    }

    beforeEach(() => {
      retired = false;
      deletes = 0;
      gate = undefined;
      removal = (): Promise<void> => Promise.resolve();
    });

    test('replays the outcome for its key and refuses the key with other params', async () => {
      const runtime = dispatcher();
      const key = randomUUID();
      await expect(remove(runtime, 'a', key)).resolves.toEqual({
        browserCleanupPending: false,
      });
      await expect(remove(runtime, 'a', key)).resolves.toEqual({
        browserCleanupPending: false,
      });
      expect(deletes).toBe(1);
      expect(await failure(remove(runtime, 'b', key))).toEqual({
        kind: 'conflict',
        code: 'core.workEntry.idempotencyKeyReused',
        retry: { kind: 'never' },
      });
      expect(deletes).toBe(1);
    });

    test('refuses a repeat while the first attempt runs', async () => {
      let open = (): void => undefined;
      gate = new Promise((resolve) => {
        open = resolve;
      });
      const runtime = dispatcher();
      const key = randomUUID();
      const first = remove(runtime, 'a', key);
      expect(await failure(remove(runtime, 'a', key))).toEqual({
        kind: 'unavailable',
        code: 'core.workEntry.requestInProgress',
        retry: { kind: 'same_idempotency_key' },
      });
      open();
      await expect(first).resolves.toEqual({ browserCleanupPending: false });
      expect(deletes).toBe(1);
    });

    test('a workspace deleted while the call waited wins over its refusal', async () => {
      removal = (): Promise<void> => {
        retired = true;
        return Promise.reject(
          new WorkEntryRemovalRefusedError(
            'notFound',
            new Error('Unknown work entry a'),
          ),
        );
      };
      expect(await failure(remove(dispatcher(), 'a', randomUUID()))).toEqual({
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
        retry: { kind: 'never' },
      });
    });
  });
});

describe('CAN-9998: the automatic Work Entry archive, traced before it moves into core', () => {
  interface Row {
    readonly name: string;
    readonly route: RemovalRoute;
    readonly kind: Kind;
    readonly entryId?: string;
    readonly lastTouchedAt?: string;
    readonly faults?: RemovalFaults;
    readonly mainQueue?: boolean;
    readonly sessions?: readonly string[];
    readonly chats?: false;
    readonly setup?: () => void;
    readonly run: (
      ws: Workspace,
      entryId: string,
      record: (effect: string) => void,
    ) => Promise<unknown>;
    readonly expected: readonly Trace[];
  }
  interface Trace {
    effects: readonly string[];
    outcome: RemovalOutcome;
    disk: RemovalDisk;
  }

  const LEGACY_BOT = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
  const CAUSE = 'cause(<ws>/a/chat-1,archive)';
  const STRUCTURE = 'structure(structural.work-entry-archive)';
  const CLEANUP_WARNING = 'Failed to remove attachments for this worktree';
  const capture = (lock: boolean, routed: boolean): string =>
    `capture(retention=7,lock=${String(lock)},routed=${String(routed)})`;
  const PREFLIGHT = ['activeWork.check', 'retention.read'];
  const LOCAL_TEARDOWN = [
    'local.lifecycle{',
    'queue.begin',
    CAUSE,
    'sessions.destroy',
    'local.scopeDeletion{',
    'local.lifecycle{',
    'mode.suspend',
  ];
  const LOCAL_SCOPE_END = ['local.lifecycle}', 'local.scopeDeletion}'];
  const DAEMON_TEARDOWN = [
    'daemon.begin(service)',
    'queue.begin',
    CAUSE,
    'sessions.destroy',
    'mode.suspend',
  ];
  const daemonPublish = (lock: boolean): string[] => [
    'daemon.begin(storage)',
    capture(lock, true),
    'watcher.cancel',
    'daemon.capture',
    'capture.committed',
    'daemon.complete(wipe=true)',
  ];
  const cleanup = (wiped: boolean): string[] => [
    'mode.discard',
    'telemetry.drain',
    'data.hold',
    `cleanup(archivedChatsWiped=${String(wiped)},chatSearchDisposition=container-archived,deferLocalWatcherCancellationCommit=true,modeWriteHoldHeld=true,worktreeDataHoldHeld=true)`,
  ];
  const COMMITTED = [
    'row.remove',
    'data.release',
    'mode.release',
    'ledger(retained=true)',
    'liveShare.end',
    'watcher.commit',
  ];
  const localSuccess = (options: {
    preflight: readonly string[];
    lock: boolean;
    standalone: boolean;
  }): string[] => [
    'local.lifecycle{',
    ...options.preflight,
    ...LOCAL_TEARDOWN,
    capture(options.lock, false),
    'watcher.cancel',
    'capture.committed',
    ...cleanup(false),
    ...COMMITTED,
    STRUCTURE,
    ...LOCAL_SCOPE_END,
    'queue.commit',
    'local.lifecycle}',
    ...(options.standalone ? ['standalone.emit'] : []),
    'archived.broadcast',
    'local.lifecycle}',
  ];
  const untouched = (entryId = 'a', liveChats = true): RemovalDisk => ({
    rows: [entryId, 'b'],
    archive: 'none',
    entryData: true,
    liveChats,
  });
  const archive = (
    locked: boolean,
  ): { locked: boolean; chatCount: number; archivedChatCount: number } => ({
    locked,
    chatCount: 1,
    archivedChatCount: 0,
  });
  const removed = (locked: boolean): RemovalDisk => ({
    rows: ['b'],
    archive: archive(locked),
    entryData: false,
    liveChats: false,
  });
  const refused = (
    effects: readonly string[],
    error: { class: string; message: string },
    disk: RemovalDisk = untouched(),
  ): Trace[] => [{ effects, outcome: { error }, disk }];
  const early = (
    effects: readonly string[],
    error: { class: string; message: string },
    entryId = 'a',
  ): Trace[] => refused(effects, error, untouched(entryId, false));
  const retained = { result: { retained: true, warnings: [] } };

  const autoDelete =
    (mode: 'delete' | 'archive', trigger: 'auto-delete' | 'agent') =>
    (
      ws: Workspace,
      entryId: string,
      record: (effect: string) => void,
    ): Promise<unknown> =>
      removeWorkspaceTarget(
        {
          surface: 'cowork',
          workspaceId: ws.id,
          workspaceName: ws.id,
          targetId: entryId,
          targetName: entryId,
          createdAt: T0,
          lastTouchedAt: T0,
          inactivityDays: 7,
        },
        { mode, teardown: 'error', branch: { kind: 'preference' } },
        trigger,
        trigger === 'auto-delete'
          ? (): Promise<object> => {
              record('revalidate');
              return Promise.resolve({});
            }
          : undefined,
      );
  const direct =
    (options: Partial<Parameters<typeof archiveWorkEntry>[0]> = {}) =>
    (ws: Workspace, entryId: string): Promise<unknown> =>
      archiveWorkEntry({ workspaceId: ws.id, entryId, ...options });

  type OwnerHandler = NonNullable<
    Parameters<typeof PipelineOwner.setDaemonPipelineOwnerScopeHandler>[1]
  >;
  let ownerHandler: OwnerHandler | undefined;
  beforeAll(() => {
    const spy = jest
      .spyOn(PipelineOwner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation((_scope, handler) => {
        if (handler) ownerHandler = handler;
      });
    registerDaemonBotOwnerHandler();
    spy.mockRestore();
  });
  afterAll(() => {
    resetDaemonBotsRouteForTesting();
  });
  const legacyMigration = (
    _ws: Workspace,
    taskId: string,
  ): Promise<unknown> => {
    if (!ownerHandler) throw new Error('No Bot owner handler');
    return ownerHandler(
      {
        requestId: 'request-1',
        executionId: 'execution-1',
        jobId: 'job-1',
        stepId: 'step-1',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: T1,
        request: {
          action: 'owner.bots.legacyMigration.archiveWorkEntry',
          botId: LEGACY_BOT,
          taskId,
        },
      },
      new AbortController().signal,
    );
  };
  const legacyRefusal = (refusal: string): RemovalOutcome => ({
    result: {
      result: {
        status: 'owner',
        value: {
          kind: 'bots.legacyMigration.archiveWorkEntry',
          outcome: { kind: 'failed', refusal },
        },
      },
    },
  });
  const botRegistryMock = (): typeof BotRegistryStore =>
    jest.requireMock<typeof BotRegistryStore>('../../bots/store-runtime');
  const activeLegacyBot = (): void => {
    jest
      .spyOn(botRegistryMock(), 'readBotRegistryLoadState')
      .mockResolvedValue({
        status: 'ready',
        record: { botId: LEGACY_BOT, deletedAt: null },
      } as never);
  };

  const rows: Row[] = [
    {
      name: 'Auto Delete in delete mode',
      route: 'in_process',
      kind: 'cowork',
      lastTouchedAt: T0,
      faults: { cleanupWarnings: [CLEANUP_WARNING] },
      run: autoDelete('delete', 'auto-delete'),
      expected: [
        {
          effects: localSuccess({
            preflight: ['activeWork.check', 'revalidate', 'retention.read'],
            lock: false,
            standalone: true,
          }),
          outcome: {
            result: { status: 'success', warnings: [CLEANUP_WARNING] },
          },
          disk: removed(false),
        },
      ],
    },
    {
      name: 'Auto Delete in archive mode',
      route: 'in_process',
      kind: 'cowork',
      lastTouchedAt: T0,
      run: autoDelete('archive', 'auto-delete'),
      expected: [
        {
          effects: localSuccess({
            preflight: ['activeWork.check', 'revalidate', 'retention.read'],
            lock: true,
            standalone: true,
          }),
          outcome: { result: { status: 'success', warnings: [] } },
          disk: removed(true),
        },
      ],
    },
    {
      name: 'agent-armed removal, with no watermark',
      route: 'in_process',
      kind: 'cowork',
      lastTouchedAt: T1,
      run: autoDelete('delete', 'agent'),
      expected: [
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: false,
            standalone: true,
          }),
          outcome: { result: { status: 'success', warnings: [] } },
          disk: removed(false),
        },
      ],
    },
    {
      name: 'Bot deletion (a Bot project: no standalone emit)',
      route: 'in_process',
      kind: 'bot',
      run: (ws, entryId) => MAIN_BOT_DELETION_HOST.archiveTask(ws.id, entryId),
      expected: [
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: false,
            standalone: false,
          }),
          outcome: { result: undefined },
          disk: removed(false),
        },
      ],
    },
    {
      name: 'legacy migration refused at the first admission',
      route: 'in_process',
      chats: false,
      kind: 'app-advisor',
      faults: { activeWorkOnCall: 2 },
      run: legacyMigration,
      expected: [
        {
          effects: [
            'local.lifecycle{',
            ...PREFLIGHT,
            'activeWork.check',
            'local.lifecycle}',
          ],
          outcome: legacyRefusal('task_busy'),
          disk: untouched('a', false),
        },
      ],
    },
    {
      name: 'legacy migration refused at the second admission',
      route: 'in_process',
      kind: 'app-advisor',
      faults: { activeWorkOnCall: 3 },
      setup: activeLegacyBot,
      run: legacyMigration,
      expected: [
        {
          effects: [
            'local.lifecycle{',
            ...PREFLIGHT,
            'activeWork.check',
            ...LOCAL_TEARDOWN,
            'activeWork.check',
            'mode.release',
            ...LOCAL_SCOPE_END,
            'watcher.release',
            'queue.rollback(sessionsDestroyed=true)',
            'local.lifecycle}',
            'local.lifecycle}',
          ],
          outcome: legacyRefusal('task_busy'),
          disk: untouched(),
        },
      ],
    },
    {
      name: 'the protected Bot Primary',
      route: 'in_process',
      chats: false,
      kind: 'bot',
      entryId: BOT_PRIMARY_SCOPE_ID,
      run: direct(),
      expected: early(
        [],
        {
          class: 'PrimaryChatProtectedError',
          message: new PrimaryChatProtectedError('archive').message,
        },
        BOT_PRIMARY_SCOPE_ID,
      ),
    },
    {
      name: 'the legacy App Advisor slot',
      route: 'in_process',
      chats: false,
      kind: 'app-advisor',
      entryId: APP_ADVISOR_WORKTREE_ID,
      run: direct(),
      expected: early(
        ['local.lifecycle{', 'local.lifecycle}'],
        {
          class: 'Error',
          message: 'The legacy App Advisor global slot cannot be deleted',
        },
        APP_ADVISOR_WORKTREE_ID,
      ),
    },
    {
      name: 'an unknown entry',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      run: (ws) => archiveWorkEntry({ workspaceId: ws.id, entryId: 'missing' }),
      expected: early(['local.lifecycle{', 'local.lifecycle}'], {
        class: 'Error',
        message: 'Unknown work entry missing',
      }),
    },
    {
      name: 'a changed expectedCreatedAt',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      run: direct({ expectedCreatedAt: T1 }),
      expected: early(['local.lifecycle{', 'local.lifecycle}'], {
        class: 'WorkspaceTargetAutoArchiveExcludedError',
        message: 'The work entry identity changed before deletion',
      }),
    },
    {
      name: 'active work',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      faults: { activeWorkOnCall: 1 },
      run: direct(),
      expected: early(
        ['local.lifecycle{', 'activeWork.check', 'local.lifecycle}'],
        {
          class: 'LiveDelegationsError',
          message: BACKGROUND_WORK_REMOVAL_REFUSAL,
        },
      ),
    },
    {
      name: 'a changed watermark',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      lastTouchedAt: T0,
      run: direct({ expectedLastTouchedAt: T1 }),
      expected: early(
        ['local.lifecycle{', 'activeWork.check', 'local.lifecycle}'],
        {
          class: 'WorkspaceTargetAutoArchiveExcludedError',
          message: 'Auto Delete eligibility changed before deletion',
        },
      ),
    },
    {
      name: 'a revalidator with a touched entry and no watermark',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      lastTouchedAt: T0,
      run: (ws, entryId, record) =>
        archiveWorkEntry({
          workspaceId: ws.id,
          entryId,
          revalidateAutoArchivePolicy: () => {
            record('revalidate');
            return Promise.resolve({});
          },
        }),
      expected: early(
        ['local.lifecycle{', 'activeWork.check', 'local.lifecycle}'],
        {
          class: 'WorkspaceTargetAutoArchiveExcludedError',
          message: 'Auto Delete eligibility changed before deletion',
        },
      ),
    },
    {
      name: 'a policy revalidation that throws',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      lastTouchedAt: T0,
      run: (ws, entryId, record) =>
        archiveWorkEntry({
          workspaceId: ws.id,
          entryId,
          expectedLastTouchedAt: T0,
          revalidateAutoArchivePolicy: () => {
            record('revalidate');
            return Promise.reject(new Error('Auto Delete is off'));
          },
        }),
      expected: early(
        [
          'local.lifecycle{',
          'activeWork.check',
          'revalidate',
          'local.lifecycle}',
        ],
        { class: 'Error', message: 'Auto Delete is off' },
      ),
    },
    {
      name: 'a retention read that throws',
      route: 'in_process',
      chats: false,
      kind: 'cowork',
      faults: { retention: new Error('Retention unreadable') },
      run: direct(),
      expected: early(['local.lifecycle{', ...PREFLIGHT, 'local.lifecycle}'], {
        class: 'Error',
        message: 'Retention unreadable',
      }),
    },
    {
      name: 'an admission refused at the first call, then at the second',
      route: 'in_process',
      kind: 'cowork',
      run: async (ws, entryId, record) => {
        let calls = 0;
        const admit = (refuseOn: number) => (): void => {
          calls += 1;
          record(`admit#${String(calls)}`);
          if (calls === refuseOn)
            throw new Error(`Refused at ${String(calls)}`);
        };
        await archiveWorkEntry({
          workspaceId: ws.id,
          entryId,
          admit: admit(1),
        }).catch(() => undefined);
        calls = 0;
        return archiveWorkEntry({
          workspaceId: ws.id,
          entryId,
          admit: admit(2),
        });
      },
      expected: refused(
        [
          'local.lifecycle{',
          ...PREFLIGHT,
          'admit#1',
          'local.lifecycle}',
          'local.lifecycle{',
          ...PREFLIGHT,
          'admit#1',
          ...LOCAL_TEARDOWN,
          'admit#2',
          'mode.release',
          ...LOCAL_SCOPE_END,
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'local.lifecycle}',
          'local.lifecycle}',
        ],
        { class: 'Error', message: 'Refused at 2' },
      ),
    },
    {
      name: 'cause marks that throw, for two sessions',
      route: 'in_process',
      kind: 'cowork',
      sessions: ['chat-1', 'chat-2'],
      faults: { causeMark: new Error('Cause mark failed') },
      run: direct(),
      expected: [
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: false,
            standalone: true,
          }).flatMap((effect) =>
            effect === CAUSE
              ? [CAUSE, 'cause(<ws>/a/chat-2,archive)']
              : [effect],
          ),
          outcome: retained,
          disk: removed(false),
        },
      ],
    },
    {
      name: 'a session list that throws',
      route: 'in_process',
      kind: 'cowork',
      faults: { sessionList: new Error('Sessions unreadable') },
      run: direct(),
      expected: [
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: false,
            standalone: true,
          }).filter((effect) => effect !== CAUSE),
          outcome: retained,
          disk: removed(false),
        },
      ],
    },
    {
      name: 'a session teardown that fails',
      route: 'in_process',
      kind: 'cowork',
      faults: { sessionDestroy: new Error('Session teardown failed') },
      run: direct(),
      expected: refused(
        [
          'local.lifecycle{',
          ...PREFLIGHT,
          'local.lifecycle{',
          'queue.begin',
          CAUSE,
          'sessions.destroy',
          'watcher.release',
          'queue.rollback(sessionsDestroyed=false)',
          'local.lifecycle}',
          'local.lifecycle}',
        ],
        { class: 'Error', message: 'Session teardown failed' },
      ),
    },
    {
      name: 'a capture failure',
      route: 'in_process',
      kind: 'cowork',
      faults: { capture: new Error('Capture failed') },
      run: direct(),
      expected: refused(
        [
          'local.lifecycle{',
          ...PREFLIGHT,
          ...LOCAL_TEARDOWN,
          capture(false, false),
          'watcher.cancel',
          'watcher.release',
          'mode.release',
          ...LOCAL_SCOPE_END,
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'local.lifecycle}',
          'local.lifecycle}',
        ],
        { class: 'Error', message: 'Capture failed' },
      ),
    },
    {
      name: 'a failure after the capture, before row removal, then a retry',
      route: 'in_process',
      kind: 'cowork',
      faults: { cleanupOnce: new Error('Cleanup failed') },
      run: direct(),
      expected: [
        {
          effects: [
            'local.lifecycle{',
            ...PREFLIGHT,
            ...LOCAL_TEARDOWN,
            capture(false, false),
            'watcher.cancel',
            'capture.committed',
            ...cleanup(false),
            'data.release',
            'mode.release',
            ...LOCAL_SCOPE_END,
            'watcher.release',
            'queue.rollback(sessionsDestroyed=true)',
            'local.lifecycle}',
            'local.lifecycle}',
          ],
          outcome: { error: { class: 'Error', message: 'Cleanup failed' } },
          disk: { ...untouched(), archive: archive(false) },
        },
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: false,
            standalone: true,
          }),
          outcome: retained,
          disk: removed(false),
        },
      ],
    },
    {
      name: 'a watcher commit failure after row removal',
      route: 'in_process',
      kind: 'cowork',
      faults: { watcherCommit: new Error('Watcher commit failed') },
      run: direct(),
      expected: refused(
        [
          'local.lifecycle{',
          ...PREFLIGHT,
          ...LOCAL_TEARDOWN,
          capture(false, false),
          'watcher.cancel',
          'capture.committed',
          ...cleanup(false),
          ...COMMITTED,
          ...LOCAL_SCOPE_END,
          'queue.rollback(sessionsDestroyed=true)',
          'local.lifecycle}',
          'local.lifecycle}',
        ],
        { class: 'Error', message: 'Watcher commit failed' },
        removed(false),
      ),
    },
    {
      name: 'a Default Bot entry, locked',
      route: 'in_process',
      kind: 'app-advisor',
      run: direct({ lockAfterArchive: true }),
      expected: [
        {
          effects: localSuccess({
            preflight: PREFLIGHT,
            lock: true,
            standalone: false,
          }),
          outcome: retained,
          disk: removed(true),
        },
      ],
    },
    {
      name: 'the daemon route',
      route: 'daemon',
      kind: 'cowork',
      faults: { cleanupWarnings: [CLEANUP_WARNING] },
      run: direct(),
      expected: [
        {
          effects: [
            'daemon.begin(service)',
            ...PREFLIGHT,
            ...DAEMON_TEARDOWN,
            ...daemonPublish(false),
            'secrets.revoke',
            ...cleanup(true),
            ...COMMITTED,
            STRUCTURE,
            'queue.commit',
            'daemon.complete(wipe=false)',
            'standalone.emit',
            'archived.broadcast',
            'daemon.complete(wipe=false)',
          ],
          outcome: {
            result: { retained: true, warnings: [CLEANUP_WARNING] },
          },
          disk: removed(false),
        },
      ],
    },
    {
      name: 'the daemon route, a capture the daemon refuses',
      route: 'daemon',
      kind: 'cowork',
      faults: { daemonCapture: 'refused' },
      run: direct(),
      expected: refused(
        [
          'daemon.begin(service)',
          ...PREFLIGHT,
          ...DAEMON_TEARDOWN,
          'daemon.begin(storage)',
          capture(false, true),
          'watcher.cancel',
          'daemon.capture',
          'watcher.release',
          'daemon.abort',
          'mode.release',
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'daemon.abort',
          'daemon.abort',
        ],
        {
          class: 'CanopyOperationError',
          message: 'The capture was refused',
        },
      ),
    },
    {
      name: 'the daemon route, a refused capture whose fence aborts and wakeup releases fail too',
      route: 'daemon',
      kind: 'cowork',
      faults: {
        daemonCapture: 'refused',
        daemonAbort: new Error('Fence abort failed'),
        watcherRelease: new Error('Watcher release failed'),
      },
      run: direct(),
      expected: refused(
        [
          'daemon.begin(service)',
          ...PREFLIGHT,
          ...DAEMON_TEARDOWN,
          'daemon.begin(storage)',
          capture(false, true),
          'watcher.cancel',
          'daemon.capture',
          'watcher.release',
          'daemon.abort',
          'mode.release',
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'daemon.abort',
          'daemon.abort',
        ],
        {
          class: 'CanopyOperationError',
          message: 'The capture was refused',
        },
      ),
    },
    {
      name: 'the daemon route, a wipe that fails after the capture',
      route: 'daemon',
      kind: 'cowork',
      faults: { daemonWipe: 'fails' },
      run: direct(),
      expected: refused(
        [
          'daemon.begin(service)',
          ...PREFLIGHT,
          ...DAEMON_TEARDOWN,
          ...daemonPublish(false),
          'daemon.abort',
          'mode.release',
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'daemon.abort',
          'daemon.abort',
        ],
        {
          class: 'CanopyOperationError',
          message: 'The wipe failed after the capture',
        },
        { ...untouched(), archive: archive(false) },
      ),
    },
    {
      name: 'the daemon route, a wipe the daemon rejects',
      route: 'daemon',
      kind: 'cowork',
      faults: { daemonWipe: 'rejected' },
      run: direct(),
      expected: refused(
        [
          'daemon.begin(service)',
          ...PREFLIGHT,
          ...DAEMON_TEARDOWN,
          ...daemonPublish(false),
          'daemon.abort',
          'mode.release',
          'watcher.release',
          'queue.rollback(sessionsDestroyed=true)',
          'daemon.abort',
          'daemon.abort',
        ],
        {
          class: 'PrimaryChatProtectedError',
          message: new PrimaryChatProtectedError('archive').message,
        },
        { ...untouched(), archive: archive(false) },
      ),
    },
    {
      name: 'the daemon route, a watcher commit failure after row removal',
      route: 'daemon',
      kind: 'cowork',
      faults: { watcherCommit: new Error('Watcher commit failed') },
      run: direct(),
      expected: refused(
        [
          'daemon.begin(service)',
          ...PREFLIGHT,
          ...DAEMON_TEARDOWN,
          ...daemonPublish(false),
          'secrets.revoke',
          ...cleanup(true),
          ...COMMITTED,
          'queue.rollback(sessionsDestroyed=true)',
          'daemon.abort',
          'daemon.abort',
        ],
        { class: 'Error', message: 'Watcher commit failed' },
        removed(false),
      ),
    },
    {
      name: 'the daemon route, a service fence that fails to end after row removal',
      route: 'daemon',
      kind: 'cowork',
      faults: { daemonServiceComplete: new Error('Service fence lost') },
      run: direct(),
      expected: [
        {
          effects: [
            'daemon.begin(service)',
            ...PREFLIGHT,
            ...DAEMON_TEARDOWN,
            ...daemonPublish(false),
            'secrets.revoke',
            ...cleanup(true),
            ...COMMITTED,
            STRUCTURE,
            'queue.commit',
            'daemon.complete(wipe=false)',
            'daemon.complete(wipe=false)',
            'daemon.abort',
            'standalone.emit',
            'archived.broadcast',
            'daemon.complete(wipe=false)',
            'daemon.complete(wipe=false)',
            'daemon.abort',
          ],
          outcome: retained,
          disk: removed(false),
        },
      ],
    },
    {
      name: 'a scope no chat queue serves',
      route: 'in_process',
      chats: false,
      kind: 'unregistered',
      mainQueue: false,
      run: direct(),
      expected: early(
        [
          'local.lifecycle{',
          ...PREFLIGHT,
          'local.lifecycle{',
          'queue.begin',
          'local.lifecycle}',
          'local.lifecycle}',
        ],
        {
          class: 'CanopyOperationError',
          message:
            'Removing these chats is not available from the background service yet.',
        },
      ),
    },
  ];

  test.each(rows.map((row) => [row.name, row] as const))(
    '%s',
    async (_name, row) => {
      const ws = workspace(row.kind);
      const entryId = row.entryId ?? 'a';
      await seed(
        ws,
        `${bytes(
          [entryId, 'b'].map((id) => ({
            id,
            title: id,
            createdAt: T0,
            ...(id === entryId && row.lastTouchedAt
              ? { lastTouchedAt: row.lastTouchedAt }
              : {}),
            summary: MISSING_SUMMARY,
          })),
        )}\n`,
      );
      const recorder = await traceWorkEntryRemoval({
        route: row.route,
        workspace: ws,
        entryId,
        faults: row.faults,
        mainQueue: row.mainQueue,
        sessions: row.sessions,
        chats: row.chats,
      });
      row.setup?.();
      try {
        const traces: Trace[] = [];
        while (traces.length < row.expected.length) {
          const outcome = await recorder.outcome(() =>
            row.run(ws, entryId, recorder.record),
          );
          traces.push({
            effects: recorder.effects.splice(0),
            outcome,
            disk: await recorder.disk(),
          });
        }
        expect(traces).toEqual(row.expected);
      } finally {
        await recorder.dispose();
      }
    },
  );
});

describe('CAN-4727: sidebar group writes through the desktop dispatcher', () => {
  describe('the sidebar-item-groups write channels', () => {
    type Channel =
      | typeof IPC_CHANNELS.sidebarItemGroupsCreate
      | typeof IPC_CHANNELS.sidebarItemGroupsUpdate
      | typeof IPC_CHANNELS.sidebarItemGroupsUngroup
      | typeof IPC_CHANNELS.sidebarItemGroupsMoveItem
      | typeof IPC_CHANNELS.sidebarItemGroupsMoveGroup;
    let runtime: ReturnType<typeof createDesktopRuntime> | undefined;

    function send(channel: Channel, request: unknown): Promise<unknown> {
      const calls = jest.mocked(registerIpcHandler).mock.calls;
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const [registered, handler] = calls[index];
        if (registered === channel) {
          const result: unknown = Reflect.apply(handler, undefined, [
            { sender: { id: 1 } },
            request,
          ]);
          return Promise.resolve(result);
        }
      }
      throw new Error(`No ${channel} handler`);
    }
    async function refusal(
      promise: Promise<unknown>,
    ): Promise<{ message: string; code: unknown }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return {
          message: error.message,
          code: 'code' in error ? error.code : undefined,
        };
      }
      throw new Error('Expected a refusal');
    }
    const groupsPath = (ws: Workspace): string =>
      join(ws.root, 'sidebar-item-groups.json');
    async function groupFile(ws: Workspace): Promise<string> {
      const text = await readFile(groupsPath(ws), 'utf8');
      const ids = [...new Set(text.match(/grp-[0-9a-f-]{36}/g) ?? [])];
      return ids.reduce(
        (masked, id, index) => masked.split(id).join(`grp-${String(index)}`),
        text,
      );
    }
    async function project(kind: 'cowork' | 'app-advisor'): Promise<Workspace> {
      const ws = workspace(kind);
      await seed(ws, `${bytes(rows)}\n`);
      if (kind === 'cowork')
        await writeFile(
          join(ws.root, 'workspace.json'),
          `${JSON.stringify({ version: 1, type: 'cowork', repos: [], cowork: { createdAt: T0, archiveRetentionDays: 7 } }, null, 2)}\n`,
          'utf8',
        );
      return ws;
    }
    const groupBytes = (groups: object[]): string =>
      JSON.stringify({ version: 1, groups }, null, 2);
    const group = (memberIds: string[]): object => ({
      id: 'grp-0',
      name: 'Group 1',
      color: 'neutral',
      collapsed: false,
      labelHidden: true,
      memberIds,
    });
    const review = (memberIds: string[]): object => ({
      id: 'grp-0',
      name: 'Review',
      color: 'categorical-2',
      collapsed: true,
      keepWhenEmpty: true,
      memberIds,
    });
    const scopeOf = (ws: Workspace): object =>
      ws.id === 'app-advisor'
        ? { appAdvisor: true }
        : { workspaceLocalId: ws.id };
    const rows = ['a', 'b', 'c'].map((id) => ({
      id,
      title: id,
      createdAt: T0,
      summary: MISSING_SUMMARY,
    }));

    silenceDaemon();
    beforeAll(() => {
      initializeSidebarItemGroups();
    });
    afterAll(() => {
      setWorkEntryRegistryReconciler((workspaceId, entries, options) => {
        reconciler.calls.push({
          workspaceId,
          ids: entries.map((entry) => entry.id),
          options,
        });
        return Promise.resolve({ rows: entries, ...reconciler.plan });
      });
    });
    beforeEach(() => {
      runtime = createDesktopRuntime();
      registerSidebarItemGroupHandlers();
    });
    afterEach(async () => {
      await runtime?.shutdown();
      runtime = undefined;
    });

    test.each(['cowork', 'app-advisor'] as const)(
      'creates, renames, collapses, moves into and ungroups a %s group',
      async (kind) => {
        const ws = await project(kind);
        const scope = scopeOf(ws);
        const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
          scope,
          itemId: 'c',
        });
        const generatedId: unknown =
          expect.stringMatching(/^grp-[0-9a-f-]{36}$/);
        expect(created).toEqual({
          id: generatedId,
          name: 'Group 1',
          color: SIDEBAR_ITEM_GROUP_COLORS[0],
          collapsed: false,
          labelHidden: true,
          memberIds: ['c'],
        });
        const groupId = (created as { id: string }).id;
        expect(await groupFile(ws)).toBe(groupBytes([group(['c'])]));
        expect(await raw(ws)).toBe(bytes(rows));

        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
            scope,
            groupId,
            name: '  Review  ',
            color: SIDEBAR_ITEM_GROUP_COLORS[2],
            keepWhenEmpty: true,
          }),
        ).resolves.toBeUndefined();
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
            scope,
            groupId,
            collapsed: true,
          }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([review(['c'])]));

        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
            scope,
            itemId: 'a',
            groupId,
            after: 'c',
          }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([review(['c', 'a'])]));
        expect(await raw(ws)).toBe(bytes([rows[1], rows[2], rows[0]]));
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
            scope,
            itemId: 'c',
            groupId: null,
          }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([review(['a'])]));

        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsUngroup, { scope, groupId }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([]));
        expect(await raw(ws)).toBe(bytes([rows[1], rows[2], rows[0]]));
      },
    );

    test('refuses what the service refuses today, with its message and code', async () => {
      const ws = await project('cowork');
      const scope = scopeOf(ws);
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: { workspaceLocalId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
            itemId: 'a',
          }),
        ),
      ).toEqual({ message: READ_ONLY_SCOPE_ERROR, code: undefined });
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: { workspaceLocalId: `cowork-missing-${String(serial)}` },
            itemId: 'a',
          }),
        ),
      ).toEqual({
        message: 'Sidebar group project is unavailable',
        code: undefined,
      });
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, { scope, itemId: 'zz' }),
        ),
      ).toEqual({
        message: 'Sidebar item cannot be grouped',
        code: 'item_not_groupable',
      });
      for (const channel of [
        IPC_CHANNELS.sidebarItemGroupsUpdate,
        IPC_CHANNELS.sidebarItemGroupsUngroup,
      ] as const)
        expect(
          await refusal(send(channel, { scope, groupId: 'grp-missing' })),
        ).toEqual({
          message: 'Sidebar item group no longer exists',
          code: 'group_not_found',
        });
      const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
        scope,
        itemId: 'a',
      });
      const groupId = (created as { id: string }).id;
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
            scope,
            itemId: 'b',
            groupId,
            before: 'nope',
          }),
        ),
      ).toEqual({
        message: 'Invalid sidebar group move anchor',
        code: undefined,
      });
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: { workspaceLocalId: 'Bad Id' },
            itemId: 'a',
          }),
        ),
      ).toEqual({
        message:
          'Invalid sidebar id: must be lowercase alphanumeric with hyphens',
        code: undefined,
      });
      expect(await groupFile(ws)).toBe(groupBytes([group(['a'])]));
    });

    test('lets an agent list the groups of another project, but not change them', async () => {
      const chosen = await project('cowork');
      const other = await project('cowork');
      registerWorkspaceTypes(
        new Map([
          [chosen.id, 'cowork'],
          [other.id, 'cowork'],
        ]),
      );
      const { id: groupId } =
        await SidebarItemGroupsService.sidebarItemGroupsService.create({
          scope: scopeOf(other),
          itemId: 'a',
        });
      const before = await groupFile(other);
      await writeCoworkMigrationMap({ [chosen.id]: other.id });
      const agent = { projectId: chosen.id, worktreeId: 'b' };
      const refused = {
        ok: false,
        error: {
          message:
            "Couldn't change this because it belongs to another project. Change it there.",
        },
      };
      try {
        const renamed = await dispatchSidebarItemGroupAction(
          { type: 'sidebar.item_groups.update', groupId, name: 'Renamed' },
          agent,
        );
        const moved = await dispatchSidebarItemGroupAction(
          { type: 'sidebar.item_groups.set_item', groupId },
          agent,
        );
        expect(await groupFile(other)).toBe(before);
        expect([renamed, moved]).toMatchObject([refused, refused]);
        expect(
          await dispatchSidebarItemGroupAction(
            { type: 'sidebar.item_groups.list' },
            agent,
          ),
        ).toMatchObject({ ok: true, result: { groups: [{ id: groupId }] } });
      } finally {
        await writeCoworkMigrationMap({});
        coworkMigrationMapTestExports.resetCache();
      }
    });

    test.each(['cowork', 'app-advisor'] as const)(
      'moves a %s group as one block, and a kept empty group by its slot',
      async (kind) => {
        const ws = await project(kind);
        const scope = scopeOf(ws);
        const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
          scope,
          itemId: 'a',
        });
        const groupId = (created as { id: string }).id;
        await send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
          scope,
          itemId: 'b',
          groupId,
        });
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId,
            after: 'c',
          }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([group(['a', 'b'])]));
        expect(await raw(ws)).toBe(bytes([rows[2], rows[0], rows[1]]));
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId,
            before: 'c',
          }),
        ).resolves.toBeUndefined();
        expect(await raw(ws)).toBe(bytes(rows));
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, { scope, groupId }),
        ).resolves.toBeUndefined();
        expect(await raw(ws)).toBe(bytes(rows));

        await send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
          scope,
          groupId,
          keepWhenEmpty: true,
        });
        for (const itemId of ['a', 'b'])
          await send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
            scope,
            itemId,
            groupId: null,
          });
        const kept = (emptyAnchorId?: string): object => ({
          id: 'grp-0',
          name: 'Group 1',
          color: 'neutral',
          collapsed: true,
          labelHidden: true,
          keepWhenEmpty: true,
          ...(emptyAnchorId === undefined ? {} : { emptyAnchorId }),
          memberIds: [],
        });
        expect(await groupFile(ws)).toBe(groupBytes([kept('c')]));
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId,
            after: 'c',
          }),
        ).resolves.toBeUndefined();
        expect(await groupFile(ws)).toBe(groupBytes([kept()]));
        expect(await raw(ws)).toBe(bytes(rows));
      },
    );

    test('refuses a group move as the service does today', async () => {
      const ws = await project('cowork');
      const scope = scopeOf(ws);
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId: 'grp-missing',
            after: 'a',
          }),
        ),
      ).toEqual({
        message: 'Sidebar item group no longer exists',
        code: 'group_not_found',
      });
      const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
        scope,
        itemId: 'a',
      });
      const groupId = (created as { id: string }).id;
      const written = { groups: await groupFile(ws), registry: await raw(ws) };
      for (const anchor of [{ before: 'nope' }, { after: 'a' }])
        expect(
          await refusal(
            send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
              scope,
              groupId,
              ...anchor,
            }),
          ),
        ).toEqual({
          message: 'Invalid sidebar group move anchor',
          code: undefined,
        });
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope: { workspaceLocalId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
            groupId,
            after: 'b',
          }),
        ),
      ).toEqual({ message: READ_ONLY_SCOPE_ERROR, code: undefined });
      expect(
        await refusal(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope: { workspaceLocalId: `cowork-missing-${String(serial)}` },
            groupId,
            after: 'b',
          }),
        ),
      ).toEqual({
        message: 'Sidebar group project is unavailable',
        code: undefined,
      });
      expect({ groups: await groupFile(ws), registry: await raw(ws) }).toEqual(
        written,
      );
    });

    const restores: Array<{ mockRestore: () => void }> = [];
    function track<S extends { mockRestore: () => void }>(spy: S): S {
      restores.push(spy);
      return spy;
    }
    afterEach(() => {
      for (const spy of restores.splice(0)) spy.mockRestore();
    });
    const desktop = (
      grants: CanopyCallerDescriptor['grants'],
    ): CanopyCallerDescriptor => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'sidebar-group-test',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants,
    });
    const WRITER = desktop(['core.sidebar.write']);
    const call = (
      caller: CanopyCallerDescriptor = WRITER,
      key: string = randomUUID(),
    ): {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    } => ({
      caller,
      metadata: { idempotencyKey: key },
    });
    async function typed(
      promise: Promise<unknown>,
    ): Promise<{ kind: string; code: string | undefined; retry: unknown }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { kind, code, retry } = error.payload;
        return { kind, code, retry };
      }
      throw new Error('Expected a typed refusal');
    }
    const NEVER = { kind: 'never' };
    const SAME_KEY = { kind: 'same_idempotency_key' };

    test('serves the four writes through core.sidebar.group and keeps collapse on the service', async () => {
      const ws = await project('cowork');
      const scope = scopeOf(ws);
      const host = {
        create: track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'create')),
        update: track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'update')),
        ungroup: track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'ungroup')),
        moveItem: track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveItem')),
      };
      const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
        scope,
        itemId: 'c',
      });
      const groupId = (created as { id: string }).id;
      await send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
        scope,
        groupId,
        name: 'Review',
      });
      await send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
        scope,
        groupId,
        collapsed: true,
      });
      await send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
        scope,
        itemId: 'a',
        groupId,
      });
      await send(IPC_CHANNELS.sidebarItemGroupsUngroup, { scope, groupId });
      const operationScope = { workspaceId: ws.id };
      expect(host.create.mock.calls).toEqual([
        [{ scope: operationScope, itemId: 'c' }],
      ]);
      expect(host.update.mock.calls).toEqual([
        [{ scope: operationScope, groupId, name: 'Review' }],
      ]);
      expect(host.moveItem.mock.calls).toEqual([
        [{ scope: operationScope, itemId: 'a', groupId }],
      ]);
      expect(host.ungroup.mock.calls).toEqual([
        [{ scope: operationScope, groupId }],
      ]);
      expect(mockDaemonConnect).not.toHaveBeenCalled();
    });

    test('a pairing lost before the write refuses it, with no local fallback', async () => {
      const ws = await project('cowork');
      const scope = scopeOf(ws);
      let paired = true;
      track(
        jest
          .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
          .mockReturnValue(() => paired),
      );
      const served = DESKTOP_SIDEBAR_GROUP_HOST.create.bind(
        DESKTOP_SIDEBAR_GROUP_HOST,
      );
      track(
        jest
          .spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'create')
          .mockImplementation((params) => {
            paired = false;
            return served(params);
          }),
      );
      expect(
        await rejection(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, { scope, itemId: 'c' }),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      await expect(stat(groupsPath(ws))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(
        await typed(
          runWithSidebarGroupCommitOptions({ canCommit: () => false }, () =>
            getActiveDesktopRuntime().instruction(
              'core.sidebar.group.create',
              { scope: { workspaceId: ws.id }, itemId: 'c' },
              call(),
            ),
          ),
        ),
      ).toEqual({
        kind: 'permission_denied',
        code: 'core.sidebar.callerRefused',
        retry: NEVER,
      });
      await expect(stat(groupsPath(ws))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    async function groupedProject(): Promise<{
      ws: Workspace;
      scope: object;
      groupId: string;
    }> {
      const ws = await project('cowork');
      const scope = scopeOf(ws);
      const created = await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
        scope,
        itemId: 'a',
      });
      return { ws, scope, groupId: (created as { id: string }).id };
    }

    test('moves a group through core.sidebar.group.move, never the service directly', async () => {
      const { ws, scope, groupId } = await groupedProject();
      const service = SidebarItemGroupsService.sidebarItemGroupsService;
      const moveGroup = track(jest.spyOn(service, 'moveGroup'));
      const host = track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveGroup'));
      await expect(
        send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
          scope,
          groupId,
          after: 'c',
        }),
      ).resolves.toBeUndefined();
      expect(await raw(ws)).toBe(bytes([rows[1], rows[2], rows[0]]));
      expect(host.mock.calls).toEqual([
        [{ scope: { workspaceId: ws.id }, groupId, after: 'c' }],
      ]);
      expect(moveGroup.mock.calls).toEqual([
        [{ scope: { workspaceLocalId: ws.id }, groupId, after: 'c' }, {}],
      ]);

      moveGroup.mockClear();
      host.mockResolvedValueOnce(undefined);
      await send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
        scope,
        groupId,
        before: 'b',
      });
      expect(host).toHaveBeenCalledTimes(2);
      expect(moveGroup).not.toHaveBeenCalled();

      const written = await raw(ws);
      expect(
        await typed(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId,
            before: 'b',
            after: 'c',
          }),
        ),
      ).toEqual({ kind: 'invalid_argument', code: undefined, retry: NEVER });
      expect(host).toHaveBeenCalledTimes(2);
      expect(await raw(ws)).toBe(written);
      expect(mockDaemonConnect).not.toHaveBeenCalled();
    });

    test('a pairing lost before a group move refuses it, writing nothing', async () => {
      const { ws, scope, groupId } = await groupedProject();
      const before = { groups: await groupFile(ws), registry: await raw(ws) };
      let paired = true;
      track(
        jest
          .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
          .mockReturnValue(() => paired),
      );
      const served = DESKTOP_SIDEBAR_GROUP_HOST.moveGroup.bind(
        DESKTOP_SIDEBAR_GROUP_HOST,
      );
      track(
        jest
          .spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveGroup')
          .mockImplementation((params) => {
            paired = false;
            return served(params);
          }),
      );
      expect(
        await rejection(
          send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
            scope,
            groupId,
            after: 'c',
          }),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      expect({ groups: await groupFile(ws), registry: await raw(ws) }).toEqual(
        before,
      );
      expect(
        await typed(
          runWithSidebarGroupCommitOptions({ canCommit: () => false }, () =>
            getActiveDesktopRuntime().instruction(
              'core.sidebar.group.move',
              { scope: { workspaceId: ws.id }, groupId, after: 'c' },
              call(),
            ),
          ),
        ),
      ).toEqual({
        kind: 'permission_denied',
        code: 'core.sidebar.callerRefused',
        retry: NEVER,
      });
      expect({ groups: await groupFile(ws), registry: await raw(ws) }).toEqual(
        before,
      );
    });

    test('the service checks a group move pairing inside its lock', async () => {
      const { ws, groupId } = await groupedProject();
      const before = { groups: await groupFile(ws), registry: await raw(ws) };
      const canCommit = jest.fn(() => false);
      expect(
        await rejection(
          SidebarItemGroupsService.sidebarItemGroupsService.moveGroup(
            { scope: { workspaceLocalId: ws.id }, groupId, after: 'c' },
            { canCommit },
          ),
        ),
      ).toBe(SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE);
      expect(canCommit).toHaveBeenCalled();
      expect({ groups: await groupFile(ws), registry: await raw(ws) }).toEqual(
        before,
      );
    });

    test('answers group move refusals with their codes and replays its key', async () => {
      const { ws, scope, groupId } = await groupedProject();
      const operationScope = { workspaceId: ws.id };
      const runtime = getActiveDesktopRuntime();
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.move',
            { scope: operationScope, groupId: 'grp-missing', after: 'c' },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'not_found',
        code: 'core.sidebar.groupNotFound',
        retry: NEVER,
      });
      const INVALID_ANCHOR = {
        kind: 'conflict',
        code: 'core.sidebar.invalidAnchor',
        retry: { kind: 'after_refresh', resource: 'core.sidebar' },
      };
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.move',
            { scope: operationScope, groupId, before: 'nope' },
            call(),
          ),
        ),
      ).toEqual(INVALID_ANCHOR);
      await send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
        scope,
        groupId,
        keepWhenEmpty: true,
      });
      await send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
        scope,
        itemId: 'a',
        groupId: null,
      });
      const emptied = { groups: await groupFile(ws), registry: await raw(ws) };
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.move',
            { scope: operationScope, groupId, before: 'nope' },
            call(),
          ),
        ),
      ).toEqual(INVALID_ANCHOR);
      expect({ groups: await groupFile(ws), registry: await raw(ws) }).toEqual(
        emptied,
      );

      const host = track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveGroup'));
      const key = randomUUID();
      expect(
        (
          await typed(
            runtime.instruction(
              'core.sidebar.group.move',
              { scope: operationScope, groupId, before: 'nope' },
              call(WRITER, key),
            ),
          )
        ).code,
      ).toBe('core.sidebar.invalidAnchor');
      const params = { scope: operationScope, groupId, after: 'c' };
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(
          runtime.instruction(
            'core.sidebar.group.move',
            params,
            call(WRITER, key),
          ),
        ).resolves.toEqual({});
      expect(host).toHaveBeenCalledTimes(2);
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.move',
            { ...params, after: 'b' },
            call(WRITER, key),
          ),
        ),
      ).toEqual({
        kind: 'conflict',
        code: 'core.sidebar.idempotencyKeyReused',
        retry: NEVER,
      });
      expect(host).toHaveBeenCalledTimes(2);
    });

    test('no window, peer or remote device reaches a group write', async () => {
      const ws = await project('cowork');
      const operationScope = { workspaceId: ws.id };
      const sidebarNames = Object.values(INTERFACE_RELAY_ALLOWLIST).flatMap(
        (kinds) =>
          Object.values(kinds)
            .flat()
            .filter((name) => name.startsWith('core.sidebar.')),
      );
      for (const name of sidebarNames) {
        expect(isAdminMethod(name)).toBe(true);
        for (const surface of ['main', 'app-advisor'] as const)
          expect(relayAllows(surface, 'instruction', name)).toBe(false);
      }
      const host = [
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'create')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'update')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'ungroup')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveItem')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveGroup')),
      ];
      const callers: CanopyCallerDescriptor[] = [
        {
          ...desktop(['core.workspace.read', 'core.worktree.read']),
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'electron-web-contents:1',
        },
        createRemoteControlCaller({ sessionId: 'session-1' }, [
          'core.worktree.read',
        ]),
        {
          ...desktop(['core.update.read', 'core.update.write']),
          principalId: 'remote-device:device-1',
          clientInstanceId: 'remote-session:device-1',
        },
      ];
      const runtime = getActiveDesktopRuntime();
      for (const caller of callers) {
        const refusals = [
          await typed(
            runtime.instruction(
              'core.sidebar.group.create',
              { scope: operationScope, itemId: 'c' },
              call(caller),
            ),
          ),
          await typed(
            runtime.instruction(
              'core.sidebar.group.update',
              { scope: operationScope, groupId: 'grp-x', name: 'R' },
              call(caller),
            ),
          ),
          await typed(
            runtime.instruction(
              'core.sidebar.group.ungroup',
              { scope: operationScope, groupId: 'grp-x' },
              call(caller),
            ),
          ),
          await typed(
            runtime.instruction(
              'core.sidebar.group.item.move',
              { scope: operationScope, itemId: 'a', groupId: null },
              call(caller),
            ),
          ),
          await typed(
            runtime.instruction(
              'core.sidebar.group.move',
              { scope: operationScope, groupId: 'grp-x' },
              call(caller),
            ),
          ),
        ];
        expect(refusals.map((refusal) => refusal.kind)).toEqual([
          'permission_denied',
          'permission_denied',
          'permission_denied',
          'permission_denied',
          'permission_denied',
        ]);
      }
      for (const spy of host) expect(spy).not.toHaveBeenCalled();
      await expect(stat(groupsPath(ws))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    test('answers each host refusal with its code, writing nothing', async () => {
      const ws = await project('cowork');
      const operationScope = { workspaceId: ws.id };
      const runtime = getActiveDesktopRuntime();
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.create',
            {
              scope: { workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
              itemId: 'a',
            },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.sidebar.readOnlyScope',
        retry: NEVER,
      });
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.create',
            {
              scope: { workspaceId: `cowork-missing-${String(serial)}` },
              itemId: 'a',
            },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'unavailable',
        code: 'core.sidebar.workspaceUnavailable',
        retry: SAME_KEY,
      });
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.create',
            { scope: operationScope, itemId: 'zz' },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.sidebar.itemNotGroupable',
        retry: NEVER,
      });
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.update',
            { scope: operationScope, groupId: 'grp-missing', name: 'R' },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'not_found',
        code: 'core.sidebar.groupNotFound',
        retry: NEVER,
      });
      const { group } = await runtime.instruction(
        'core.sidebar.group.create',
        { scope: operationScope, itemId: 'a' },
        call(),
      );
      const written = await groupFile(ws);
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.item.move',
            {
              scope: operationScope,
              itemId: 'b',
              groupId: group.id,
              before: 'nope',
            },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'conflict',
        code: 'core.sidebar.invalidAnchor',
        retry: { kind: 'after_refresh', resource: 'core.sidebar' },
      });
      expect(await groupFile(ws)).toBe(written);
      await writeFile(groupsPath(ws), '{"version":2,"groups":[]}\n', 'utf8');
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.ungroup',
            { scope: operationScope, groupId: group.id },
            call(),
          ),
        ),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.sidebar.unsupportedVersion',
        retry: NEVER,
      });
    });

    test('a refusal before any write frees the key; a failure after one keeps it', async () => {
      const runtime = getActiveDesktopRuntime();
      const missing = workspace('cowork');
      const key = randomUUID();
      const params = { scope: { workspaceId: missing.id }, itemId: 'c' };
      expect(
        (
          await typed(
            runtime.instruction(
              'core.sidebar.group.create',
              params,
              call(WRITER, key),
            ),
          )
        ).code,
      ).toBe('core.sidebar.workspaceUnavailable');
      await seed(missing, `${bytes(rows)}\n`);
      await writeFile(
        join(missing.root, 'workspace.json'),
        `${JSON.stringify({ version: 1, type: 'cowork', repos: [], cowork: { createdAt: T0, archiveRetentionDays: 7 } }, null, 2)}\n`,
        'utf8',
      );
      const { group } = await runtime.instruction(
        'core.sidebar.group.create',
        params,
        call(WRITER, key),
      );
      expect(group.memberIds).toEqual(['c']);
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.create',
            { ...params, itemId: 'a' },
            call(WRITER, key),
          ),
        ),
      ).toEqual({
        kind: 'conflict',
        code: 'core.sidebar.idempotencyKeyReused',
        retry: NEVER,
      });

      const ws = await project('cowork');
      const failing = track(
        jest
          .spyOn(SidebarItemGroups, 'writeSidebarItemGroups')
          .mockRejectedValueOnce(new Error('group file write failed')),
      );
      const failed = { scope: { workspaceId: ws.id }, itemId: 'a' };
      const firstKey = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await rejection(
            preserveRuntimeCauseError(
              runtime.instruction(
                'core.sidebar.group.create',
                failed,
                call(WRITER, firstKey),
              ),
            ),
          ),
        ).toBe('group file write failed');
      expect(failing).toHaveBeenCalledTimes(1);
      const recovered = await runtime.instruction(
        'core.sidebar.group.create',
        failed,
        call(),
      );
      expect(recovered.group.memberIds).toEqual(['a']);
    });

    test('a version refusal after the registry write keeps its key', async () => {
      const ws = await project('cowork');
      const runtime = getActiveDesktopRuntime();
      const failing = track(
        jest
          .spyOn(SidebarItemGroups, 'writeSidebarItemGroups')
          .mockRejectedValueOnce(
            new SidebarItemGroups.SidebarItemGroupsVersionError(2),
          ),
      );
      const params = { scope: { workspaceId: ws.id }, itemId: 'a' };
      const key = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await typed(
            runtime.instruction(
              'core.sidebar.group.create',
              params,
              call(WRITER, key),
            ),
          ),
        ).toEqual({
          kind: 'failed_precondition',
          code: 'core.sidebar.unsupportedVersion',
          retry: NEVER,
        });
      expect(failing).toHaveBeenCalledTimes(1);
    });

    test('only the inventory pre-check of an unapplied change frees the key', async () => {
      const ws = await project('cowork');
      const runtime = getActiveDesktopRuntime();
      const params = {
        scope: { workspaceId: ws.id },
        groupId: 'grp-x',
        name: 'R',
      };
      const update = track(
        jest
          .spyOn(SidebarItemGroupsService.sidebarItemGroupsService, 'update')
          .mockRejectedValueOnce(
            new W5CommitRefusedError(
              'unapplied-change',
              'An earlier change to the worktree list has not finished saving.',
            ),
          )
          .mockResolvedValueOnce(undefined),
      );
      const freed = randomUUID();
      expect(
        await typed(
          runtime.instruction(
            'core.sidebar.group.update',
            params,
            call(WRITER, freed),
          ),
        ),
      ).toEqual({
        kind: 'unavailable',
        code: 'core.sidebar.unappliedChange',
        retry: SAME_KEY,
      });
      await expect(
        runtime.instruction(
          'core.sidebar.group.update',
          params,
          call(WRITER, freed),
        ),
      ).resolves.toEqual({});
      expect(update).toHaveBeenCalledTimes(2);

      update.mockReset();
      update.mockRejectedValueOnce(
        new W5CommitRefusedError(
          'unapplied-change',
          'The worktree list changed before this commit applied.',
        ),
      );
      const kept = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          (
            await typed(
              runtime.instruction(
                'core.sidebar.group.update',
                params,
                call(WRITER, kept),
              ),
            )
          ).kind,
        ).toBe('internal');
      expect(update).toHaveBeenCalledTimes(1);
    });

    test('passes a code project scope and its group through unchanged', async () => {
      const runtime = getActiveDesktopRuntime();
      const service = SidebarItemGroupsService.sidebarItemGroupsService;
      const stored: SidebarItemGroup = {
        id: 'grp-1f0c',
        name: 'Group 1',
        color: 'neutral',
        collapsed: false,
        labelHidden: true,
        memberIds: ['wt-a'],
      };
      const spies = {
        create: track(jest.spyOn(service, 'create').mockResolvedValue(stored)),
        update: track(
          jest.spyOn(service, 'update').mockResolvedValue(undefined),
        ),
        ungroup: track(
          jest.spyOn(service, 'ungroup').mockResolvedValue(undefined),
        ),
        moveItem: track(
          jest.spyOn(service, 'moveItem').mockResolvedValue(undefined),
        ),
      };
      const scope = { workspaceId: 'code-project' };
      const created = await runtime.instruction(
        'core.sidebar.group.create',
        { scope, itemId: 'wt-a' },
        call(WRITER, randomUUID()),
      );
      expect(JSON.stringify(created)).toBe(JSON.stringify({ group: stored }));
      await runtime.instruction(
        'core.sidebar.group.update',
        { scope, groupId: 'grp-1f0c', name: 'R' },
        call(WRITER, randomUUID()),
      );
      await runtime.instruction(
        'core.sidebar.group.item.move',
        { scope, itemId: 'wt-b', groupId: 'grp-1f0c', after: 'wt-a' },
        call(WRITER, randomUUID()),
      );
      await runtime.instruction(
        'core.sidebar.group.ungroup',
        { scope, groupId: 'grp-1f0c' },
        call(WRITER, randomUUID()),
      );
      await runtime.instruction(
        'core.sidebar.group.create',
        { scope: { appAdvisor: true }, itemId: 'wt-a' },
        call(WRITER, randomUUID()),
      );
      const serviceScope = { workspaceLocalId: 'code-project' };
      expect(spies.create.mock.calls).toEqual([
        [{ scope: serviceScope, itemId: 'wt-a' }, {}],
        [{ scope: { appAdvisor: true }, itemId: 'wt-a' }, {}],
      ]);
      expect(spies.update.mock.calls).toEqual([
        [{ scope: serviceScope, groupId: 'grp-1f0c', name: 'R' }, {}],
      ]);
      expect(spies.moveItem.mock.calls).toEqual([
        [
          {
            scope: serviceScope,
            itemId: 'wt-b',
            groupId: 'grp-1f0c',
            after: 'wt-a',
          },
          {},
        ],
      ]);
      expect(spies.ungroup.mock.calls).toEqual([
        [{ scope: serviceScope, groupId: 'grp-1f0c' }, {}],
      ]);

      spies.update.mockReset();
      spies.update.mockRejectedValueOnce(
        new W5CommitRefusedError(
          'unapplied-change',
          'The worktree list changed before this commit applied.',
        ),
      );
      const kept = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          (
            await typed(
              runtime.instruction(
                'core.sidebar.group.update',
                { scope, groupId: 'grp-1f0c', name: 'R' },
                call(WRITER, kept),
              ),
            )
          ).kind,
        ).toBe('internal');
      expect(spies.update.mock.calls).toEqual([
        [{ scope: serviceScope, groupId: 'grp-1f0c', name: 'R' }, {}],
      ]);
    });

    test('the move-to-group action moves by id and removes through core.sidebar.group.item.move', async () => {
      const ws = await project('cowork');
      const service = SidebarItemGroupsService.sidebarItemGroupsService;
      const created = await service.create({
        scope: { workspaceLocalId: ws.id },
        itemId: 'c',
      });
      const dispatch = track(
        jest.spyOn(getActiveDesktopRuntime(), 'instruction'),
      );
      const actions = createDesktopPipelineHostActions({
        assertTargetOwner: () => Promise.resolve(),
      });
      const step = (
        target: { kind: 'id'; groupId: string } | { kind: 'remove' },
        projectId = ws.id,
      ): Promise<unknown> =>
        actions.run(
          {
            action: 'move-to-group',
            inputs: {
              task: { kind: 'project', projectId, taskId: 'a' },
              target,
            },
          },
          {
            executionId: 'exec-1',
            jobId: 'job-1',
            stepId: 'step-1',
            attempt: 0,
            iteration: 0,
            idempotencyKey: 'step-key',
          },
          new AbortController().signal,
        );
      const outputs = (
        groupId: string,
        groupName: string,
        grouped: boolean,
        reason: string,
      ): object => ({
        status: 'success',
        outputs: {
          group_id: groupId,
          group_name: groupName,
          group_created: 'false',
          grouped: String(grouped),
          not_grouped_reason: reason,
        },
      });
      expect(await step({ kind: 'id', groupId: created.id })).toEqual(
        outputs(created.id, created.name, true, ''),
      );
      expect(await step({ kind: 'remove' })).toEqual(
        outputs('', '', false, 'removed'),
      );
      expect(await step({ kind: 'id', groupId: 'grp-gone' })).toEqual(
        outputs('', '', false, 'group_not_found'),
      );
      const scope = { workspaceId: ws.id };
      expect(
        dispatch.mock.calls.map(([name, params]) => [name, params]),
      ).toEqual([
        [
          'core.sidebar.group.item.move',
          { scope, itemId: 'a', groupId: created.id },
        ],
        ['core.sidebar.group.item.move', { scope, itemId: 'a', groupId: null }],
        [
          'core.sidebar.group.item.move',
          { scope, itemId: 'a', groupId: 'grp-gone' },
        ],
      ]);

      await writeCoworkMigrationMap({ 'older-tasks': ws.id });
      try {
        expect(
          await step({ kind: 'id', groupId: created.id }, 'older-tasks'),
        ).toEqual(outputs(created.id, created.name, true, ''));
      } finally {
        await writeCoworkMigrationMap({});
        coworkMigrationMapTestExports.resetCache();
      }
    });

    test('B-3 publishes the sidebar change after a daemon reorder or assignment', async () => {
      const { afterSave } =
        await import('../../canopy-runtime/electron-daemon-worktree-settings-access');
      const published: string[] = [];
      const stop = SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
        published.push(id),
      );
      try {
        await afterSave({
          operation: 'core.worktree.reorder',
          workspaceId: 'ordered',
        });
        await afterSave({
          operation: 'core.sidebar.group.assign',
          workspaceId: 'assigned',
        });
        expect(published).toEqual(['ordered', 'assigned']);
      } finally {
        stop();
      }
    });

    test('B-3 G-A6 and B-1 G1/G3: a local window sends a code project write to core-daemon once and runs nothing in process; Cowork, the Default Bot and a paired remote window stay in process', async () => {
      const instruction = jest.fn<
        Promise<unknown>,
        [string, Record<string, unknown>, unknown]
      >((name) =>
        Promise.resolve(
          name === 'core.sidebar.group.assign'
            ? {
                group: {
                  id: 'grp-first',
                  name: 'Review',
                  color: 'neutral',
                  collapsed: true,
                  memberIds: ['b', 'a'],
                },
                created: false,
              }
            : name === 'core.sidebar.group.create'
              ? {
                  group: {
                    id: 'grp-golden',
                    name: 'Group 1',
                    color: 'neutral',
                    collapsed: false,
                    labelHidden: true,
                    memberIds: ['a'],
                  },
                }
              : {},
        ),
      );
      let advertised = true;
      const afterSave = jest.fn(() => Promise.resolve());
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'win32',
          session: () =>
            Promise.resolve({
              instruction,
              signal: new AbortController().signal,
              manifest: {
                has: (kind: string, name: string): boolean =>
                  advertised &&
                  kind === 'operations' &&
                  name.startsWith('core.sidebar.'),
                schemaRevisions: new Map(),
              },
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
          afterSave,
        }),
      );
      const readConfig = WorkspacePersistence.readWorkspaceConfigDetailed;
      track(
        jest
          .spyOn(WorkspacePersistence, 'readWorkspaceConfigDetailed')
          .mockImplementation((id) =>
            id === 'golden-code'
              ? Promise.resolve({
                  authority: 'ok',
                  config: { type: 'single-repo' },
                } as never)
              : readConfig(id),
          ),
      );
      const host = (
        ['create', 'update', 'ungroup', 'moveItem', 'moveGroup'] as const
      ).map((name) => track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, name)));
      try {
        const code = { workspaceLocalId: 'golden-code' };
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: code,
            itemId: 'a',
          }),
        ).resolves.toMatchObject({ id: 'grp-golden', memberIds: ['a'] });
        const groupId = 'grp-golden';
        await send(IPC_CHANNELS.sidebarItemGroupsUpdate, {
          scope: code,
          groupId,
          name: 'Review',
        });
        await send(IPC_CHANNELS.sidebarItemGroupsUngroup, {
          scope: code,
          groupId,
        });
        await send(IPC_CHANNELS.sidebarItemGroupsMoveItem, {
          scope: code,
          itemId: 'a',
          groupId,
          after: 'b',
        });
        await send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
          scope: code,
          groupId,
          before: 'b',
        });
        const { assignToNamedGroup } =
          await import('../../pipelines/host-group-assignment');
        await expect(
          assignToNamedGroup(code, 'a', 'Review', 'create-project-entry'),
        ).resolves.toMatchObject({
          group_id: 'grp-first',
          grouped: 'true',
          group_created: 'false',
        });
        const scope = { workspaceId: 'golden-code' };
        expect(
          instruction.mock.calls.map(([name, params]) => [name, params]),
        ).toEqual([
          ['core.sidebar.group.create', { scope, itemId: 'a' }],
          ['core.sidebar.group.update', { scope, groupId, name: 'Review' }],
          ['core.sidebar.group.ungroup', { scope, groupId }],
          [
            'core.sidebar.group.item.move',
            { scope, itemId: 'a', groupId, after: 'b' },
          ],
          ['core.sidebar.group.move', { scope, groupId, before: 'b' }],
          ['core.sidebar.group.assign', { scope, itemId: 'a', name: 'Review' }],
        ]);
        expect(afterSave).toHaveBeenCalledTimes(6);
        for (const spy of host) expect(spy).not.toHaveBeenCalled();

        instruction.mockRejectedValueOnce(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.sidebar.itemNotGroupable',
            message: 'Sidebar item cannot be grouped',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          assignToNamedGroup(code, 'a', 'Review', 'create-project-entry'),
        ).resolves.toMatchObject({
          grouped: 'false',
          not_grouped_reason: 'item_not_groupable',
        });
        advertised = false;
        instruction.mockClear();
        await expect(
          send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: code,
            itemId: 'a',
          }),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        await expect(
          SidebarItemGroupsService.sidebarItemGroupsService.assignItemToNamedGroup(
            { scope: code, itemId: 'a', name: 'Review' },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        expect(host[0]).not.toHaveBeenCalled();
        expect(instruction).not.toHaveBeenCalled();
        advertised = true;

        instruction.mockClear();
        for (const kind of ['cowork', 'app-advisor'] as const) {
          const ws = await project(kind);
          await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: scopeOf(ws),
            itemId: 'c',
          });
        }
        expect(host[0]).toHaveBeenCalledTimes(2);
        track(
          jest
            .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
            .mockReturnValue(() => true),
        );
        await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
          scope: code,
          itemId: 'a',
        }).catch(() => undefined);
        expect(host[0]).toHaveBeenCalledTimes(3);
        expect(instruction).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    });
  });
});

describe('deleteWorkEntry, traced before its body moves into core (CAN-10574)', () => {
  type ChatRoute = 'in_process' | 'daemon';
  type Fault =
    | 'capture'
    | 'cleanup'
    | 'rowRemoval'
    | 'wipe'
    | 'wipeRejected'
    | 'serviceComplete'
    | 'scopeDeletionExit'
    | 'queueCommit'
    | 'ledger'
    | 'structure'
    | 'standalone'
    | 'broadcast'
    | 'browserAbort'
    | 'browserCommit'
    | 'registryExists'
    | 'watcherCommit';
  interface Failure {
    class: string;
    message: string;
    refusal?: string;
    cause?: string;
    kind?: string;
    code?: string;
  }
  interface Outcome {
    result?: unknown;
    error?: Failure;
  }
  const rows = ['a', 'b'].map((id) => ({
    id,
    title: id,
    createdAt: T0,
    summary: MISSING_SUMMARY,
  }));
  const trace: string[] = [];
  const faults = new Set<Fault>();
  let activeWorkAtCheck = 0;
  let browserCleanupPending = false;
  let browserOperation: string | null = 'browser-op';
  let queueAdmitted = true;
  let duringPrepare: (() => Promise<void>) | undefined;
  let chatFixture: ReturnType<typeof createChatStateServiceFixture> | undefined;
  let daemonRoute = false;
  let daemonWiping = false;

  const errorOf = (error: unknown): Failure => {
    if (!(error instanceof Error))
      return { class: typeof error, message: JSON.stringify(error) };
    const failure: Failure = {
      class: error.constructor.name,
      message: error.message,
    };
    if (error instanceof WorkEntryRemovalRefusedError) {
      failure.refusal = error.refusal;
      failure.cause = error.hostError.constructor.name;
    }
    if (error instanceof CanopyOperationError) {
      failure.kind = error.payload.kind;
      if (error.payload.code !== undefined) failure.code = error.payload.code;
    }
    return failure;
  };
  const describeError = (error: unknown): string => {
    const { class: name, message, kind, code } = errorOf(error);
    const typed =
      kind === undefined
        ? ''
        : `(${kind}${code === undefined ? '' : ` ${code}`})`;
    return `${name}${typed}: ${message}`;
  };
  const failure = (fault: Fault): Error => new Error(`${fault} failed`);
  const fail = (fault: Fault): void => {
    if (faults.has(fault)) throw failure(fault);
  };
  const field = (params: object, key: string): string => {
    const value: unknown = Reflect.get(params, key);
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  async function outcome(promise: Promise<unknown>): Promise<Outcome> {
    try {
      return { result: await promise };
    } catch (error) {
      return { error: errorOf(error) };
    }
  }

  let fileHandleMethods: NodeFsPromises.FileHandle | undefined;
  const sharesSync = (value: unknown): value is NodeFsPromises.FileHandle =>
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'sync') === 'function';
  beforeAll(async () => {
    const { open } = await import('node:fs/promises');
    const probe = await open(__filename, 'r');
    const methods: unknown = Object.getPrototypeOf(probe);
    await probe.close();
    if (sharesSync(methods)) fileHandleMethods = methods;
  });

  beforeEach(async () => {
    installFixtureRemoval();
    if (!fileHandleMethods) throw new Error('No FileHandle methods to stub');
    jest.spyOn(fileHandleMethods, 'sync').mockResolvedValue(undefined);
    trace.length = 0;
    faults.clear();
    activeWorkAtCheck = 0;
    browserCleanupPending = false;
    browserOperation = 'browser-op';
    queueAdmitted = true;
    duringPrepare = undefined;
    chatFixture = undefined;
    daemonRoute = false;

    const list = CoworkWorkEntries.listWorkEntries;
    jest
      .spyOn(CoworkWorkEntries, 'listWorkEntries')
      .mockImplementation((workspaceId, options) => {
        trace.push(
          `registry.read${options?.strictRead === true ? ' strict' : ''}`,
        );
        return list(workspaceId, options);
      });
    const exists = CoworkWorkEntries.workEntryRegistryExists;
    jest
      .spyOn(CoworkWorkEntries, 'workEntryRegistryExists')
      .mockImplementation(async (workspaceId) => {
        fail('registryExists');
        const found = await exists(workspaceId);
        trace.push(`registry.exists ${String(found)}`);
        return found;
      });
    const removeRow = CoworkWorkEntries.removeWorkEntryRow;
    jest
      .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
      .mockImplementation((workspaceId, entryId) => {
        trace.push(`registry.removeRow ${entryId}`);
        return faults.has('rowRemoval')
          ? Promise.reject(failure('rowRemoval'))
          : removeRow(workspaceId, entryId);
      });
    let removableChecks = 0;
    jest
      .spyOn(SessionManager, 'assertWorktreeCanBeRemoved')
      .mockImplementation(() => {
        removableChecks += 1;
        trace.push('sessions.assertRemovable');
        if (removableChecks === activeWorkAtCheck)
          throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
      });
    jest
      .spyOn(SessionManager, 'destroyWorktreeSessions')
      .mockImplementation(() => {
        trace.push('sessions.destroy');
        return Promise.resolve();
      });
    jest
      .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
      .mockImplementation(() => {
        trace.push('retention.read');
        return Promise.resolve(7);
      });

    jest
      .spyOn(ChatQueue, 'isMainChatQueueAdmitted')
      .mockImplementation(() => queueAdmitted);
    const QueueDeletion =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const assertDeletable = QueueDeletion.assertChatQueueScopeDeletable;
    jest
      .spyOn(QueueDeletion, 'assertChatQueueScopeDeletable')
      .mockImplementation((scope) => {
        trace.push('queue.assertDeletable');
        assertDeletable(scope);
      });
    const beginQueueDeletion = QueueDeletion.beginChatQueueScopeDeletion;
    jest
      .spyOn(QueueDeletion, 'beginChatQueueScopeDeletion')
      .mockImplementation((scope) => {
        trace.push('queue.begin');
        const deletion = beginQueueDeletion(scope);
        return {
          commit: (): void => {
            trace.push('queue.commit');
            fail('queueCommit');
            deletion.commit();
          },
          rollback: (options): void => {
            trace.push(`queue.rollback ${JSON.stringify(options)}`);
            deletion.rollback(options);
          },
        };
      });

    const ChatArchive = await import('../../services/work-entry-chat-archive');
    const chatArchive = ChatArchive.workEntryChatArchive;
    jest
      .spyOn(ChatArchive, 'workEntryChatArchive')
      .mockImplementation((scope, local) => {
        const chats = chatArchive(scope, local);
        return {
          async runWithScopeDeletionLifecycle<T>(
            run: () => Promise<T>,
          ): Promise<T> {
            trace.push('chats.lifecycle.enter');
            try {
              return await chats.runWithScopeDeletionLifecycle(run);
            } finally {
              trace.push('chats.lifecycle.exit');
            }
          },
          async runWithScopeDeletion(run): Promise<void> {
            trace.push('chats.scopeDeletion.enter');
            await chats.runWithScopeDeletion(run);
            trace.push('chats.scopeDeletion.exit');
            fail('scopeDeletionExit');
          },
          async publish(run): Promise<void> {
            trace.push('chats.publish.enter');
            await chats.publish(run);
            trace.push(`chats.publish.exit wiped=${String(chats.wiped)}`);
          },
          get wiped(): boolean {
            return chats.wiped;
          },
        };
      });

    jest
      .spyOn(
        TelemetrySync.getTelemetrySyncService(),
        'drainWorktreeForDeletion',
      )
      .mockImplementation(() => {
        trace.push('telemetry.drain');
        return Promise.resolve();
      });
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    jest
      .spyOn(panelLayoutModePersistenceStore, 'suspendForCleanup')
      .mockImplementation(() => {
        trace.push('modeHold.suspend');
        return Promise.resolve({
          commitDiscard: (): Promise<void> => {
            trace.push('modeHold.discard');
            return Promise.resolve();
          },
          release: (): void => {
            trace.push('modeHold.release');
          },
        });
      });
    const DataPurge = await import('../worktree-data-purge-queue');
    jest
      .spyOn(DataPurge, 'holdWorktreeDataForCleanup')
      .mockImplementation(() => {
        trace.push('dataHold.take');
        return Promise.resolve((): void => {
          trace.push('dataHold.release');
        });
      });
    jest
      .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
      .mockImplementation((_workspaceId, _entryId, options) => {
        trace.push(`data.cleanup ${JSON.stringify(options)}`);
        return faults.has('cleanup')
          ? Promise.reject(failure('cleanup'))
          : Promise.resolve([]);
      });

    const capture = ArchiveCapture.captureWorkEntryArchivedContainer;
    jest
      .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
      .mockImplementation((options) => {
        trace.push(
          `archive.capture${
            options.lockAfterArchive === undefined
              ? ''
              : ` lockAfterArchive=${String(options.lockAfterArchive)}`
          }`,
        );
        return capture(options);
      });
    const ProviderState = await import('../archived-container-provider-state');
    const providerState = ProviderState.captureArchivedContainerProviderState;
    jest
      .spyOn(ProviderState, 'captureArchivedContainerProviderState')
      .mockImplementation((args) =>
        faults.has('capture')
          ? Promise.reject(failure('capture'))
          : providerState(args),
      );
    const DiskUsage = await import('../archived-container-disk-usage');
    jest
      .spyOn(DiskUsage, 'scheduleArchivedContainerDiskUsage')
      .mockImplementation(() => undefined);
    const cost = await import('../../cost-index/lifecycle');
    jest.spyOn(cost, 'prepareEntryCostArchive').mockResolvedValue(undefined);
    jest.spyOn(cost, 'finishEntryCostArchive').mockResolvedValue(undefined);
    jest.spyOn(cost, 'captureEntryCostArchive').mockResolvedValue(undefined);
    const io = await import('../../archive/desktop-archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/desktop-archive-io-engine');
    jest.spyOn(io, 'runArchiveIoRequest').mockImplementation((request) =>
      executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
    );

    jest
      .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
      .mockImplementation((_incarnation, options) => {
        trace.push(`ledger.archived ${JSON.stringify(options)}`);
        fail('ledger');
      });
    const LiveShare = await import('../../live-share/entry-removal');
    jest
      .spyOn(LiveShare, 'endLiveShareOfRemovedEntry')
      .mockImplementation((params) => {
        trace.push(`liveShare.end ${params.entryId ?? 'project'}`);
      });
    const Structure = jest.requireMock<{
      scheduleDesktopStructureChanged: (source: string) => void;
    }>('../../services/desktop-structure-signal');
    jest
      .spyOn(Structure, 'scheduleDesktopStructureChanged')
      .mockImplementation((source) => {
        trace.push(`structure.changed ${source}`);
        fail('structure');
      });
    jest
      .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
      .mockImplementation(() => {
        trace.push('standalone.removals');
        fail('standalone');
      });
    const Archived = await import('../archived-containers');
    jest
      .spyOn(Archived, 'broadcastArchivedContainersChanged')
      .mockImplementation(() => {
        trace.push('archived.broadcast');
        fail('broadcast');
      });

    jest
      .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
      .mockImplementation(
        async (_projectId, _worktreeId, createdAt, beforeDispose) => {
          trace.push(`browser.prepare ${String(createdAt)}`);
          await duringPrepare?.();
          const id = browserOperation;
          if (!id) return null;
          try {
            beforeDispose?.();
            trace.push('browser.disposeViews');
            beforeDispose?.();
          } catch (error) {
            trace.push(`browser.prepare aborts ${id}`);
            throw error;
          }
          return id;
        },
      );
    jest
      .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
      .mockImplementation((operationId) => {
        trace.push(`browser.abort ${String(operationId)}`);
        return faults.has('browserAbort')
          ? Promise.reject(failure('browserAbort'))
          : Promise.resolve();
      });
    jest
      .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
      .mockImplementation((_projectId, _worktreeId, kind, operationId) => {
        trace.push(`browser.commit ${String(kind)} ${String(operationId)}`);
        return faults.has('browserCommit')
          ? Promise.reject(failure('browserCommit'))
          : Promise.resolve(browserCleanupPending);
      });
    jest.spyOn(Watchers, 'getAppAdvisorWatcherService').mockReturnValue({
      cancelLocalScope: (): Promise<void> => {
        trace.push('watchers.cancelScope');
        return Promise.resolve();
      },
      releaseLocalScopeFence: (): Promise<void> => {
        trace.push('watchers.releaseFence');
        return Promise.resolve();
      },
      commitLocalScopeCancellation: (): Promise<void> => {
        trace.push('watchers.commitCancellation');
        return faults.has('watcherCommit')
          ? Promise.reject(failure('watcherCommit'))
          : Promise.resolve();
      },
    } as unknown as ReturnType<typeof Watchers.getAppAdvisorWatcherService>);
    const served = DESKTOP_WORK_ENTRY_HOST.delete.bind(DESKTOP_WORK_ENTRY_HOST);
    jest
      .spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete')
      .mockImplementation((workspaceId, entryId, options) => {
        trace.push(
          `host.delete lockAfterArchive=${String(options.lockAfterArchive)}`,
        );
        return served(workspaceId, entryId, {
          ...options,
          onArchiveCommitted: (): void => {
            trace.push('core.markPersisted');
            options.onArchiveCommitted();
          },
        }).catch((error: unknown) => {
          const { refusal, cause } = errorOf(error);
          trace.push(
            `host.error ${describeError(error)}${refusal === undefined ? '' : ` [${refusal}, from ${String(cause)}]`}`,
          );
          throw error;
        });
      });
    const Secrets = await import('../../agent-secrets/lifecycle');
    jest.spyOn(Secrets, 'revokeScopeChatSecrets').mockImplementation(() => {
      if (!daemonWiping) trace.push('secrets.revoke');
      return Promise.resolve();
    });
    const Logging = await import('../main-process-logging');
    jest
      .spyOn(Logging, 'logMainProcessError')
      .mockImplementation((message, error) => {
        trace.push(`log.error ${message}: ${describeError(error)}`);
      });
    jest
      .spyOn(Logging, 'logMainProcessWarn')
      .mockImplementation((message, context) => {
        trace.push(
          `log.warn ${message}${context === undefined ? '' : `: ${describeError(context)}`}`,
        );
      });
  });
  afterEach(async () => {
    await chatFixture?.dispose();
    chatFixture = undefined;
  });

  async function setup(
    kind: 'cowork' | 'bot' | 'unregistered',
    route: ChatRoute,
  ): Promise<Workspace> {
    const ws = workspace(kind);
    await seed(ws, `${bytes(rows)}\n`);
    const routes = await import('../../canopy-runtime/daemon-chat-scope-route');
    if (route === 'in_process') {
      legacyW5StorageControls().setAgentHostInProcessForTest(true);
      const inProcess = routes.createChatScopeRoute({
        route: () => 'in_process',
      });
      jest.spyOn(routes, 'createChatScopeRoute').mockReturnValue(inProcess);
      const chats = createChatStateServiceFixture({
        ...(kind === 'bot' ? { canonicalPaths: true } : {}),
        scopeRoute: inProcess,
      });
      chatFixture = chats;
      await chats.createChat({ projectId: ws.id, worktreeId: 'a' });
      jest
        .spyOn(ChatState, 'getChatStateService')
        .mockReturnValue(chats.service);
      jest.spyOn(ChatQueue, 'getChatQueueService').mockReturnValue({
        beginWorktreeDeletion: () => ({
          commit: (): void => undefined,
          rollback: (): void => undefined,
        }),
        resetForTests: (): void => undefined,
      } as unknown as ReturnType<typeof ChatQueue.getChatQueueService>);
      return ws;
    }
    daemonRoute = true;
    queueAdmitted = false;
    jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('Main cannot open chat state');
    });
    const chats = createChatStateServiceFixture({
      daemonStorage: true,
      scopeRoute: routes.createChatScopeRoute({ route: () => 'in_process' }),
    });
    chatFixture = chats;
    await chats.createChat({ projectId: ws.id, worktreeId: 'a' });
    const { CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS: scopeDefinitions } =
      await import('@canopy/protocol/canopy-core');
    const fenceNotFound = scopeDefinitions[
      'core.chat.scope.deletion.complete'
    ].error.parse({
      kind: 'not_found',
      code: 'core.chat.scope.fenceNotFound',
      message: 'No such deletion fence is held.',
      retry: { kind: 'never' },
    });
    scopeDefinitions['core.chat.scope.deletion.abort'].error.parse(
      fenceNotFound,
    );
    const noFence = (): CanopyClientError =>
      markCanopyAnswer(new CanopyClientError(fenceNotFound));
    const ended = new Set<string>();
    let captures = 0;
    const daemon = routes.createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      daemon: async (name, params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        if (name === 'core.chat.scope.deletion.begin') {
          const fence = field(params, 'fence');
          trace.push(`daemon.begin ${fence}`);
          return { fenceId: fence, expiresAt: T1 } as never;
        }
        if (name === 'core.chat.scope.capture') {
          trace.push(`daemon.capture ${field(params, 'fenceId')}`);
          const scope = { projectId: ws.id, worktreeId: 'a' };
          await chats.repository.captureArchivedScope(
            scope,
            join(ws.root, 'archived-containers', 'a'),
            captures > 0,
            await chats.repository.scopeStorageMissing(scope),
            { check: () => {}, beforePublish: () => {}, checkCount: () => {} },
          );
          captures += 1;
          return {
            location: Reflect.get(params, 'destination'),
            capturedChatIds: ['chat-1'],
            capturedArchiveIds: [],
          } as never;
        }
        if (name === 'core.chat.scope.deletion.complete') {
          const fenceId = field(params, 'fenceId');
          const wipe = Reflect.get(params, 'wipe') === true;
          trace.push(`daemon.complete ${fenceId} wipe=${String(wipe)}`);
          if (wipe ? faults.has('wipe') : faults.has('serviceComplete')) {
            ended.add(fenceId);
            throw noFence();
          }
          if (wipe && faults.has('wipeRejected'))
            return { outcome: 'rejected', removedChatIds: [] } as never;
          if (wipe) {
            daemonWiping = true;
            try {
              await chats.service.deleteScope({
                projectId: ws.id,
                worktreeId: 'a',
              });
            } finally {
              daemonWiping = false;
            }
          }
          return {
            outcome: 'applied',
            removedChatIds: wipe ? ['chat-1'] : [],
          } as never;
        }
        if (name === 'core.chat.scope.deletion.abort') {
          const fenceId = field(params, 'fenceId');
          trace.push(`daemon.abort ${fenceId}`);
          if (ended.delete(fenceId)) throw noFence();
          return { released: true } as never;
        }
        throw new Error(`The trace daemon has no ${name}`);
      },
    });
    jest.spyOn(routes, 'createChatScopeRoute').mockReturnValue(daemon);
    return ws;
  }

  async function left(ws: Workspace): Promise<Record<string, unknown>> {
    const registry = await readFile(registryPath(ws), 'utf8').then(
      (text) =>
        z
          .object({
            entries: z.array(
              z.object({ id: z.string(), createdAt: z.string() }),
            ),
          })
          .parse(JSON.parse(text))
          .entries.map((row) => `${row.id}@${row.createdAt}`),
      () => 'missing',
    );
    const archive = await readFile(
      join(ws.root, 'archived-containers', 'a', 'container.json'),
      'utf8',
    ).then(
      (text) => {
        const manifest = z
          .object({ lockedAt: z.string().optional(), chatCount: z.number() })
          .parse(JSON.parse(text));
        return `${manifest.lockedAt === undefined ? 'unlocked' : 'locked'}, ${String(manifest.chatCount)} chat`;
      },
      () => 'none',
    );
    const chats = chatFixture;
    if (!daemonRoute || !chats) return { registry, archive };
    return {
      registry,
      archive,
      liveChat: !(await chats.repository.scopeStorageMissing({
        projectId: ws.id,
        worktreeId: 'a',
      })),
    };
  }

  const coreDelete = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.workEntry.delete':
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workEntry.delete': createWorkEntryLifecycleHandlers(
          DESKTOP_WORK_ENTRY_HOST,
        )['core.workEntry.delete'],
      },
      streams: {},
    },
  });
  function viaCore(
    ws: Workspace,
    lockAfterArchive?: boolean,
  ): Promise<unknown> {
    return coreDelete.instruction(
      'core.workEntry.delete',
      {
        workspaceId: ws.id,
        entryId: 'a',
        ...(lockAfterArchive === undefined ? {} : { lockAfterArchive }),
      },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'work-entry-delete-trace',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.workEntry.write'],
        },
        metadata: { idempotencyKey: randomUUID() },
      },
    );
  }

  function portalHooks(
    refuse: { beforeTeardown?: number; confirm?: boolean } = {},
  ): {
    beforeTeardown: () => void;
    confirmBeforeCommit: () => Promise<void>;
    onArchiveCommitted: () => void;
  } {
    let checks = 0;
    return {
      beforeTeardown: (): void => {
        checks += 1;
        trace.push(`hook.beforeTeardown ${String(checks)}`);
        if (checks === refuse.beforeTeardown)
          throw new Error('The pairing was revoked.');
      },
      confirmBeforeCommit: (): Promise<void> => {
        trace.push('hook.confirmBeforeCommit');
        return refuse.confirm === true
          ? Promise.reject(new Error('The server did not confirm the pairing.'))
          : Promise.resolve();
      },
      onArchiveCommitted: (): void => {
        trace.push('hook.onArchiveCommitted');
      },
    };
  }

  const PREFLIGHT = [
    'registry.read strict',
    'sessions.assertRemovable',
    'retention.read',
    'queue.assertDeletable',
  ];
  const PREPARE = [`browser.prepare ${T0}`, 'browser.disposeViews'];
  const AT_LOCK = [
    'registry.read strict',
    'sessions.assertRemovable',
    'queue.begin',
    'sessions.destroy',
  ];
  const cleanup = (archivedChatsWiped: boolean): string =>
    `data.cleanup ${JSON.stringify({
      chatSearchDisposition: 'container-archived',
      deferLocalWatcherCancellationCommit: true,
      worktreeDataHoldHeld: true,
      archivedChatsWiped,
      modeWriteHoldHeld: true,
    })}`;
  const REMOVAL = (archivedChatsWiped: boolean): string[] => [
    'modeHold.discard',
    'telemetry.drain',
    'dataHold.take',
    cleanup(archivedChatsWiped),
    'registry.removeRow a',
    'dataHold.release',
    'modeHold.release',
  ];
  const PARTICIPANTS = [
    'queue.commit',
    'ledger.archived {"retained":true}',
    'liveShare.end a',
    'structure.changed structural.work-entry-delete',
    'standalone.removals',
    'archived.broadcast',
    'browser.commit owner_removed browser-op',
    'watchers.commitCancellation',
  ];
  const ABORTED = [
    'registry.exists true',
    'registry.read strict',
    'browser.abort browser-op',
    'watchers.releaseFence',
  ];
  function committed(
    route: ChatRoute,
    capture: string,
    mark = 'core.markPersisted',
  ): string[] {
    return route === 'in_process'
      ? [
          ...PREFLIGHT,
          'chats.lifecycle.enter',
          ...PREPARE,
          ...AT_LOCK,
          'chats.scopeDeletion.enter',
          'modeHold.suspend',
          'chats.publish.enter',
          capture,
          'watchers.cancelScope',
          mark,
          'chats.publish.exit wiped=false',
          ...REMOVAL(false),
          'chats.scopeDeletion.exit',
          ...PARTICIPANTS,
          'chats.lifecycle.exit',
        ]
      : [
          ...PREFLIGHT,
          'chats.lifecycle.enter',
          'daemon.begin service',
          ...PREPARE,
          ...AT_LOCK,
          'chats.scopeDeletion.enter',
          'modeHold.suspend',
          'chats.publish.enter',
          'daemon.begin storage',
          capture,
          'watchers.cancelScope',
          'daemon.capture storage',
          mark,
          'daemon.complete storage wipe=true',
          'secrets.revoke',
          'chats.publish.exit wiped=true',
          ...REMOVAL(true),
          'chats.scopeDeletion.exit',
          ...PARTICIPANTS,
          'daemon.complete service wipe=false',
          'chats.lifecycle.exit',
        ];
  }
  const KEPT = [`a@${T0}`, `b@${T0}`];
  const REMOVED = [`b@${T0}`];
  const DONE: Outcome = { result: { browserCleanupPending: false } };
  const INTERNAL: Outcome = {
    error: {
      class: 'CanopyOperationError',
      message: 'The operation failed.',
      kind: 'internal',
    },
  };
  const refused = (message: string, name = 'Error'): Outcome => ({
    error: { class: name, message },
  });

  test.each<[string, ChatRoute, boolean | undefined, string, string]>([
    ['delete', 'in_process', undefined, 'archive.capture', 'unlocked, 1 chat'],
    [
      'archive',
      'in_process',
      true,
      'archive.capture lockAfterArchive=true',
      'locked, 1 chat',
    ],
    ['delete', 'daemon', undefined, 'archive.capture', 'unlocked, 1 chat'],
    [
      'archive',
      'daemon',
      true,
      'archive.capture lockAfterArchive=true',
      'locked, 1 chat',
    ],
  ])(
    'manual %s on the %s chat route',
    async (_name, route, lockAfterArchive, capture, archive) => {
      const ws = await setup('cowork', route);
      expect(await outcome(viaCore(ws, lockAfterArchive))).toEqual(DONE);
      expect(trace).toEqual([
        `host.delete lockAfterArchive=${String(lockAfterArchive === true)}`,
        ...committed(route, capture),
      ]);
      expect(await left(ws)).toEqual(
        route === 'in_process'
          ? { registry: REMOVED, archive }
          : {
              registry: REMOVED,
              archive,
              liveChat: false,
            },
      );
    },
  );

  test("a Bot's entry skips the standalone chat removal", async () => {
    const ws = await setup('bot', 'in_process');
    expect(await outcome(viaCore(ws))).toEqual(DONE);
    expect(trace).toEqual([
      'host.delete lockAfterArchive=false',
      ...committed('in_process', 'archive.capture').filter(
        (step) => step !== 'standalone.removals',
      ),
    ]);
    expect(await left(ws)).toEqual({
      registry: REMOVED,
      archive: 'unlocked, 1 chat',
    });
  });

  test.each([true, false])(
    'answers browserCleanupPending %s from the browser commit',
    async (pending) => {
      browserCleanupPending = pending;
      const ws = await setup('cowork', 'in_process');
      expect(await outcome(viaCore(ws))).toEqual({
        result: { browserCleanupPending: pending },
      });
      expect(trace).toEqual([
        'host.delete lockAfterArchive=false',
        ...committed('in_process', 'archive.capture'),
      ]);
    },
  );

  test('an entry with no browser task commits a null browser operation', async () => {
    browserOperation = null;
    const ws = await setup('cowork', 'in_process');
    expect(await outcome(viaCore(ws))).toEqual(DONE);
    expect(trace).toEqual([
      'host.delete lockAfterArchive=false',
      ...committed('in_process', 'archive.capture')
        .filter((step) => step !== 'browser.disposeViews')
        .map((step) =>
          step === 'browser.commit owner_removed browser-op'
            ? 'browser.commit owner_removed null'
            : step,
        ),
    ]);
  });

  test('an entry with no browser task refused at the lock aborts nothing but releases the fence', async () => {
    browserOperation = null;
    activeWorkAtCheck = 2;
    const ws = await setup('cowork', 'in_process');
    expect(
      await outcome(deleteWorkEntry({ workspaceId: ws.id, entryId: 'a' })),
    ).toEqual(refused(BACKGROUND_WORK_REMOVAL_REFUSAL, 'LiveDelegationsError'));
    expect(trace).toEqual([
      ...PREFLIGHT,
      'chats.lifecycle.enter',
      `browser.prepare ${T0}`,
      'registry.read strict',
      'sessions.assertRemovable',
      'registry.exists true',
      'registry.read strict',
      'watchers.releaseFence',
      'chats.lifecycle.exit',
    ]);
  });

  test.each<[ChatRoute]>([['in_process'], ['daemon']])(
    'runs the Portal hooks at their points on the %s chat route',
    async (route) => {
      const ws = await setup('cowork', route);
      expect(
        await outcome(
          deleteWorkEntry({
            workspaceId: ws.id,
            entryId: 'a',
            ...portalHooks(),
          }),
        ),
      ).toEqual(DONE);
      const steps = committed(
        route,
        'archive.capture',
        'hook.onArchiveCommitted',
      );
      steps.splice(
        steps.indexOf('browser.disposeViews'),
        1,
        'hook.beforeTeardown 1',
        'browser.disposeViews',
        'hook.beforeTeardown 2',
      );
      steps.splice(
        steps.indexOf('sessions.assertRemovable', PREFLIGHT.length),
        0,
        'hook.beforeTeardown 3',
      );
      steps.splice(
        steps.indexOf('chats.publish.enter'),
        0,
        'hook.confirmBeforeCommit',
        'hook.beforeTeardown 4',
      );
      expect(trace).toEqual(steps);
    },
  );

  const DISPOSE = [
    `browser.prepare ${T0}`,
    'hook.beforeTeardown 1',
    'browser.disposeViews',
    'hook.beforeTeardown 2',
  ];
  test.each<
    [string, { beforeTeardown?: number; confirm?: boolean }, string, string[]]
  >([
    [
      'beforeTeardown before the browser views close',
      { beforeTeardown: 1 },
      'The pairing was revoked.',
      [
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        `browser.prepare ${T0}`,
        'hook.beforeTeardown 1',
        'browser.prepare aborts browser-op',
        'watchers.releaseFence',
        'chats.lifecycle.exit',
      ],
    ],
    [
      'beforeTeardown as the browser service disposes the views',
      { beforeTeardown: 2 },
      'The pairing was revoked.',
      [
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...DISPOSE,
        'browser.prepare aborts browser-op',
        'watchers.releaseFence',
        'chats.lifecycle.exit',
      ],
    ],
    [
      'beforeTeardown at the archive lock',
      { beforeTeardown: 3 },
      'The pairing was revoked.',
      [
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...DISPOSE,
        'registry.read strict',
        'hook.beforeTeardown 3',
        ...ABORTED,
        'chats.lifecycle.exit',
      ],
    ],
    [
      'beforeTeardown before the capture',
      { beforeTeardown: 4 },
      'The pairing was revoked.',
      [
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...DISPOSE,
        'registry.read strict',
        'hook.beforeTeardown 3',
        'sessions.assertRemovable',
        'queue.begin',
        'sessions.destroy',
        'chats.scopeDeletion.enter',
        'modeHold.suspend',
        'hook.confirmBeforeCommit',
        'hook.beforeTeardown 4',
        'modeHold.release',
        'queue.rollback {"sessionsDestroyed":true}',
        ...ABORTED,
        'chats.lifecycle.exit',
      ],
    ],
    [
      'confirmBeforeCommit',
      { confirm: true },
      'The server did not confirm the pairing.',
      [
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...DISPOSE,
        'registry.read strict',
        'hook.beforeTeardown 3',
        'sessions.assertRemovable',
        'queue.begin',
        'sessions.destroy',
        'chats.scopeDeletion.enter',
        'modeHold.suspend',
        'hook.confirmBeforeCommit',
        'modeHold.release',
        'queue.rollback {"sessionsDestroyed":true}',
        ...ABORTED,
        'chats.lifecycle.exit',
      ],
    ],
  ])(
    'a Portal refusal by %s writes nothing',
    async (_name, refuse, message, steps) => {
      const ws = await setup('cowork', 'in_process');
      expect(
        await outcome(
          deleteWorkEntry({
            workspaceId: ws.id,
            entryId: 'a',
            ...portalHooks(refuse),
          }),
        ),
      ).toEqual(refused(message));
      expect(trace).toEqual(steps);
      expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
    },
  );

  const INCARNATION_CHANGED: Outcome = {
    error: {
      class: 'CanopyOperationError',
      message: 'The Work Entry changed before deletion.',
      kind: 'conflict',
      code: 'core.workEntry.incarnationChanged',
    },
  };
  test.each<[string, string[] | 'missing', string[]]>([
    [
      'replaced',
      [`a@${T1}`, `b@${T0}`],
      [
        'registry.exists true',
        'registry.read strict',
        'browser.commit owner_removed browser-op',
      ],
    ],
    [
      'removed',
      REMOVED,
      [
        'registry.exists true',
        'registry.read strict',
        'browser.commit owner_removed browser-op',
      ],
    ],
    ['gone with its registry', 'missing', ['registry.exists false']],
  ])(
    'an entry %s between the preflight and the archive lock is refused',
    async (change, registry, settlement) => {
      const ws = await setup('cowork', 'in_process');
      duringPrepare = async (): Promise<void> => {
        if (registry === 'missing') {
          await rm(registryPath(ws));
          return;
        }
        const next = `${registryPath(ws)}.next`;
        await writeFile(
          next,
          `${bytes(change === 'replaced' ? [{ ...rows[0], createdAt: T1 }, rows[1]] : [rows[1]])}\n`,
          'utf8',
        );
        await rename(next, registryPath(ws));
      };
      expect(await outcome(viaCore(ws))).toEqual(INCARNATION_CHANGED);
      expect(trace).toEqual([
        'host.delete lockAfterArchive=false',
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...PREPARE,
        'registry.read strict',
        ...settlement,
        'chats.lifecycle.exit',
        'host.error WorkEntryRemovalRefusedError: The Work Entry changed before deletion. [incarnationChanged, from Error]',
      ]);
      expect(await left(ws)).toEqual({ registry, archive: 'none' });
    },
  );

  test('active work found at the archive lock refuses before teardown', async () => {
    activeWorkAtCheck = 2;
    const ws = await setup('cowork', 'in_process');
    expect(await outcome(viaCore(ws))).toEqual({
      error: {
        class: 'CanopyOperationError',
        message: BACKGROUND_WORK_REMOVAL_REFUSAL,
        kind: 'failed_precondition',
        code: 'core.workEntry.activeWork',
      },
    });
    expect(trace).toEqual([
      'host.delete lockAfterArchive=false',
      ...PREFLIGHT,
      'chats.lifecycle.enter',
      ...PREPARE,
      'registry.read strict',
      'sessions.assertRemovable',
      ...ABORTED,
      'chats.lifecycle.exit',
      `host.error WorkEntryRemovalRefusedError: ${BACKGROUND_WORK_REMOVAL_REFUSAL} [activeWork, from LiveDelegationsError]`,
    ]);
    expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
  });

  const UNSERVED: Outcome = {
    error: {
      class: 'CanopyOperationError',
      message:
        'Removing these chats is not available from the background service yet.',
      kind: 'capability_unavailable',
    },
  };
  test('a scope no chat queue serves is refused before the browser retirement', async () => {
    const ws = await setup('unregistered', 'in_process');
    queueAdmitted = false;
    expect(
      await outcome(deleteWorkEntry({ workspaceId: ws.id, entryId: 'a' })),
    ).toEqual(UNSERVED);
    expect(trace).toEqual(PREFLIGHT);
    expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
  });

  test('a queue refusal at the archive lock rolls nothing back', async () => {
    const ws = await setup('unregistered', 'in_process');
    duringPrepare = (): Promise<void> => {
      queueAdmitted = false;
      return Promise.resolve();
    };
    expect(
      await outcome(deleteWorkEntry({ workspaceId: ws.id, entryId: 'a' })),
    ).toEqual(UNSERVED);
    expect(trace).toEqual([
      ...PREFLIGHT,
      'chats.lifecycle.enter',
      ...PREPARE,
      'registry.read strict',
      'sessions.assertRemovable',
      'queue.begin',
      ...ABORTED,
      'chats.lifecycle.exit',
    ]);
    expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
  });

  test('a retirement is single-use and bound to its entry', async () => {
    const ws = await setup('cowork', 'in_process');
    const [entry] = await CoworkWorkEntries.listWorkEntries(ws.id, {
      strictRead: true,
    });
    trace.length = 0;
    const invalid = refused(
      'Invalid or already consumed Work Entry retirement.',
    );
    expect(
      await outcome(
        deleteWorkEntry({
          workspaceId: ws.id,
          entryId: 'a',
          retirement: {
            workspaceId: ws.id,
            entryId: 'a',
            entry,
            retentionDays: 7,
          },
        }),
      ),
    ).toEqual(invalid);
    expect(trace).toEqual([]);
    const { withWorkEntryDeletionRetirement } =
      await import('../work-entry-delete');
    const runs = await withWorkEntryDeletionRetirement(
      { workspaceId: ws.id, entryId: 'a' },
      async (retirement) => {
        if (!retirement) throw new Error('Expected a retirement');
        const other = await outcome(
          deleteWorkEntry({ workspaceId: ws.id, entryId: 'b', retirement }),
        );
        const first = await outcome(
          deleteWorkEntry({ workspaceId: ws.id, entryId: 'a', retirement }),
        );
        const again = await outcome(
          deleteWorkEntry({ workspaceId: ws.id, entryId: 'a', retirement }),
        );
        return { other, first, again };
      },
    );
    expect(runs).toEqual({ other: invalid, first: DONE, again: invalid });
    expect(trace).toEqual(
      committed('in_process', 'archive.capture').filter(
        (step) => step !== 'core.markPersisted',
      ),
    );
    expect(await left(ws)).toEqual({
      registry: REMOVED,
      archive: 'unlocked, 1 chat',
    });
  });

  const UNSETTLED =
    'log.warn Could not settle a failed Work Entry deletion.: string: "Error"';
  test.each<[string, Fault | undefined, string[]]>([
    [
      'capture and the retirement each release the watcher fence',
      undefined,
      ABORTED,
    ],
    [
      'a failed browser abort does not replace its error',
      'browserAbort',
      [...ABORTED.slice(0, -1), UNSETTLED, 'watchers.releaseFence'],
    ],
    [
      'a failed registry check does not replace its error',
      'registryExists',
      [UNSETTLED],
    ],
  ])(
    'a capture failure rolls back and keeps no archive: %s',
    async (_name, second, settlement) => {
      faults.add('capture');
      if (second) faults.add(second);
      const ws = await setup('cowork', 'in_process');
      expect(await outcome(viaCore(ws))).toEqual(INTERNAL);
      expect(trace).toEqual([
        'host.delete lockAfterArchive=false',
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...PREPARE,
        ...AT_LOCK,
        'chats.scopeDeletion.enter',
        'modeHold.suspend',
        'chats.publish.enter',
        'archive.capture',
        'watchers.cancelScope',
        'watchers.releaseFence',
        'modeHold.release',
        'queue.rollback {"sessionsDestroyed":true}',
        ...settlement,
        'chats.lifecycle.exit',
        'host.error Error: capture failed',
      ]);
      expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
    },
  );

  test('a failed browser abort still surfaces when the operation itself did not fail', async () => {
    faults.add('browserAbort');
    const ws = await setup('cowork', 'in_process');
    const { withWorkEntryDeletionRetirement } =
      await import('../work-entry-delete');
    expect(
      await outcome(
        withWorkEntryDeletionRetirement(
          { workspaceId: ws.id, entryId: 'a' },
          (): Promise<string> => Promise.resolve('kept'),
        ),
      ),
    ).toEqual(refused('browserAbort failed'));
    expect(trace).toEqual([
      ...PREFLIGHT,
      'chats.lifecycle.enter',
      ...PREPARE,
      ...ABORTED,
      'chats.lifecycle.exit',
    ]);
  });

  test.each<[Fault, string[]]>([
    [
      'cleanup',
      [
        'modeHold.discard',
        'telemetry.drain',
        'dataHold.take',
        cleanup(false),
        'dataHold.release',
        'modeHold.release',
      ],
    ],
    ['rowRemoval', REMOVAL(false)],
  ])(
    'a %s failure before the row is removed rolls back and keeps the archive',
    async (fault, removal) => {
      faults.add(fault);
      const ws = await setup('cowork', 'in_process');
      expect(await outcome(viaCore(ws))).toEqual(INTERNAL);
      expect(trace).toEqual([
        'host.delete lockAfterArchive=false',
        ...PREFLIGHT,
        'chats.lifecycle.enter',
        ...PREPARE,
        ...AT_LOCK,
        'chats.scopeDeletion.enter',
        'modeHold.suspend',
        'chats.publish.enter',
        'archive.capture',
        'watchers.cancelScope',
        'core.markPersisted',
        'chats.publish.exit wiped=false',
        ...removal,
        'queue.rollback {"sessionsDestroyed":true}',
        ...ABORTED,
        'chats.lifecycle.exit',
        `host.error Error: ${fault} failed`,
      ]);
      expect(await left(ws)).toEqual({
        registry: KEPT,
        archive: 'unlocked, 1 chat',
      });
    },
  );

  test.each<[Fault, string, string]>([
    [
      'scopeDeletionExit',
      'chats.scopeDeletion.exit',
      'Work Entry scope cleanup failed after removal',
    ],
    [
      'queueCommit',
      'queue.commit',
      'Could not settle the removed Work Entry queue',
    ],
    [
      'ledger',
      'ledger.archived {"retained":true}',
      'Could not notify Ledger of Work Entry removal',
    ],
    [
      'structure',
      'structure.changed structural.work-entry-delete',
      'Could not schedule the Work Entry removal sync',
    ],
    [
      'standalone',
      'standalone.removals',
      'Could not publish standalone chat removal',
    ],
    [
      'broadcast',
      'archived.broadcast',
      'Could not publish Archived list changes',
    ],
    [
      'browserCommit',
      'browser.commit owner_removed browser-op',
      'Work Entry browser retirement remains pending',
    ],
    [
      'watcherCommit',
      'watchers.commitCancellation',
      'Could not finish Work Entry watcher cancellation',
    ],
  ])(
    'after the row is removed, a %s failure is logged and the rest still run',
    async (fault, failedStep, message) => {
      faults.add(fault);
      const ws = await setup('cowork', 'in_process');
      expect(await outcome(viaCore(ws, true))).toEqual({
        result: { browserCleanupPending: fault === 'browserCommit' },
      });
      const steps = [
        'host.delete lockAfterArchive=true',
        ...committed('in_process', 'archive.capture lockAfterArchive=true'),
      ];
      steps.splice(
        steps.indexOf(failedStep) + 1,
        0,
        `log.error ${message}: Error: ${fault} failed`,
      );
      expect(trace).toEqual(steps);
      expect(await left(ws)).toEqual({
        registry: REMOVED,
        archive: 'locked, 1 chat',
      });
    },
  );

  const FENCE_NOT_FOUND =
    'CanopyOperationError(not_found core.chat.scope.fenceNotFound): No such deletion fence is held.';
  const STOPPED_AT_WIPE = [
    'host.delete lockAfterArchive=false',
    ...PREFLIGHT,
    'chats.lifecycle.enter',
    'daemon.begin service',
    ...PREPARE,
    ...AT_LOCK,
    'chats.scopeDeletion.enter',
    'modeHold.suspend',
    'chats.publish.enter',
    'daemon.begin storage',
    'archive.capture',
    'watchers.cancelScope',
    'daemon.capture storage',
    'core.markPersisted',
    'daemon.complete storage wipe=true',
    'daemon.abort storage',
    'modeHold.release',
    'queue.rollback {"sessionsDestroyed":true}',
    ...ABORTED,
    'daemon.abort service',
    'chats.lifecycle.exit',
  ];

  test('a failed daemon wipe keeps the row, the chats and the published archive; a retry removes them', async () => {
    faults.add('wipe');
    const ws = await setup('cowork', 'daemon');
    expect(await outcome(viaCore(ws))).toEqual({
      error: {
        class: 'CanopyOperationError',
        message: 'The operation returned an invalid error.',
        kind: 'internal',
      },
    });
    expect(trace).toEqual([
      ...STOPPED_AT_WIPE,
      `host.error ${FENCE_NOT_FOUND}`,
    ]);
    expect(await left(ws)).toEqual({
      registry: KEPT,
      archive: 'unlocked, 1 chat',
      liveChat: true,
    });
    trace.length = 0;
    faults.clear();
    expect(await outcome(viaCore(ws))).toEqual(DONE);
    expect(trace).toEqual([
      'host.delete lockAfterArchive=false',
      ...committed('daemon', 'archive.capture'),
    ]);
    expect(await left(ws)).toEqual({
      registry: REMOVED,
      archive: 'unlocked, 1 chat',
      liveChat: false,
    });
  });

  test('a daemon wipe it rejects is refused as protected through core.workEntry.delete', async () => {
    faults.add('wipeRejected');
    const ws = await setup('cowork', 'daemon');
    const protectedMessage = "A Bot's Primary chat cannot be deleted.";
    expect(await outcome(viaCore(ws))).toEqual({
      error: {
        class: 'CanopyOperationError',
        message: protectedMessage,
        kind: 'failed_precondition',
        code: 'core.workEntry.protected',
      },
    });
    expect(trace).toEqual([
      ...STOPPED_AT_WIPE,
      `host.error WorkEntryRemovalRefusedError: ${protectedMessage} [protected, from PrimaryChatProtectedError]`,
    ]);
    expect(await left(ws)).toEqual({
      registry: KEPT,
      archive: 'unlocked, 1 chat',
      liveChat: true,
    });
  });

  test("a daemon service fence that won't complete after the removal is logged, not thrown", async () => {
    faults.add('serviceComplete');
    const ws = await setup('cowork', 'daemon');
    expect(await outcome(viaCore(ws))).toEqual(DONE);
    const steps = [
      'host.delete lockAfterArchive=false',
      ...committed('daemon', 'archive.capture'),
    ];
    steps.splice(
      steps.indexOf('daemon.complete service wipe=false') + 1,
      0,
      'daemon.abort service',
      `log.warn Ending the service fence after Work Entry removal failed: ${FENCE_NOT_FOUND}`,
    );
    expect(trace).toEqual(steps);
    expect(await left(ws)).toEqual({
      registry: REMOVED,
      archive: 'unlocked, 1 chat',
      liveChat: false,
    });
  });
});

describe('CAN-4727: work-entries:update through the desktop dispatcher', () => {
  describe('the work-entries:update channel', () => {
    let remoteWindow: jest.SpyInstance<boolean, [{ id: number }]>;
    beforeEach(() => {
      remoteWindow = jest
        .spyOn(BridgeWindow, 'isRemoteBridgeSender')
        .mockReturnValue(true);
    });
    afterEach(() => {
      remoteWindow.mockRestore();
    });
    function updateHandler(): (event: unknown, request: unknown) => unknown {
      const calls = jest.mocked(registerIpcHandler).mock.calls;
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const [channel, handler] = calls[index];
        if (channel === IPC_CHANNELS.workEntriesUpdate)
          return (event, request): unknown => {
            const result: unknown = Reflect.apply(handler, undefined, [
              event,
              request,
            ]);
            return result;
          };
      }
      throw new Error('No work-entries:update handler');
    }
    function update(request: CoworkWorkEntryUpdateRequest): Promise<unknown> {
      return Promise.resolve(updateHandler()({ sender: { id: 1 } }, request));
    }

    const rows = [
      { id: 'a', createdAt: T0, lastTouchedAt: T0 },
      { id: 'b', createdAt: T0 },
    ];
    const signals: string[] = [];
    let runtime: ReturnType<typeof createDesktopRuntime> | undefined;

    silenceDaemon();
    beforeEach(() => {
      signals.length = 0;
      jest
        .spyOn(StandaloneChatService, 'emitStandaloneWorkEntrySummary')
        .mockImplementation(() => {
          signals.push('summary');
        });
      jest.spyOn(TelemetrySync, 'getTelemetrySyncService').mockReturnValue({
        refreshWorktreeMetadata: (workspaceId: string, entryId: string) => {
          signals.push(`telemetry:${entryId}`);
          return workspaceId === 'reject-telemetry'
            ? Promise.reject(new Error('telemetry down'))
            : Promise.resolve();
        },
      } as unknown as ReturnType<typeof TelemetrySync.getTelemetrySyncService>);
      runtime = createDesktopRuntime();
      registerWorkEntryHandlers();
    });
    afterEach(async () => {
      await runtime?.shutdown();
      runtime = undefined;
    });

    test.each(['cowork', 'app-advisor', 'bot'] as const)(
      'renames, marks done, pins and clears a %s entry',
      async (kind) => {
        const ws = workspace(kind);
        await seed(ws, `${bytes(rows)}\n`);
        setClock(T1);
        await expect(
          update({
            projectId: ws.id,
            entryId: 'a',
            title: ' Renamed ',
            status: 'done',
          }),
        ).resolves.toBeUndefined();
        const renamed = {
          ...rows[0],
          lastTouchedAt: T1,
          hasUserChanges: true,
          title: 'Renamed',
          status: 'done',
        };
        expect(await raw(ws)).toBe(bytes([renamed, rows[1]]));
        setClock(T2);
        await update({ projectId: ws.id, entryId: 'a', pinned: true });
        expect(await raw(ws)).toBe(
          bytes([{ ...renamed, pinned: true }, rows[1]]),
        );
        await update({
          projectId: ws.id,
          entryId: 'a',
          title: '',
          status: 'active',
          pinned: false,
        });
        expect(await raw(ws)).toBe(
          bytes([
            { ...rows[0], lastTouchedAt: T2, hasUserChanges: true },
            rows[1],
          ]),
        );
        await update({ projectId: ws.id, entryId: 'b', title: null });
        expect(await raw(ws)).toBe(
          bytes([
            { ...rows[0], lastTouchedAt: T2, hasUserChanges: true },
            { ...rows[1], hasUserChanges: true, lastTouchedAt: T2 },
          ]),
        );
        const summary = kind === 'cowork' ? ['summary'] : [];
        expect(signals).toEqual([
          ...summary,
          'telemetry:a',
          ...summary,
          'telemetry:a',
          ...summary,
          'telemetry:a',
          ...summary,
          'telemetry:b',
        ]);
      },
    );

    test('an unknown entry or an empty patch writes nothing but still signals', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      await expect(
        update({ projectId: ws.id, entryId: 'missing', pinned: true }),
      ).resolves.toBeUndefined();
      await expect(
        update({ projectId: ws.id, entryId: 'a' }),
      ).resolves.toBeUndefined();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([
        'summary',
        'telemetry:missing',
        'summary',
        'telemetry:a',
      ]);
    });

    test('refuses everything the direct path refuses, writing and signalling nothing', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      expect(
        await rejection(update({ projectId: 'Bad Id', entryId: 'a' })),
      ).toBe('Invalid projectId: must be lowercase alphanumeric with hyphens');
      expect(
        await rejection(update({ projectId: ws.id, entryId: 'Bad Id' })),
      ).toBe('Invalid entryId: must be lowercase alphanumeric with hyphens');
      expect(
        await rejection(
          update({
            projectId: ws.id,
            entryId: 'a',
            status: 'archived' as 'done',
          }),
        ),
      ).toBe('Invalid work entry status archived');
      expect(
        await rejection(
          update({
            projectId: ws.id,
            entryId: 'a',
            pinned: 'yes' as unknown as boolean,
          }),
        ),
      ).toBe('Invalid work entry pinned state');
      const unregistered = `cowork-unregistered-${String(serial)}`;
      expect(
        await rejection(update({ projectId: unregistered, entryId: 'a' })),
      ).toBe(`Project ${unregistered} is not a cowork project`);
      const code = `code-${String(serial)}`;
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map([[code, 'single-repo']]),
        new Map([[code, null]]),
        { completeIndex: true },
      );
      expect(await rejection(update({ projectId: code, entryId: 'a' }))).toBe(
        `Project ${code} is not a cowork project`,
      );
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([]);
    });

    test('refuses a rename or a status change while the entry is being removed; a pin still lands', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      await WorkspaceTargetExclusion.withWorkspaceTargetArchiveDrain(
        ws.id,
        'a',
        async () => {
          expect(
            await rejection(
              update({ projectId: ws.id, entryId: 'a', title: 'Late' }),
            ),
          ).toBe(
            'This worktree is being archived. Retry after archiving finishes.',
          );
          await update({ projectId: ws.id, entryId: 'a', pinned: true });
        },
      );
      await WorkspaceTargetExclusion.withWorkspaceTargetAutoArchiveLease(
        ws.id,
        'b',
        async () => {
          expect(
            await rejection(
              update({ projectId: ws.id, entryId: 'b', status: 'done' }),
            ),
          ).toBe(
            'This workspace target is being automatically deleted. Retry after deletion finishes.',
          );
        },
      );
      expect(await raw(ws)).toBe(
        bytes([{ ...rows[0], hasUserChanges: true, pinned: true }, rows[1]]),
      );
      expect(signals).toEqual(['summary', 'telemetry:a']);
    });

    const WRITER: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'work-entry-update-test',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.workEntry.write'],
    };
    function dispatch(
      params: Record<string, unknown>,
      options: { caller?: CanopyCallerDescriptor; key?: string } = {},
    ): Promise<unknown> {
      return getActiveDesktopRuntime().instruction(
        'core.workEntry.update',
        params as CoreWorkEntryUpdateParams,
        {
          caller: options.caller ?? WRITER,
          metadata: { idempotencyKey: options.key ?? randomUUID() },
        },
      );
    }
    async function typed(
      promise: Promise<unknown>,
    ): Promise<{ kind: string; code: string | undefined; retry: unknown }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { kind, code, retry } = error.payload;
        return { kind, code, retry };
      }
      throw new Error('Expected a typed refusal');
    }

    test('serves the channel through core.workEntry.update', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'update');
      await expect(
        update({ projectId: ws.id, entryId: 'a', title: 'Renamed' }),
      ).resolves.toBeUndefined();
      expect(served.mock.calls.map((call) => call.slice(0, 3))).toEqual([
        [ws.id, 'a', { title: 'Renamed' }],
      ]);
      expect(served.mock.calls[0]?.[3]?.signal).toBeInstanceOf(AbortSignal);
      expect(mockDaemonConnect).not.toHaveBeenCalled();
    });

    test('answers whether it wrote the row', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'a', pinned: true }),
      ).resolves.toEqual({ updated: true });
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'missing', pinned: true }),
      ).resolves.toEqual({ updated: false });
      await expect(
        dispatch({ workspaceId: ws.id, entryId: 'a' }),
      ).resolves.toEqual({ updated: false });
    });

    test('core refuses each bad field and workspace on its own, before the host', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'update');
      for (const params of [
        { workspaceId: 'Bad Id', entryId: 'a' },
        { workspaceId: ws.id, entryId: 'Bad Id' },
        { workspaceId: ws.id, entryId: 'a', status: 'archived' },
        { workspaceId: ws.id, entryId: 'a', pinned: 'yes' },
        { workspaceId: ws.id, entryId: 'a', hasUserChanges: true },
        { workspaceId: ws.id, entryId: 'a', title: 5 },
      ])
        expect((await typed(dispatch(params))).kind).toBe('invalid_argument');
      expect(served).not.toHaveBeenCalled();
      const unregistered = `cowork-unregistered-${String(serial)}`;
      expect(
        await typed(dispatch({ workspaceId: unregistered, entryId: 'a' })),
      ).toEqual({
        kind: 'unavailable',
        code: 'core.workEntry.workspaceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      const code = `code-${String(serial)}`;
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map([[code, 'single-repo']]),
        new Map([[code, null]]),
        { completeIndex: true },
      );
      expect(
        await typed(dispatch({ workspaceId: code, entryId: 'a' })),
      ).toEqual({
        kind: 'failed_precondition',
        code: 'core.workEntry.notWorkEntryWorkspace',
        retry: { kind: 'never' },
      });
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([]);
    });

    test('a removal in progress frees the key, and the same key runs once it ends', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const key = randomUUID();
      const params = { workspaceId: ws.id, entryId: 'a', status: 'done' };
      await WorkspaceTargetExclusion.withWorkspaceTargetArchiveDrain(
        ws.id,
        'a',
        async () => {
          expect(await typed(dispatch(params, { key }))).toEqual({
            kind: 'unavailable',
            code: 'core.workEntry.removalInProgress',
            retry: { kind: 'same_idempotency_key' },
          });
        },
      );
      await WorkspaceTargetExclusion.withWorkspaceTargetAutoArchiveLease(
        ws.id,
        'a',
        async () => {
          expect((await typed(dispatch(params, { key }))).code).toBe(
            'core.workEntry.removalInProgress',
          );
        },
      );
      await expect(dispatch(params, { key })).resolves.toEqual({
        updated: true,
      });
      expect(signals).toEqual(['summary', 'telemetry:a']);
    });

    test("any other failure is the key's outcome, and a replay signals nothing", async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const write = jest
        .spyOn(CoworkWorkEntries, 'updateWorkEntry')
        .mockRejectedValueOnce(new Error('registry write failed'));
      const failed = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await rejection(
            preserveRuntimeCauseError(
              dispatch(
                { workspaceId: ws.id, entryId: 'a', pinned: true },
                {
                  key: failed,
                },
              ),
            ),
          ),
        ).toBe('registry write failed');
      expect(write).toHaveBeenCalledTimes(1);
      const key = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(
          dispatch({ workspaceId: ws.id, entryId: 'a', pinned: true }, { key }),
        ).resolves.toEqual({ updated: true });
      expect(write).toHaveBeenCalledTimes(2);
      expect(signals).toEqual(['summary', 'telemetry:a']);
    });

    test('a telemetry failure never fails the call', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest.spyOn(TelemetrySync, 'getTelemetrySyncService').mockReturnValue({
        refreshWorktreeMetadata: () => Promise.reject(new Error('offline')),
      } as unknown as ReturnType<typeof TelemetrySync.getTelemetrySyncService>);
      await expect(
        update({ projectId: ws.id, entryId: 'a', title: 'Renamed' }),
      ).resolves.toBeUndefined();
    });

    test('a workspace retired while the call ran answers workspaceNotFound', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      jest
        .spyOn(CoworkWorkEntries, 'updateWorkEntry')
        .mockRejectedValueOnce(new Error('registry retired'));
      jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'isRetired').mockResolvedValue(true);
      expect(
        await typed(
          dispatch({ workspaceId: ws.id, entryId: 'a', pinned: true }),
        ),
      ).toEqual({
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
        retry: { kind: 'never' },
      });
    });

    test.each<[string, CanopyCallerDescriptor]>([
      [
        'a Remote Control (portal) caller',
        createRemoteControlCaller({ sessionId: 'session-1' }, [
          'core.worktree.read',
        ]),
      ],
      [
        'an agent action (mcp) caller',
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'agent-action:chat-1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'mcp',
          grants: ['core.workspace.read', 'core.worktree.read'],
        },
      ],
      [
        'a window',
        {
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'renderer-main',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.workspace.read', 'core.worktree.read'],
        },
      ],
    ])('refuses %s at the dispatcher', async (_name, caller) => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const served = jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'update');
      expect(
        (
          await typed(
            dispatch(
              { workspaceId: ws.id, entryId: 'a', title: 'X' },
              { caller },
            ),
          )
        ).kind,
      ).toBe('permission_denied');
      expect(served).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([]);
    });
  });
});

describe("core-daemon's update deadline guard (CAN-9912 L6 W5)", () => {
  test('refuses past the absolute deadline even while the signal is live', () => {
    const live = new AbortController().signal;
    const at = Date.parse('2026-12-17T04:00:00.000Z');
    const deadlineAt = new Date(at).toISOString();
    const refused = (
      call: Parameters<typeof assertWorkEntryUpdateInTime>[0],
      now: number,
    ): unknown => {
      try {
        assertWorkEntryUpdateInTime(call, now);
      } catch (error) {
        return error instanceof CanopyOperationError && error.payload.kind;
      }
      return 'allowed';
    };
    expect(refused({ signal: live, deadlineAt }, at - 1)).toBe('allowed');
    expect(refused({ signal: live, deadlineAt }, at)).toBe('deadline_exceeded');
    expect(refused({ signal: live, deadlineAt }, at + 5_000)).toBe(
      'deadline_exceeded',
    );
    const aborted = new AbortController();
    aborted.abort('deadline');
    expect(refused({ signal: aborted.signal, deadlineAt }, at - 1)).toBe(
      'deadline_exceeded',
    );
    expect(refused({ signal: live }, at + 5_000)).toBe('allowed');
  });
});

describe("a local window's Work Entry update on core-daemon (CAN-9912 L6 W5)", () => {
  const platform = jest.requireMock<{
    hostPlatformOperatingSystem: jest.Mock<string, []>;
  }>('@canopy/core-platform');
  function update(request: CoworkWorkEntryUpdateRequest): Promise<unknown> {
    const calls = jest.mocked(registerIpcHandler).mock.calls;
    for (let index = calls.length - 1; index >= 0; index -= 1) {
      const [channel, handler] = calls[index];
      if (channel === IPC_CHANNELS.workEntriesUpdate)
        return Promise.resolve(
          Reflect.apply(handler, undefined, [{ sender: { id: 1 } }, request]),
        );
    }
    throw new Error('No work-entries:update handler');
  }
  const rows = [
    { id: 'a', createdAt: T0, lastTouchedAt: T0 },
    { id: 'b', createdAt: T0 },
  ];
  const answers: (() => Promise<unknown>)[] = [];
  const instruction = jest.fn<
    Promise<unknown>,
    [string, Record<string, unknown>, { metadata: { idempotencyKey: string } }]
  >(() =>
    (
      answers.shift() ??
      ((): Promise<never> => Promise.reject(new Error('No answer')))
    )(),
  );
  let offered = true;
  let updateRevision: number | undefined = 2;
  const session = jest.fn(() =>
    Promise.resolve({
      instruction,
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          offered && kind === 'operations' && name === 'core.workEntry.update',
        schemaRevisions: new Map(
          updateRevision === undefined
            ? []
            : [['core.workEntry.update', updateRevision]],
        ),
      },
    } as unknown as DaemonWorktreeSettingsClient),
  );
  const signals: string[] = [];
  const groupSignals: string[] = [];
  const restores: (() => void)[] = [];
  let pairedWindow: jest.SpyInstance<boolean, [{ id: number }]>;
  let runtime: ReturnType<typeof createDesktopRuntime> | undefined;
  let dispatched: jest.SpyInstance;

  silenceDaemon();
  const platforms = ['darwin', 'linux', 'win32'] as const;
  describe.each(platforms)('on %s', (operatingSystem) => {
    beforeEach(() => {
      platform.hostPlatformOperatingSystem.mockReturnValue(operatingSystem);
      pairedWindow = jest
        .spyOn(BridgeWindow, 'isRemoteBridgeSender')
        .mockReturnValue(false);
      offered = true;
      updateRevision = 2;
      answers.length = 0;
      instruction.mockClear();
      session.mockClear();
      signals.length = 0;
      groupSignals.length = 0;
      jest
        .spyOn(StandaloneChatService, 'emitStandaloneWorkEntrySummary')
        .mockImplementation(() => {
          signals.push('summary');
        });
      jest.spyOn(TelemetrySync, 'getTelemetrySyncService').mockReturnValue({
        refreshWorktreeMetadata: (_workspaceId: string, entryId: string) => {
          signals.push(`telemetry:${entryId}`);
          return Promise.resolve();
        },
      } as unknown as ReturnType<typeof TelemetrySync.getTelemetrySyncService>);
      runtime = createDesktopRuntime();
      dispatched = jest.spyOn(runtime, 'instruction');
      registerWorkEntryHandlers();
      restores.push(
        SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
          groupSignals.push(id),
        ),
        registerDaemonWorktreeSettingsRoute(
          createDaemonWorktreeSettingsRoute({
            platform: operatingSystem,
            session,
            unreachableReason: daemonUnreachableReason,
            readWorktreeRevision: () => Promise.resolve(null),
          }),
        ),
      );
    });
    afterEach(async () => {
      for (const restore of restores.splice(0)) restore();
      pairedWindow.mockRestore();
      platform.hostPlatformOperatingSystem.mockImplementation(
        jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
          .hostPlatformOperatingSystem,
      );
      await runtime?.shutdown();
      runtime = undefined;
    });
    async function payload(promise: Promise<unknown>): Promise<unknown> {
      try {
        await promise;
      } catch (error) {
        if (error instanceof CanopyOperationError) return error.payload;
        throw error;
      }
      throw new Error('Expected a typed refusal');
    }

    test('sends a pin once with a fresh key, runs nothing in process, and refreshes after the answer', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      answers.push(
        () => Promise.resolve({ updated: true }),
        () => Promise.resolve({ updated: true }),
      );
      await expect(
        update({ projectId: ws.id, entryId: 'a', pinned: true }),
      ).resolves.toBeUndefined();
      await update({ projectId: ws.id, entryId: 'a', pinned: false });
      expect(
        instruction.mock.calls.map(([name, params]) => [name, params]),
      ).toEqual([
        [
          'core.workEntry.update',
          { workspaceId: ws.id, entryId: 'a', pinned: true },
        ],
        [
          'core.workEntry.update',
          { workspaceId: ws.id, entryId: 'a', pinned: false },
        ],
      ]);
      const keys = instruction.mock.calls.map(
        ([, , call]) => call.metadata.idempotencyKey,
      );
      expect(keys).toEqual([
        expect.stringMatching(UUID),
        expect.stringMatching(UUID),
      ]);
      expect(new Set(keys).size).toBe(2);
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(groupSignals).toEqual([ws.id, ws.id]);
      expect(signals).toEqual([
        'summary',
        'telemetry:a',
        'summary',
        'telemetry:a',
      ]);
    });

    test('a pin the daemon did not write refreshes no groups but still signals', async () => {
      const ws = workspace('bot');
      answers.push(() => Promise.resolve({ updated: false }));
      await update({ projectId: ws.id, entryId: 'missing', pinned: true });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(dispatched).not.toHaveBeenCalled();
      expect(groupSignals).toEqual([]);
      expect(signals).toEqual(['telemetry:missing']);
    });

    test('holds both removal guards across each title or status send and refreshes only after the answer', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const { isArchivedWorkspaceOperationLockHeld } =
        await import('../archived-containers');
      const observed: boolean[][] = [];
      const refreshCounts: number[] = [];
      const target = { workspaceId: ws.id, entryId: 'a' };
      const patches = [
        { title: 'T', pinned: true },
        { status: 'done' },
        { title: null, status: 'active', pinned: false },
      ] as const;
      for (const patch of patches) {
        answers.push(async () => {
          await Promise.resolve();
          refreshCounts.push(signals.length);
          observed.push([
            WorkspaceTargetExclusion.isWorkspaceTargetRuntimeStartReserved(
              ws.id,
              'a',
            ),
            isArchivedWorkspaceOperationLockHeld(ws.id),
          ]);
          return { updated: true };
        });
        await update({ projectId: ws.id, entryId: 'a', ...patch });
        expect(
          WorkspaceTargetExclusion.isWorkspaceTargetRuntimeStartReserved(
            ws.id,
            'a',
          ),
        ).toBe(false);
      }
      expect(refreshCounts).toEqual([0, 2, 4]);
      expect(observed).toEqual(patches.map(() => [true, true]));
      expect(
        instruction.mock.calls.map(([name, params]) => [name, params]),
      ).toEqual(
        patches.map((patch) => [
          'core.workEntry.update',
          { ...target, ...patch },
        ]),
      );
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(groupSignals).toEqual(patches.map(() => ws.id));
      expect(signals).toEqual(
        patches.flatMap(() => ['summary', 'telemetry:a']),
      );
    });

    test('refuses activity during removal before sending, while a pin still lands', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const target = { projectId: ws.id, entryId: 'a' };
      await WorkspaceTargetExclusion.withWorkspaceTargetArchiveDrain(
        ws.id,
        'a',
        async () => {
          await expect(
            update({ ...target, title: 'Late', pinned: true }),
          ).rejects.toThrow(
            'This worktree is being archived. Retry after archiving finishes.',
          );
          answers.push(() => Promise.resolve({ updated: true }));
          await update({ ...target, pinned: true });
        },
      );
      await WorkspaceTargetExclusion.withWorkspaceTargetAutoArchiveLease(
        ws.id,
        'a',
        async () => {
          await expect(update({ ...target, status: 'done' })).rejects.toThrow(
            'This workspace target is being automatically deleted. Retry after deletion finishes.',
          );
        },
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls[0]?.[1]).toEqual({
        workspaceId: ws.id,
        entryId: 'a',
        pinned: true,
      });
      expect(dispatched).not.toHaveBeenCalled();
      expect(signals).toEqual(['summary', 'telemetry:a']);
    });

    test('a paired remote window keeps the in-process dispatcher', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      pairedWindow.mockReturnValue(true);
      await update({ projectId: ws.id, entryId: 'b', pinned: true });
      expect(instruction).not.toHaveBeenCalled();
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(await raw(ws)).toBe(
        bytes([rows[0], { ...rows[1], hasUserChanges: true, pinned: true }]),
      );
    });

    test('a daemon without update support refuses edits without a local write', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      offered = false;
      const patches: Array<
        Pick<CoworkWorkEntryUpdateRequest, 'title' | 'status' | 'pinned'>
      > = [{ pinned: true }, { title: 'T' }, { status: 'done' }];
      for (const patch of patches)
        expect(
          await payload(update({ projectId: ws.id, entryId: 'a', ...patch })),
        ).toMatchObject({ kind: 'capability_unavailable' });
      expect(instruction).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([]);
    });

    test('a pin-only daemon still takes a pin but refuses a title or status before sending', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      updateRevision = undefined;
      const patches: Array<
        Pick<CoworkWorkEntryUpdateRequest, 'title' | 'status' | 'pinned'>
      > = [{ title: 'T', pinned: true }, { status: 'done' }];
      for (const patch of patches)
        expect(
          await payload(update({ projectId: ws.id, entryId: 'a', ...patch })),
        ).toMatchObject({ kind: 'capability_unavailable' });
      expect(instruction).not.toHaveBeenCalled();
      answers.push(() => Promise.resolve({ updated: true }));
      await update({ projectId: ws.id, entryId: 'a', pinned: true });
      expect(instruction.mock.calls.map(([, params]) => params)).toEqual([
        { workspaceId: ws.id, entryId: 'a', pinned: true },
      ]);
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    });

    test('an unreachable daemon refuses the pin with the exact outage and writes nothing in process', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      session.mockImplementationOnce(() =>
        Promise.reject(
          markUnreachable(new Error('daemon down'), 'start_failed'),
        ),
      );
      expect(
        await payload(update({ projectId: ws.id, entryId: 'a', pinned: true })),
      ).toEqual(DAEMON_OUTAGE);
      expect(instruction).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      expect(signals).toEqual([]);
    });

    test('a lost answer is reported as one that may have saved, never resent or run in process, and refreshes as the registry settles', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const bounds = {
        ...WORK_ENTRY_UPDATE_SETTLE,
        pollsMs: [...WORK_ENTRY_UPDATE_SETTLE.pollsMs],
      };
      WORK_ENTRY_UPDATE_SETTLE.pollsMs = [200, 300, 400];
      const electron = jest.requireMock<{
        BrowserWindow: { getAllWindows: () => unknown[] };
      }>('electron');
      const rendererSend = jest.fn();
      const windows = jest
        .spyOn(electron.BrowserWindow, 'getAllWindows')
        .mockReturnValue([
          {
            isDestroyed: (): boolean => false,
            webContents: { id: 7, send: rendererSend },
          },
        ]);
      try {
        answers.push(() => Promise.reject(new Error('connection lost')));
        expect(
          await payload(
            update({ projectId: ws.id, entryId: 'a', pinned: true }),
          ),
        ).toMatchObject({ kind: 'unavailable' });
        const [[, , call]] = instruction.mock.calls;
        expect(
          Date.parse(
            (call.metadata as { deadlineAt?: string }).deadlineAt ?? '',
          ),
        ).toBeGreaterThan(Date.now());
        expect(dispatched).not.toHaveBeenCalled();
        expect(signals).toEqual([]);
        expect(groupSignals).toEqual([ws.id]);
        expect(listChanged).toEqual([ws.id]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await seed(
          ws,
          bytes([{ ...rows[0], hasUserChanges: true, pinned: true }, rows[1]]),
        );
        for (let tick = 0; tick < 300 && listChanged.length < 3; tick += 1)
          await new Promise((resolve) => setTimeout(resolve, 5));
        expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
        expect(rendererSend.mock.calls).toEqual(
          Array.from({ length: 3 }, () => [
            IPC_CHANNELS.standaloneChatMetaUpdated,
            { projectId: ws.id },
          ]),
        );
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(dispatched).not.toHaveBeenCalled();
      } finally {
        windows.mockRestore();
        Object.assign(WORK_ENTRY_UPDATE_SETTLE, bounds);
      }
    });

    test('a refusal the daemon gave before deciding is neither polled nor run in process', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      answers.push(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            message: 'The workspace cannot accept this update.',
            retry: { kind: 'never' },
          }),
        ),
      );
      expect(
        await payload(update({ projectId: ws.id, entryId: 'a', pinned: true })),
      ).toMatchObject({ kind: 'failed_precondition' });
      expect(groupSignals).toEqual([]);
      expect(listChanged).toEqual([]);
      expect(dispatched).not.toHaveBeenCalled();
    });

    test('a pin from a bridge torn down after the call was queued keeps the in-process dispatcher', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const gone = jest
        .spyOn(BridgeWindow, 'listGoneRemoteBridgeIds')
        .mockReturnValue([1]);
      try {
        await update({ projectId: ws.id, entryId: 'a', pinned: true });
      } finally {
        gone.mockRestore();
      }
      expect(instruction).not.toHaveBeenCalled();
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(await raw(ws)).toBe(
        bytes([{ ...rows[0], hasUserChanges: true, pinned: true }, rows[1]]),
      );
    });

    test('a daemon refusal keeps its payload and nothing runs in process', async () => {
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const refused = {
        kind: 'failed_precondition',
        code: 'core.workEntry.notWorkEntryWorkspace',
        message: 'Project is not a cowork project',
        retry: { kind: 'never' },
      } as const;
      answers.push(() => Promise.reject(new CanopyOperationError(refused)));
      expect(
        await payload(update({ projectId: ws.id, entryId: 'a', pinned: true })),
      ).toMatchObject(refused);
      expect(dispatched).not.toHaveBeenCalled();
      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    });
  });
});

describe('work-entries:list rows on core-daemon (CAN-9912 L6 W5)', () => {
  const platform = jest.requireMock<{
    hostPlatformOperatingSystem: jest.Mock<string, []>;
  }>('@canopy/core-platform');
  const summarized = (id: string): object => ({
    id,
    createdAt: T0,
    title: `Entry ${id}`,
    summary: MISSING_SUMMARY,
  });
  function list(projectId: string): Promise<{ entries: { id: string }[] }> {
    const calls = jest.mocked(registerIpcHandler).mock.calls;
    for (let index = calls.length - 1; index >= 0; index -= 1) {
      const [channel, handler] = calls[index];
      if (channel === IPC_CHANNELS.workEntriesList) {
        const result: unknown = Reflect.apply(handler, undefined, [
          { sender: { id: 1 } },
          { projectId },
        ]);
        return Promise.resolve(result) as Promise<{
          entries: { id: string }[];
        }>;
      }
    }
    throw new Error('No work-entries:list handler');
  }
  const ids = async (projectId: string): Promise<string[]> =>
    (await list(projectId)).entries.map(({ id }) => id);

  let pairedWindow: jest.SpyInstance<boolean, [{ id: number }]>;
  const spyDaemon = (): jest.SpiedFunction<
    typeof WorktreeAccess.onDaemonShared
  > => jest.spyOn(WorktreeAccess, 'onDaemonShared');
  let daemon: ReturnType<typeof spyDaemon>;
  const daemonAnswer = (entries: object[]): void => {
    daemon.mockResolvedValue({ entries, revision: 'r-daemon' });
  };
  beforeEach(() => {
    registerWorkEntryHandlers();
    pairedWindow = jest
      .spyOn(BridgeWindow, 'isRemoteBridgeSender')
      .mockReturnValue(false);
    daemon = spyDaemon().mockResolvedValue(null);
  });
  afterEach(() => {
    platform.hostPlatformOperatingSystem.mockImplementation(
      jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
        .hostPlatformOperatingSystem,
    );
  });

  describe.each(['darwin', 'win32'])('on %s', (operatingSystem) => {
    beforeEach(() => {
      platform.hostPlatformOperatingSystem.mockReturnValue(operatingSystem);
    });

    test("a local window projects the daemon's rows in its order", async () => {
      const ws = workspace('cowork');
      await seed(ws, bytes([summarized('a'), summarized('b')]));
      daemonAnswer([summarized('b'), summarized('a')]);
      expect(await ids(ws.id)).toEqual(['b', 'a']);
      expect(daemon).toHaveBeenCalledTimes(1);
      const [operation, send] = daemon.mock.calls[0] ?? [];
      expect(operation).toBe('core.workEntry.list');
      const query = jest.fn<
        Promise<null>,
        [
          string,
          unknown,
          { signal: AbortSignal; metadata: { deadlineAt: string } },
        ]
      >(() => Promise.resolve(null));
      if (typeof send !== 'function') throw new Error('No daemon send');
      await Promise.resolve(Reflect.apply(send, undefined, [{ query }]));
      expect(query).toHaveBeenCalledTimes(1);
      const [name, params, options] = query.mock.calls[0] ?? [];
      expect([name, params]).toEqual([
        'core.workEntry.list',
        { workspaceId: ws.id },
      ]);
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(Date.parse(options?.metadata.deadlineAt ?? '')).toBeGreaterThan(
        Date.now(),
      );
    });

    test("a summary backfill answers main's own read, never the daemon's rows", async () => {
      const ws = workspace('cowork');
      const a = { id: 'a', title: 'Kept', createdAt: T0 };
      await seed(ws, bytes([a]));
      daemonAnswer([a, { id: 'ghost', createdAt: T0 }]);
      expect(await ids(ws.id)).toEqual(['a']);
      expect(await raw(ws)).toBe(bytes([{ ...a, summary: MISSING_SUMMARY }]));
    });

    test.each([
      ['a paired remote window', 'paired'],
      ['a daemon that does not answer', 'null'],
      ['a daemon refusal', 'refused'],
      ['a daemon that misses the deadline', 'stalled'],
      ['a daemon query that misses the deadline', 'stalled-query'],
      ["rows main's codec rejects", 'invalid'],
    ])("%s keeps main's own read", async (_name, kind) => {
      const ws = workspace('cowork');
      await seed(ws, bytes([summarized('a'), summarized('b')]));
      if (kind === 'paired') {
        pairedWindow.mockReturnValue(true);
        daemonAnswer([summarized('b')]);
      }
      if (kind === 'refused')
        daemon.mockRejectedValue(new Error('permission_denied'));
      const deadline = WORK_ENTRY_LIST_DEADLINE.ms;
      if (kind === 'stalled') {
        WORK_ENTRY_LIST_DEADLINE.ms = 5;
        daemon.mockReturnValue(new Promise<never>(() => undefined));
      }
      const stalledQuery = jest.fn<
        Promise<never>,
        [string, unknown, { signal: AbortSignal }]
      >(() => new Promise<never>(() => undefined));
      if (kind === 'stalled-query') {
        WORK_ENTRY_LIST_DEADLINE.ms = 5;
        daemon.mockImplementation((_operation, send) =>
          Promise.resolve(
            Reflect.apply(send, undefined, [{ query: stalledQuery }]),
          ),
        );
      }
      if (kind === 'invalid')
        daemonAnswer([summarized('b'), { id: 'c', createdAt: T0, title: 42 }]);
      try {
        expect(await ids(ws.id)).toEqual(['a', 'b']);
      } finally {
        WORK_ENTRY_LIST_DEADLINE.ms = deadline;
      }
      if (kind === 'paired') expect(daemon).not.toHaveBeenCalled();
      if (kind === 'stalled-query')
        expect(
          stalledQuery.mock.calls.map(([, , { signal }]) => signal.aborted),
        ).toEqual([true]);
      expect(await raw(ws)).toBe(bytes([summarized('a'), summarized('b')]));
    });
  });
});

describe('CAN-4727: work-entries:reorder through the desktop dispatcher', () => {
  describe('the work-entries:reorder channel', () => {
    const platform = jest.requireMock<{
      hostPlatformOperatingSystem: jest.Mock<string, []>;
    }>('@canopy/core-platform');

    function reorderHandler(): (event: unknown, request: unknown) => unknown {
      const calls = jest.mocked(registerIpcHandler).mock.calls;
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const [channel, handler] = calls[index];
        if (channel === IPC_CHANNELS.workEntriesReorder)
          return (event, request): unknown => {
            const result: unknown = Reflect.apply(handler, undefined, [
              event,
              request,
            ]);
            return result;
          };
      }
      throw new Error('No work-entries:reorder handler');
    }
    function reorder(request: CoworkWorkEntryReorderRequest): Promise<unknown> {
      return Promise.resolve(reorderHandler()({ sender: { id: 1 } }, request));
    }

    async function present(path: string): Promise<boolean> {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    }

    const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    let runtime: ReturnType<typeof createDesktopRuntime> | undefined;

    silenceDaemon();
    beforeEach(() => {
      platform.hostPlatformOperatingSystem.mockReturnValue('darwin');
      runtime = createDesktopRuntime();
      registerWorkEntryHandlers();
    });
    afterEach(async () => {
      platform.hostPlatformOperatingSystem.mockImplementation(
        jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
          .hostPlatformOperatingSystem,
      );
      await runtime?.shutdown();
      runtime = undefined;
    });
    afterAll(() => {
      coworkMigrationMapTestExports.resetCache();
    });

    async function refusal(
      promise: unknown,
    ): Promise<{ kind: string; retry: unknown } | string> {
      try {
        await promise;
      } catch (error) {
        if (error instanceof CanopyOperationError)
          return { kind: error.payload.kind, retry: error.payload.retry };
        return error instanceof Error ? error.message : 'non-error rejection';
      }
      return 'resolved';
    }

    describe('refuses an entryIds list main cannot validate cheaply', () => {
      const invalid = { kind: 'invalid_argument', retry: { kind: 'never' } };

      test.each([
        [
          'a sparse list of a million ids',
          (): string[] => {
            const ids: string[] = [];
            ids.length = 1_000_000;
            ids[0] = 'a';
            ids[999_999] = 'b';
            return ids;
          },
        ],
        [
          'a dense list over the cap',
          (): string[] =>
            Array.from(
              { length: CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS + 1 },
              (_value, index) => `e${String(index)}`,
            ),
        ],
      ])('%s, before the dispatcher', async (_name, ids) => {
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        if (!runtime) throw new Error('No runtime');
        const dispatch = jest.spyOn(runtime, 'instruction');
        expect(
          await refusal(reorder({ projectId: ws.id, entryIds: ids() })),
        ).toEqual(invalid);
        expect(dispatch).not.toHaveBeenCalled();
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
        expect(listChanged).toEqual([]);
      });

      test('a value that is not a list, before the dispatcher', async () => {
        const ws = workspace('cowork');
        if (!runtime) throw new Error('No runtime');
        const dispatch = jest.spyOn(runtime, 'instruction');
        const handler = reorderHandler();
        expect(
          await refusal(
            handler({ sender: { id: 1 } }, { projectId: ws.id, entryIds: 'a' }),
          ),
        ).toEqual(invalid);
        expect(dispatch).not.toHaveBeenCalled();
      });
    });

    describe.each(['darwin', 'win32'])('on %s', (operatingSystem) => {
      let pairedWindow: jest.SpyInstance<boolean, [{ id: number }]>;
      beforeEach(() => {
        platform.hostPlatformOperatingSystem.mockReturnValue(operatingSystem);
        pairedWindow = jest
          .spyOn(BridgeWindow, 'isRemoteBridgeSender')
          .mockReturnValue(true);
      });
      afterEach(() => {
        pairedWindow.mockRestore();
      });

      test("a local window's reorder goes to core-daemon and, unreachable, refuses without writing in process (CAN-9912 L6 W5)", async () => {
        pairedWindow.mockReturnValue(false);
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        if (!runtime) throw new Error('No runtime');
        const dispatch = jest.spyOn(runtime, 'instruction');
        let outage: unknown;
        try {
          await reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] });
        } catch (error) {
          outage = error instanceof CanopyOperationError && error.payload;
        }
        expect(outage).toEqual({
          ...DAEMON_OUTAGE,
          details: { reason: 'host_unavailable', effects: 'none' },
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
        expect(listChanged).toEqual([]);
      });

      describe("a local window's reorder on a daemon session (CAN-9912 L6 W5)", () => {
        const answers: (() => Promise<unknown>)[] = [];
        const instruction = jest.fn<
          Promise<unknown>,
          [
            string,
            Record<string, unknown>,
            { metadata: { idempotencyKey: string } },
          ]
        >(() =>
          (
            answers.shift() ??
            ((): Promise<never> => Promise.reject(new Error('No answer')))
          )(),
        );
        const groupSignals: string[] = [];
        const restores: (() => void)[] = [];
        const session = jest.fn(() =>
          Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' && name === 'core.workEntry.reorder',
              schemaRevisions: new Map(),
            },
          } as unknown as DaemonWorktreeSettingsClient),
        );
        const settle = { ...WORK_ENTRY_REORDER_SETTLE };
        beforeEach(() => {
          pairedWindow.mockReturnValue(false);
          answers.length = 0;
          instruction.mockClear();
          session.mockClear();
          groupSignals.length = 0;
          WORK_ENTRY_REORDER_SETTLE.ms = 1;
          restores.push(
            SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
              groupSignals.push(id),
            ),
            registerDaemonWorktreeSettingsRoute(
              createDaemonWorktreeSettingsRoute({
                platform: operatingSystem === 'win32' ? 'win32' : 'darwin',
                session,
                unreachableReason: daemonUnreachableReason,
                readWorktreeRevision: () => Promise.resolve(null),
              }),
            ),
          );
        });
        afterEach(() => {
          for (const restore of restores.splice(0)) restore();
          Object.assign(WORK_ENTRY_REORDER_SETTLE, settle);
        });
        const keys = (): string[] =>
          instruction.mock.calls.map(
            ([, , call]) => call.metadata.idempotencyKey,
          );
        async function settled(): Promise<void> {
          for (let tick = 0; tick < 200 && listChanged.length === 0; tick += 1)
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        test('contacts the daemon and, when it fails to start, returns the exact outage and writes nothing', async () => {
          const ws = workspace('cowork');
          await seed(ws, `${bytes(rows)}\n`);
          session.mockImplementationOnce(() =>
            Promise.reject(
              markUnreachable(new Error('daemon down'), 'start_failed'),
            ),
          );
          let outage: unknown;
          try {
            await reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] });
          } catch (error) {
            outage = error instanceof CanopyOperationError && error.payload;
          }
          expect(session).toHaveBeenCalledTimes(1);
          expect(outage).toEqual(DAEMON_OUTAGE);
          expect(instruction).not.toHaveBeenCalled();
          expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
          expect(listChanged).toEqual([]);
        });

        test('sends once, runs nothing in process, and signals after the write', async () => {
          const ws = workspace('cowork');
          await seed(ws, `${bytes(rows)}\n`);
          if (!runtime) throw new Error('No runtime');
          const dispatch = jest.spyOn(runtime, 'instruction');
          answers.push(() =>
            Promise.resolve({ written: true, revision: 'r1' }),
          );
          await expect(
            reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] }),
          ).resolves.toBeUndefined();
          expect(
            instruction.mock.calls.map(([name, params]) => [name, params]),
          ).toEqual([
            [
              'core.workEntry.reorder',
              {
                workspaceId: ws.id,
                entryIds: ['c', 'a', 'b'],
                expectedRevision: workEntryRegistryRevision(rows),
              },
            ],
          ]);
          expect(keys()).toEqual([expect.stringMatching(UUID)]);
          expect(dispatch).not.toHaveBeenCalled();
          expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
          expect(listChanged).toEqual([ws.id]);
          expect(groupSignals).toEqual([ws.id]);
        });

        test('a Bot reorder that wrote nothing signals nothing', async () => {
          const ws = workspace('bot');
          answers.push(() =>
            Promise.resolve({ written: false, revision: null }),
          );
          await expect(
            reorder({ projectId: ws.id, entryIds: [] }),
          ).resolves.toBeUndefined();
          expect(instruction).toHaveBeenCalledTimes(1);
          expect(listChanged).toEqual([]);
          expect(groupSignals).toEqual([]);
        });

        const lost = (): Promise<never> =>
          Promise.reject(new Error('connection closed'));
        const typed =
          (
            kind: 'conflict' | 'unavailable',
            code: `core.${string}.${string}`,
          ): (() => Promise<never>) =>
          (): Promise<never> =>
            Promise.reject(
              new CanopyOperationError({
                kind,
                code,
                message: code,
                retry:
                  kind === 'conflict'
                    ? { kind: 'after_refresh', resource: 'core.workEntry' }
                    : { kind: 'same_idempotency_key' },
              }),
            );
        async function calls(count: number): Promise<void> {
          for (
            let tick = 0;
            tick < 200 && instruction.mock.calls.length < count;
            tick += 1
          )
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const params = (index: number): unknown =>
          instruction.mock.calls[index]?.[1];

        test.each([
          [
            'the first committed: the replay answers its outcome',
            (): Promise<unknown> =>
              Promise.resolve({ written: true, revision: 'r1' }),
          ],
          [
            'the first conflicted: the rerun refuses as well',
            typed('conflict', 'core.workEntry.revisionConflict'),
          ],
        ])(
          'a lost answer refreshes only once the same key settles (%s), and the next reorder waits',
          async (_name, outcome) => {
            const ws = workspace('cowork');
            await seed(ws, `${bytes(rows)}\n`);
            let answer: () => void = () => undefined;
            answers.push(
              lost,
              typed('unavailable', 'core.workEntry.requestInProgress'),
              () =>
                new Promise<void>((resolve) => {
                  answer = resolve;
                }).then(outcome),
              () => Promise.resolve({ written: true, revision: 'r2' }),
            );
            expect(
              await refusal(
                reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] }),
              ),
            ).toEqual({
              kind: 'unavailable',
              retry: { kind: 'after_refresh', resource: 'workspaces' },
            });
            expect(listChanged).toEqual([]);
            const next = reorder({
              projectId: ws.id,
              entryIds: ['b', 'a', 'c'],
            });
            await calls(3);
            expect(instruction).toHaveBeenCalledTimes(3);
            expect(listChanged).toEqual([]);
            answer();
            await settled();
            expect(listChanged[0]).toBe(ws.id);
            await expect(next).resolves.toBeUndefined();
            const expectedRevision = workEntryRegistryRevision(rows);
            for (const index of [0, 1, 2])
              expect(params(index)).toEqual({
                workspaceId: ws.id,
                entryIds: ['c', 'a', 'b'],
                expectedRevision,
              });
            expect(params(3)).toEqual({
              workspaceId: ws.id,
              entryIds: ['b', 'a', 'c'],
              expectedRevision,
            });
            const sent = keys();
            expect(new Set(sent.slice(0, 3)).size).toBe(1);
            expect(sent[3]).not.toBe(sent[0]);
            expect(listChanged).toEqual([ws.id, ws.id]);
            expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
          },
        );

        test('a final daemon answer to a resend ends the settle: one refresh, no more resends', async () => {
          const ws = workspace('cowork');
          await seed(ws, `${bytes(rows)}\n`);
          answers.push(lost, () =>
            Promise.reject(
              markCanopyAnswer(
                new CanopyClientError({
                  kind: 'internal',
                  message: 'The registry lock timed out.',
                  retry: { kind: 'never' },
                }),
              ),
            ),
          );
          expect(
            await refusal(
              reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] }),
            ),
          ).not.toBe('resolved');
          await settled();
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(instruction).toHaveBeenCalledTimes(2);
          expect(listChanged).toEqual([ws.id]);
        });

        test('a reorder the daemon refused before writing is never resent', async () => {
          const ws = workspace('cowork');
          await seed(ws, `${bytes(rows)}\n`);
          answers.push(
            typed('unavailable', 'core.workEntry.workspaceUnavailable'),
          );
          expect(
            await refusal(
              reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] }),
            ),
          ).toEqual({
            kind: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(instruction).toHaveBeenCalledTimes(1);
          expect(listChanged).toEqual([]);
          expect(groupSignals).toEqual([]);
        });
      });

      test.each(['cowork', 'app-advisor', 'bot'] as const)(
        'reorders a %s registry with the same bytes and signals',
        async (kind) => {
          const ws = workspace(kind);
          await seed(ws, `${bytes(rows)}\n`);
          await expect(
            reorder({ projectId: ws.id, entryIds: ['c', 'a', 'b'] }),
          ).resolves.toBeUndefined();
          expect(await raw(ws)).toBe(bytes([rows[2], rows[0], rows[1]]));
          expect(groupPublishes).toEqual([ws.id]);
          expect(listChanged).toEqual([ws.id]);
          expect(mockDaemonConnect).not.toHaveBeenCalled();
        },
      );

      test('refuses a list that is not a complete, unique permutation', async () => {
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        for (const entryIds of [
          ['a', 'b'],
          ['a', 'b', 'b'],
          ['a', 'b', 'x'],
          ['a', 'b', 'c', 'd'],
        ])
          expect(await rejection(reorder({ projectId: ws.id, entryIds }))).toBe(
            'Work entry reorder does not match entries',
          );
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
        expect(groupPublishes).toEqual([]);
        expect(listChanged).toEqual([]);
        expect(mockDaemonConnect).not.toHaveBeenCalled();
      });

      test('keeps a Bot registry absent until its first Task commits', async () => {
        const ws = workspace('bot');
        await expect(
          reorder({ projectId: ws.id, entryIds: [] }),
        ).resolves.toBeUndefined();
        expect(await present(registryPath(ws))).toBe(false);
        expect(listChanged).toEqual([]);
        expect(mockDaemonConnect).not.toHaveBeenCalled();
      });

      test('resolves a pre-migration Cowork id to its workspace', async () => {
        const ws = workspace('cowork');
        const legacyId = `legacy-chat-project-${String(serial)}`;
        await writeCoworkMigrationMap({ [legacyId]: ws.id });
        await seed(ws, `${bytes(rows)}\n`);
        await expect(
          reorder({ projectId: legacyId, entryIds: ['b', 'c', 'a'] }),
        ).resolves.toBeUndefined();
        expect(await raw(ws)).toBe(bytes([rows[1], rows[2], rows[0]]));
        expect(listChanged).toEqual([ws.id]);
        expect(mockDaemonConnect).not.toHaveBeenCalled();
      });

      test('refuses a workspace that is not a Work Entry workspace, as before', async () => {
        const unregistered = `cowork-unregistered-${String(serial)}`;
        expect(
          await rejection(reorder({ projectId: unregistered, entryIds: [] })),
        ).toBe(`Project ${unregistered} is not a cowork project`);
        const code = `code-${String(serial)}`;
        publishWorkspaceRegistry(
          beginWorkspaceRegistryRead(getWorkspacesRootDir()),
          new Map([[code, 'single-repo']]),
          new Map([[code, null]]),
          { completeIndex: true },
        );
        expect(
          await rejection(reorder({ projectId: code, entryIds: [] })),
        ).toBe(`Project ${code} is not a cowork project`);
        expect(
          await rejection(reorder({ projectId: 'Bad Id', entryIds: [] })),
        ).toBe(
          'Invalid projectId: must be lowercase alphanumeric with hyphens',
        );
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        expect(
          await rejection(
            reorder({ projectId: ws.id, entryIds: ['a', 'B', 'c'] }),
          ),
        ).toBe('Invalid entryId: must be lowercase alphanumeric with hyphens');
        expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
        expect(mockDaemonConnect).not.toHaveBeenCalled();
      });

      test('concurrent channel reorders stay last-writer-wins', async () => {
        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        await expect(
          Promise.all([
            reorder({ projectId: ws.id, entryIds: ['b', 'a', 'c'] }),
            reorder({ projectId: ws.id, entryIds: ['c', 'b', 'a'] }),
          ]),
        ).resolves.toEqual([undefined, undefined]);
        expect(await raw(ws)).toBe(bytes([rows[2], rows[1], rows[0]]));
        expect(listChanged).toEqual([ws.id, ws.id]);
        expect(mockDaemonConnect).not.toHaveBeenCalled();
      });

      test('a stale reorder never drops an entry created since its read', async () => {
        const ws = workspace('cowork');
        const later = { id: 'd', createdAt: T1 };
        await seed(ws, `${bytes([...rows, later])}\n`);
        expect(
          await rejection(
            reorder({ projectId: ws.id, entryIds: ['c', 'b', 'a'] }),
          ),
        ).toBe('Work entry reorder does not match entries');
        expect(await raw(ws)).toBe(`${bytes([...rows, later])}\n`);
      });
    });
  });

  describe('core.workEntry.reorder on a dispatcher', () => {
    interface Row {
      id: string;
      createdAt: string;
    }

    const T0 = '2026-11-20T10:00:00.000Z';
    const T1 = '2026-11-20T11:00:00.000Z';
    const COWORK = 'cowork-1';
    const BOT = 'bot--01jqrstvwxyz00000000000001';
    const OTHER_TYPE = 'code-1';
    const UNREGISTERED = 'cowork-pending';

    function isRow(value: unknown): value is Row {
      return (
        typeof value === 'object' &&
        value !== null &&
        'id' in value &&
        typeof value.id === 'string' &&
        'createdAt' in value &&
        typeof value.createdAt === 'string'
      );
    }

    function parse(text: string): WorkEntryRegistryFile<Row> {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('version' in parsed) ||
        parsed.version !== 1 ||
        !('entries' in parsed) ||
        !Array.isArray(parsed.entries) ||
        !parsed.entries.every(isRow)
      )
        throw new Error('Invalid work-entry registry');
      return { version: 1, entries: parsed.entries.filter(isRow) };
    }

    const bytes = (entries: Row[]): string =>
      JSON.stringify({ version: 1, entries }, null, 2);
    const rows: Row[] = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    const byId = (ids: string[]): Row[] =>
      ids.flatMap((id) => rows.filter((row) => row.id === id));

    let root: string;
    let renameGate: Promise<void> | undefined;
    let readGate: Promise<void> | undefined;
    let onReadGated: (() => void) | undefined;
    let failReadAfterInstall = false;
    let installed = false;
    let reconciliation:
      | Partial<WorkEntryRegistryReconciliation<Row>>
      | undefined;
    let reconcile: ((entries: Row[]) => Row[]) | undefined;
    let listChanged: string[];
    let reorderCalls: number;
    let repository: WorkEntryRepository<Row>;
    let host: WorkEntryLifecycleHost;

    function registryPath(workspaceId: string): string {
      const family = isBotProjectId(workspaceId)
        ? 'app-workspaces'
        : 'workspaces';
      return join(root, family, workspaceId, 'work-entries.json');
    }
    const raw = (workspaceId: string): Promise<string> =>
      readFile(registryPath(workspaceId), 'utf8');
    async function seed(workspaceId: string, entries: Row[]): Promise<void> {
      await mkdir(dirname(registryPath(workspaceId)), { recursive: true });
      await writeFile(registryPath(workspaceId), bytes(entries), 'utf8');
    }
    async function exists(path: string): Promise<boolean> {
      return stat(path).then(
        () => true,
        () => false,
      );
    }

    const definitions = {
      queries: {},
      instructions: {
        'core.workEntry.reorder':
          CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.reorder'],
      },
      streams: {},
    };
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'work-entry-reorder-test',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.workEntry.write'],
    };

    function dispatcher(): ReturnType<
      typeof createCanopyDispatcher<
        Record<never, never>,
        (typeof definitions)['instructions'],
        Record<never, never>
      >
    > {
      return createCanopyDispatcher({
        profile: 'core',
        definitions,
        handlers: {
          queries: {},
          instructions: {
            'core.workEntry.reorder':
              createWorkEntryLifecycleHandlers(host)['core.workEntry.reorder'],
          },
          streams: {},
        },
      });
    }

    function reorder(
      runtime: ReturnType<typeof dispatcher>,
      params: {
        workspaceId: string;
        entryIds: string[];
        expectedRevision?: string;
      },
      options: { key?: string; grants?: CanopyCallerDescriptor['grants'] } = {},
    ): Promise<unknown> {
      return runtime.instruction('core.workEntry.reorder', params, {
        caller: { ...caller, grants: options.grants ?? caller.grants },
        metadata: { idempotencyKey: options.key ?? randomUUID() },
      });
    }

    async function failure(promise: Promise<unknown>): Promise<{
      kind: string;
      code: string | undefined;
      retry: unknown;
      details: unknown;
    }> {
      try {
        await promise;
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const { kind, code, retry, details } = error.payload;
        return { kind, code, retry, details };
      }
      throw new Error('Expected a failure');
    }

    const AFTER_REFRESH = { kind: 'after_refresh', resource: 'core.workEntry' };

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'work-entry-reorder-'));
      renameGate = undefined;
      readGate = undefined;
      onReadGated = undefined;
      failReadAfterInstall = false;
      installed = false;
      reconciliation = undefined;
      reconcile = undefined;
      listChanged = [];
      reorderCalls = 0;
      repository = createWorkEntryRepository<Row>({
        registryPath,
        io: {
          async readText(path): Promise<string | null> {
            if (readGate) {
              onReadGated?.();
              await readGate;
            }
            if (failReadAfterInstall && installed) {
              failReadAfterInstall = false;
              throw new Error('registry read failed after the install');
            }
            return readFile(path, 'utf8').catch((error: unknown) => {
              if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'ENOENT'
              )
                return null;
              throw error;
            });
          },
          exists,
          async mkdirParent(path) {
            await mkdir(dirname(path), { recursive: true });
          },
          tempPath: (path) =>
            join(dirname(path), `.work-entries-${randomUUID()}.tmp`),
          writeFile: (path, data) => writeFile(path, data, 'utf8'),
          async rename(source, target) {
            await renameGate;
            await rename(source, target);
            installed = true;
          },
          unlink: (path) => unlink(path),
        },
        codec: { parse, serialize: (file) => JSON.stringify(file, null, 2) },
        reconciler: () =>
          reconciliation === undefined
            ? undefined
            : (
                _workspaceId,
                entries,
              ): Promise<WorkEntryRegistryReconciliation<Row>> =>
                Promise.resolve({
                  ...reconciliation,
                  rows: reconcile ? reconcile(entries) : entries,
                }),
        assertWriter: () => undefined,
      });
      host = {
        resolveWorkspace(workspaceId): Promise<string> {
          if (workspaceId === OTHER_TYPE)
            return Promise.reject(
              new WorkEntryWorkspaceRefusedError(
                'notWorkEntryWorkspace',
                new Error(`Project ${workspaceId} is not a cowork project`),
              ),
            );
          if (workspaceId === UNREGISTERED)
            return Promise.reject(
              new WorkEntryWorkspaceRefusedError(
                'workspaceUnavailable',
                new Error(`Project ${workspaceId} is not a cowork project`),
              ),
            );
          return Promise.resolve(workspaceId);
        },
        reorder(
          workspaceId,
          entryIds,
          options,
        ): Promise<WorkEntryReorderOutcome> {
          reorderCalls += 1;
          return repository.reorderWithRevision(workspaceId, entryIds, options);
        },
        assertWritableScope: (): Promise<void> => Promise.resolve(),
        delete: (): Promise<never> =>
          Promise.reject(new Error('Not served in the reorder cases')),
        update: (): Promise<never> =>
          Promise.reject(new Error('Not served in the reorder cases')),
        isRetired: (workspaceId): Promise<boolean> =>
          Promise.resolve(repository.isRetired(workspaceId)),
        onListChanged: (workspaceId): void => {
          listChanged.push(workspaceId);
        },
      };
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    describe('core.workEntry.reorder (CAN-4727)', () => {
      test('refuses a caller without core.workEntry.write before the handler', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        const refused = await failure(
          reorder(
            runtime,
            { workspaceId: COWORK, entryIds: ['c', 'b', 'a'] },
            { grants: [] },
          ),
        );
        expect(refused.kind).toBe('permission_denied');
        expect(reorderCalls).toBe(0);
        expect(await raw(COWORK)).toBe(bytes(rows));
      });

      test('installs the order and answers the installed revision', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        await expect(
          reorder(runtime, { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] }),
        ).resolves.toEqual({
          written: true,
          revision: workEntryRegistryRevision(byId(['c', 'a', 'b'])),
        });
        expect(await raw(COWORK)).toBe(bytes(byId(['c', 'a', 'b'])));
        expect(listChanged).toEqual([COWORK]);
      });

      test('answers the reconciled order, not the request', async () => {
        await seed(COWORK, rows);
        reconciliation = {};
        reconcile = (entries): Row[] =>
          [...entries].sort((left, right) => right.id.localeCompare(left.id));
        const runtime = dispatcher();
        const reconciled = byId(['c', 'b', 'a']);
        await expect(
          reorder(runtime, { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] }),
        ).resolves.toEqual({
          written: true,
          revision: workEntryRegistryRevision(reconciled),
        });
        expect(await raw(COWORK)).toBe(bytes(reconciled));
      });

      test('keeps a Bot registry absent and answers no revision', async () => {
        const runtime = dispatcher();
        await expect(
          reorder(runtime, { workspaceId: BOT, entryIds: [] }),
        ).resolves.toEqual({ written: false, revision: null });
        expect(await exists(registryPath(BOT))).toBe(false);
        expect(listChanged).toEqual([]);
      });

      test('refuses a list that is not every row once, writing nothing', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        for (const entryIds of [
          ['a', 'b'],
          ['a', 'b', 'b'],
          ['a', 'b', 'x'],
        ])
          expect(
            await failure(reorder(runtime, { workspaceId: COWORK, entryIds })),
          ).toEqual({
            kind: 'conflict',
            code: 'core.workEntry.reorderMismatch',
            retry: AFTER_REFRESH,
            details: undefined,
          });
        expect(await raw(COWORK)).toBe(bytes(rows));
        expect(listChanged).toEqual([]);
      });

      test('refuses workspaces the host does not admit', async () => {
        const runtime = dispatcher();
        expect(
          await failure(
            reorder(runtime, { workspaceId: OTHER_TYPE, entryIds: [] }),
          ),
        ).toEqual({
          kind: 'failed_precondition',
          code: 'core.workEntry.notWorkEntryWorkspace',
          retry: { kind: 'never' },
          details: undefined,
        });
        expect(
          await failure(
            reorder(runtime, { workspaceId: UNREGISTERED, entryIds: [] }),
          ),
        ).toEqual({
          kind: 'unavailable',
          code: 'core.workEntry.workspaceUnavailable',
          retry: { kind: 'same_idempotency_key' },
          details: undefined,
        });
        expect(reorderCalls).toBe(0);
      });

      test('a workspace deleted while the call waited is not found', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        let release = (): void => undefined;
        renameGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const first = reorder(runtime, {
          workspaceId: COWORK,
          entryIds: ['b', 'a', 'c'],
        });
        const second = reorder(runtime, {
          workspaceId: COWORK,
          entryIds: ['c', 'b', 'a'],
          expectedRevision: workEntryRegistryRevision(rows),
        });
        void repository.retire(COWORK);
        release();
        await first.catch(() => undefined);
        expect(await failure(second)).toEqual({
          kind: 'not_found',
          code: 'core.workEntry.workspaceNotFound',
          retry: { kind: 'never' },
          details: undefined,
        });
      });

      test('two reorders at one revision: one installs, the other conflicts', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        const expectedRevision = workEntryRegistryRevision(rows);
        const first = reorder(runtime, {
          workspaceId: COWORK,
          entryIds: ['b', 'a', 'c'],
          expectedRevision,
        });
        const second = failure(
          reorder(runtime, {
            workspaceId: COWORK,
            entryIds: ['c', 'b', 'a'],
            expectedRevision,
          }),
        );
        const installed = workEntryRegistryRevision(byId(['b', 'a', 'c']));
        await expect(first).resolves.toEqual({
          written: true,
          revision: installed,
        });
        expect(await second).toEqual({
          kind: 'conflict',
          code: 'core.workEntry.revisionConflict',
          retry: AFTER_REFRESH,
          details: { currentRevision: installed },
        });
        expect(await raw(COWORK)).toBe(bytes(byId(['b', 'a', 'c'])));
      });

      test('without a revision, concurrent reorders stay last-writer-wins', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        await Promise.all([
          reorder(runtime, { workspaceId: COWORK, entryIds: ['b', 'a', 'c'] }),
          reorder(runtime, { workspaceId: COWORK, entryIds: ['c', 'b', 'a'] }),
        ]);
        expect(await raw(COWORK)).toBe(bytes(byId(['c', 'b', 'a'])));
        expect(listChanged).toEqual([COWORK, COWORK]);
      });

      test('a guarded call that installs the stored order keeps the revision', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        const expectedRevision = workEntryRegistryRevision(rows);
        for (let attempt = 0; attempt < 2; attempt += 1)
          await expect(
            reorder(runtime, {
              workspaceId: COWORK,
              entryIds: ['a', 'b', 'c'],
              expectedRevision,
            }),
          ).resolves.toEqual({ written: true, revision: expectedRevision });
      });

      test('a repeated key replays its outcome and refuses other params', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        const params = { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] };
        const first = await reorder(runtime, params, { key: 'k1' });
        await seed(COWORK, rows);
        await expect(reorder(runtime, params, { key: 'k1' })).resolves.toEqual(
          first,
        );
        expect(reorderCalls).toBe(1);
        expect(await raw(COWORK)).toBe(bytes(rows));
        expect(
          await failure(
            reorder(
              runtime,
              { workspaceId: COWORK, entryIds: ['b', 'a', 'c'] },
              { key: 'k1' },
            ),
          ),
        ).toEqual({
          kind: 'conflict',
          code: 'core.workEntry.idempotencyKeyReused',
          retry: { kind: 'never' },
          details: undefined,
        });
      });

      test('a repeat while the first attempt runs is refused as in progress', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        let release = (): void => undefined;
        renameGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const params = { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] };
        const first = reorder(runtime, params, { key: 'k2' });
        expect(await failure(reorder(runtime, params, { key: 'k2' }))).toEqual({
          kind: 'unavailable',
          code: 'core.workEntry.requestInProgress',
          retry: { kind: 'same_idempotency_key' },
          details: undefined,
        });
        release();
        await first;
        expect(reorderCalls).toBe(1);
      });

      test('a refusal before any write frees its key', async () => {
        await seed(COWORK, [...rows, { id: 'd', createdAt: T1 }]);
        const runtime = dispatcher();
        const params = { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] };
        expect(
          (await failure(reorder(runtime, params, { key: 'k3' }))).code,
        ).toBe('core.workEntry.reorderMismatch');
        await seed(COWORK, rows);
        await expect(reorder(runtime, params, { key: 'k3' })).resolves.toEqual({
          written: true,
          revision: workEntryRegistryRevision(byId(['c', 'a', 'b'])),
        });
        expect(reorderCalls).toBe(2);
      });

      test('a read failure after the install still answers the installed revision and signals', async () => {
        await seed(COWORK, rows);
        failReadAfterInstall = true;
        const runtime = dispatcher();
        await expect(
          reorder(runtime, { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] }),
        ).resolves.toEqual({
          written: true,
          revision: workEntryRegistryRevision(byId(['c', 'a', 'b'])),
        });
        expect(await raw(COWORK)).toBe(bytes(byId(['c', 'a', 'b'])));
        expect(listChanged).toEqual([COWORK]);
      });

      test('a workspace deleted during a guarded read is not found, never a conflict', async () => {
        await seed(COWORK, rows);
        const runtime = dispatcher();
        let release = (): void => undefined;
        readGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const gated = new Promise<void>((resolve) => {
          onReadGated = resolve;
        });
        const call = failure(
          reorder(runtime, {
            workspaceId: COWORK,
            entryIds: ['c', 'b', 'a'],
            expectedRevision: workEntryRegistryRevision(rows),
          }),
        );
        await gated;
        void repository.retire(COWORK);
        await rm(registryPath(COWORK));
        readGate = undefined;
        release();
        expect(await call).toEqual({
          kind: 'not_found',
          code: 'core.workEntry.workspaceNotFound',
          retry: { kind: 'never' },
          details: undefined,
        });
        expect(reorderCalls).toBe(1);
      });

      test('a failure after the install is kept for its key', async () => {
        await seed(COWORK, rows);
        reconciliation = {
          afterWrite: (): Promise<void> =>
            Promise.reject(new Error('group effects failed')),
        };
        const runtime = dispatcher();
        const params = { workspaceId: COWORK, entryIds: ['c', 'a', 'b'] };
        const first = await failure(reorder(runtime, params, { key: 'k4' }));
        expect(await raw(COWORK)).toBe(bytes(byId(['c', 'a', 'b'])));
        reconciliation = undefined;
        expect(await failure(reorder(runtime, params, { key: 'k4' }))).toEqual(
          first,
        );
        expect(reorderCalls).toBe(1);
      });
    });
  });
});

describe('explicit work entry ids over the 128-character cap (CAN-9256)', () => {
  beforeAll(() => {
    setWorkEntryRegistryReconciler((_workspaceId, entries) =>
      Promise.resolve({ rows: entries, ...reconciler.plan }),
    );
  });

  test('refuses an explicit id longer than 128 characters before any write, and creates one of exactly 128', async () => {
    const ws = workspace('cowork');
    const long = 'w'.repeat(129);
    const refused = await rejection(createWorkEntry(ws.id, { id: long }));
    expect(refused).toMatch(/work entry id/);
    expect(refused).not.toContain(long);
    await expect(stat(registryPath(ws))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(listChanged).toEqual([]);

    const id = 'w'.repeat(128);
    const created = await createWorkEntry(ws.id, { id });
    expect(created.entry.id).toBe(id);
  });
});

describe("A Bot's planned entry is a replay only while it exists (CAN-10110)", () => {
  const createdBy = {
    kind: 'bot',
    botId: 'bot_01jabcdefghjkmnpqrstvwxyc3',
  } as const;
  beforeAll(() => {
    setWorkEntryRegistryReconciler((_workspaceId, entries) =>
      Promise.resolve({ rows: entries, ...reconciler.plan }),
    );
  });
  beforeEach(() => {
    mockBotAdmission.calls = 0;
    mockBotAdmission.refuse = false;
  });

  test('replays an existing entry without admission, and admits one removed before the replay commits', async () => {
    const ws = workspace('cowork');
    await createWorkEntry(ws.id, { id: 'planned', createdBy });
    expect(mockBotAdmission.calls).toBe(1);
    mockBotAdmission.refuse = true;
    const replay = await createWorkEntry(ws.id, { id: 'planned', createdBy });
    expect(replay.entry.id).toBe('planned');
    expect(mockBotAdmission.calls).toBe(1);

    let release = (): void => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const removal = updateWorkEntryRegistry(ws.id, async (entries) => {
      await gate;
      return entries.filter((entry) => entry.id !== 'planned');
    });
    const racing = rejection(
      createWorkEntry(ws.id, { id: 'planned', createdBy }),
    );
    await new Promise((done) => setTimeout(done, 50));
    release();
    await removal;
    expect(await racing).toBe('This Bot is at its limit.');
    expect(mockBotAdmission.calls).toBe(2);
    expect(await listWorkEntryIds(ws.id)).not.toContain('planned');
  });
});

describe('the Work Entry repository on injected ports (restored)', () => {
  interface Row {
    id: string;
    createdAt: string;
    pinned?: boolean;
  }

  const COWORK = 'cowork-1';
  const BOT = 'bot--helper';

  function isRow(value: unknown): value is Row {
    return (
      typeof value === 'object' &&
      value !== null &&
      'id' in value &&
      typeof value.id === 'string' &&
      'createdAt' in value &&
      typeof value.createdAt === 'string'
    );
  }

  function parse(text: string): WorkEntryRegistryFile<Row> {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('version' in parsed) ||
      parsed.version !== 1 ||
      !('entries' in parsed) ||
      !Array.isArray(parsed.entries) ||
      !parsed.entries.every(isRow)
    )
      throw new Error('Invalid work-entry registry');
    return { version: 1, entries: parsed.entries.filter(isRow) };
  }

  const bytes = (entries: Row[]): string =>
    JSON.stringify({ version: 1, entries }, null, 2);

  let root: string;
  let renameHook:
    | ((source: string, target: string) => Promise<void>)
    | undefined;
  let reconciliation: Partial<WorkEntryRegistryReconciliation<Row>> | undefined;
  let listChanged: string[];
  let published: string[];
  let writerChecks: number;
  let repository: WorkEntryRepository<Row>;

  function registryPath(workspaceId: string): string {
    const family =
      workspaceId.startsWith('bot--') || workspaceId === 'app-advisor'
        ? 'app-workspaces'
        : 'workspaces';
    return join(root, family, workspaceId, 'work-entries.json');
  }

  const raw = (workspaceId: string): Promise<string> =>
    readFile(registryPath(workspaceId), 'utf8');

  async function seed(workspaceId: string, text: string): Promise<void> {
    await mkdir(dirname(registryPath(workspaceId)), { recursive: true });
    await writeFile(registryPath(workspaceId), text, 'utf8');
  }

  async function strays(workspaceId: string): Promise<string[]> {
    return (await readdir(dirname(registryPath(workspaceId)))).filter((name) =>
      name.endsWith('.tmp'),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'work-entry-repository-'));
    renameHook = undefined;
    reconciliation = undefined;
    listChanged = [];
    published = [];
    writerChecks = 0;
    repository = createWorkEntryRepository<Row>({
      registryPath,
      io: {
        readText: (path) =>
          readFile(path, 'utf8').catch((error: unknown) => {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'ENOENT'
            )
              return null;
            throw error;
          }),
        exists: (path) =>
          stat(path).then(
            () => true,
            () => false,
          ),
        async mkdirParent(path) {
          await mkdir(dirname(path), { recursive: true });
        },
        tempPath: (path) =>
          join(dirname(path), `.work-entries-${randomUUID()}.tmp`),
        writeFile: (path, data) => writeFile(path, data, 'utf8'),
        rename: (source, target) =>
          renameHook ? renameHook(source, target) : rename(source, target),
        unlink: (path) => unlink(path),
      },
      codec: { parse, serialize: (file) => JSON.stringify(file, null, 2) },
      reconciler: () =>
        reconciliation === undefined
          ? undefined
          : (
              _workspaceId,
              entries,
            ): Promise<WorkEntryRegistryReconciliation<Row>> =>
              Promise.resolve({ ...reconciliation, rows: entries }),
      publishGroups: (workspaceId) => published.push(workspaceId),
      onListChanged: (workspaceId) => listChanged.push(workspaceId),
      assertWriter: () => {
        writerChecks += 1;
      },
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe('Work Entry repository with injected roots (CAN-4476)', () => {
    test('writes under both roots through one atomic install each', async () => {
      for (const workspaceId of [COWORK, BOT]) {
        await repository.transact(workspaceId, async (tx) => {
          const file = await tx.read();
          await tx.write({
            version: 1,
            entries: [...file.entries, { id: 'a', createdAt: T0 }],
          });
        });
        expect(await raw(workspaceId)).toBe(
          bytes([{ id: 'a', createdAt: T0 }]),
        );
        expect(await strays(workspaceId)).toEqual([]);
      }
      expect(registryPath(BOT)).toContain(join('app-workspaces', BOT));
      expect(writerChecks).toBe(2);
      expect(listChanged).toEqual([]);
      await expect(repository.rowState(COWORK, 'a')).resolves.toBe('present');
      await expect(repository.rowState(COWORK, 'b')).resolves.toBe('absent');
      await expect(repository.rowState('cowork-2', 'a')).resolves.toBe(
        'missing-registry',
      );
    });

    test('a refused install rolls the group back, or reports both failures', async () => {
      const a = { id: 'a', createdAt: T0 };
      await seed(COWORK, bytes([a]));
      renameHook = (): Promise<void> =>
        Promise.reject(
          Object.assign(new Error('registry EACCES'), { code: 'EACCES' }),
        );
      const rollbacks: string[] = [];
      reconciliation = {
        rollback: (): Promise<void> => {
          rollbacks.push('rollback');
          return Promise.resolve();
        },
      };
      const write = (): Promise<void> =>
        repository.transact(COWORK, (tx) =>
          tx.write({ version: 1, entries: [{ ...a, pinned: true }] }),
        );
      await expect(write()).rejects.toMatchObject({
        message: 'registry EACCES',
      });
      expect(rollbacks).toEqual(['rollback']);

      reconciliation = {
        rollback: (): Promise<void> =>
          Promise.reject(new Error('group rollback')),
      };
      await expect(write()).rejects.toMatchObject({
        message: 'Registry write and group rollback failed',
        errors: [
          expect.objectContaining({ message: 'registry EACCES' }),
          expect.objectContaining({ message: 'group rollback' }),
        ],
      });
      reconciliation = undefined;
      renameHook = undefined;
      await expect(
        repository.transact(COWORK, (tx) =>
          tx.write({ version: 1, entries: [] }, { sidebarItemGroupId: 'g' }),
        ),
      ).rejects.toMatchObject({
        message: 'Sidebar item group service is not initialized',
      });
      expect(await raw(COWORK)).toBe(bytes([a]));
      expect(await strays(COWORK)).toEqual([]);
      expect(published).toEqual([]);
    });

    test('a retire during a write keeps the installed bytes and fences the queue', async () => {
      const a = { id: 'a', createdAt: T0 };
      await seed(COWORK, bytes([a]));
      let retired: Promise<unknown> | undefined;
      renameHook = async (source, target): Promise<void> => {
        await rename(source, target);
        retired ??= repository.retire(COWORK);
      };
      const rollbacks: string[] = [];
      reconciliation = {
        rollback: (): Promise<void> => {
          rollbacks.push('rollback');
          return Promise.resolve();
        },
      };
      const deleted = {
        message: `Work Entry project has been deleted: ${COWORK}`,
      };
      const first = repository.transact(COWORK, (tx) =>
        tx.write({ version: 1, entries: [{ ...a, pinned: true }] }),
      );
      const second = repository.removeRow(COWORK, 'a');
      await expect(first).rejects.toMatchObject(deleted);
      await expect(second).rejects.toMatchObject(deleted);
      await retired;
      expect(await raw(COWORK)).toBe(bytes([{ ...a, pinned: true }]));
      expect(rollbacks).toEqual(['rollback']);
      expect(repository.isRetired(COWORK)).toBe(true);
      await expect(repository.appendRows(COWORK, [])).rejects.toMatchObject(
        deleted,
      );
      expect(published).toEqual([]);
      expect(listChanged).toEqual([]);

      repository.activate(COWORK);
      await expect(repository.appendRows(COWORK, [a])).resolves.toBe(false);
      await expect(
        repository.appendRows(COWORK, [{ id: 'b', createdAt: T1 }]),
      ).resolves.toBe(true);
      expect(
        (await repository.readStrict(COWORK)).entries.map((r) => r.id),
      ).toEqual(['a', 'b']);
    });

    test('an expected revision refuses a stale registry and passes a current one', async () => {
      const a = { id: 'a', createdAt: T0 };
      const b = { id: 'b', createdAt: T1 };
      const pinnedA = { ...a, pinned: true };
      await seed(COWORK, bytes([a, b]));
      const { file, revision } = await repository.readWithRevision(COWORK);
      expect(file.entries).toEqual([a, b]);
      expect(revision).toMatch(/^wer1-[0-9a-f]{32}$/);
      expect(revision).toBe(workEntryRegistryRevision([a, b]));
      expect(workEntryRegistryRevision([b, a])).not.toBe(revision);
      expect(
        workEntryRegistryRevision([{ id: 'a', createdAt: T1 }, b]),
      ).not.toBe(revision);
      await expect(repository.readWithRevision('cowork-2')).resolves.toEqual({
        file: { version: 1, entries: [] },
        revision: workEntryRegistryRevision([]),
      });

      await repository.transact(COWORK, (tx) =>
        tx.write({ version: 1, entries: [pinnedA, b] }),
      );
      await expect(
        repository.transact(
          COWORK,
          async (tx) => (await tx.read()).entries.map((row) => row.pinned),
          { expectedRevision: revision },
        ),
      ).resolves.toEqual([true, undefined]);

      await repository.reorder(COWORK, ['b', 'a']);
      let ran = false;
      const staleTransaction = repository.transact(
        COWORK,
        () => {
          ran = true;
          return Promise.resolve();
        },
        { expectedRevision: revision },
      );
      await expect(staleTransaction).rejects.toBeInstanceOf(
        WorkEntryRegistryRevisionConflictError,
      );
      expect(ran).toBe(false);
      const stale = repository.reorder(COWORK, ['a', 'b'], {
        expectedRevision: revision,
      });
      await expect(stale).rejects.toBeInstanceOf(
        WorkEntryRegistryRevisionConflictError,
      );
      await expect(stale).rejects.toMatchObject({
        expected: revision,
        current: workEntryRegistryRevision([b, a]),
      });
      expect(await raw(COWORK)).toBe(bytes([b, pinnedA]));
      expect(listChanged).toEqual([]);

      const current = await repository.readWithRevision(COWORK);
      await repository.reorder(COWORK, ['a', 'b'], {
        expectedRevision: current.revision,
      });
      expect(await raw(COWORK)).toBe(bytes([pinnedA, b]));

      const beforeOutsideEdit = await repository.readWithRevision(COWORK);
      await seed(COWORK, bytes([pinnedA]));
      await expect(
        repository.reorder(COWORK, ['a'], {
          expectedRevision: beforeOutsideEdit.revision,
        }),
      ).rejects.toBeInstanceOf(WorkEntryRegistryRevisionConflictError);
      expect(await raw(COWORK)).toBe(bytes([pinnedA]));
    });

    test('a guarded write queued behind a retire reports the deletion', async () => {
      await seed(COWORK, bytes([{ id: 'a', createdAt: T0 }]));
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocking = repository.transact(COWORK, () => gate);
      const guarded = repository.reorder(COWORK, ['a'], {
        expectedRevision: 'wer1-stale',
      });
      const retired = repository.retire(COWORK);
      release();
      await blocking;
      await expect(guarded).rejects.toMatchObject({
        message: `Work Entry project has been deleted: ${COWORK}`,
      });
      await retired;
    });

    test('a row removal with an expected createdAt refuses another incarnation', async () => {
      const a = { id: 'a', createdAt: T0 };
      const b = { id: 'b', createdAt: T1 };
      await seed(COWORK, bytes([a, b]));
      const stale = repository.removeRow(COWORK, 'a', {
        expectedCreatedAt: T1,
      });
      await expect(stale).rejects.toBeInstanceOf(
        WorkEntryRowIncarnationConflictError,
      );
      await expect(stale).rejects.toMatchObject({
        entryId: 'a',
        expectedCreatedAt: T1,
        currentCreatedAt: T0,
      });
      expect(await raw(COWORK)).toBe(bytes([a, b]));
      expect(writerChecks).toBe(0);
      expect(listChanged).toEqual([]);
      await repository.removeRow(COWORK, 'a', { expectedCreatedAt: T0 });
      expect(await raw(COWORK)).toBe(bytes([b]));
      await repository.removeRow(COWORK, 'a', { expectedCreatedAt: T0 });
      await repository.removeRow(COWORK, 'b');
      expect(await raw(COWORK)).toBe(bytes([]));

      await seed(COWORK, bytes([a]));
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocking = repository.transact(COWORK, () => gate);
      const guarded = repository.removeRow(COWORK, 'a', {
        expectedCreatedAt: T1,
      });
      const retired = repository.retire(COWORK);
      release();
      await blocking;
      await expect(guarded).rejects.toMatchObject({
        message: `Work Entry project has been deleted: ${COWORK}`,
      });
      await retired;
    });

    test('an unstarted removal takes only the same, empty incarnation', async () => {
      const b = { id: 'b', createdAt: T1 };
      await seed(COWORK, bytes([b]));
      const removed: string[] = [];
      const unstarted = (createdAt: string, empty: boolean): Promise<boolean> =>
        repository.removeIfUnstarted(COWORK, 'b', createdAt, {
          isEmpty: () => Promise.resolve(empty),
          onRemoved: () => removed.push('b'),
        });
      await expect(unstarted(T0, true)).resolves.toBe(false);
      await expect(unstarted(T1, false)).resolves.toBe(false);
      expect(await raw(COWORK)).toBe(bytes([b]));
      await expect(unstarted(T1, true)).resolves.toBe(true);
      expect(await raw(COWORK)).toBe(bytes([]));
      expect(removed).toEqual(['b']);
    });

    test('a raw install keeps the bytes, refuses an invalid file and skips the reconciler', async () => {
      const text = Buffer.concat([
        Buffer.from(
          `{"version":1,"entries":[{"id":"a","createdAt":"${T0}","t":"`,
        ),
        Buffer.from([0xff, 0xc3]),
        Buffer.from('"}]}\n'),
      ]);
      let reconciled = 0;
      reconciliation = {
        afterWrite: (): Promise<void> => {
          reconciled += 1;
          return Promise.resolve();
        },
      };
      await repository.installRaw(BOT, text);
      expect(await readFile(registryPath(BOT))).toEqual(text);
      expect(reconciled).toBe(0);
      expect(published).toEqual([]);
      expect(listChanged).toEqual([]);
      expect(writerChecks).toBe(1);

      await expect(
        repository.installRaw(BOT, Buffer.from('{"version":2}')),
      ).rejects.toMatchObject({ message: 'Invalid work-entry registry' });
      expect(await readFile(registryPath(BOT))).toEqual(text);
      expect(await strays(BOT)).toEqual([]);

      await repository.retire(BOT);
      await expect(repository.installRaw(BOT, text)).rejects.toMatchObject({
        message: `Work Entry project has been deleted: ${BOT}`,
      });
      await expect(repository.exists(BOT)).resolves.toBe(true);
      await expect(
        repository.readIfPresent('bot--missing'),
      ).resolves.toBeNull();
    });
  });
});

describe('standalone-chat archive reads go to core-daemon (CAN-9199 S37, CAN-8398, CAN-6995)', () => {
  const platform = jest.requireMock<{
    hostPlatformOperatingSystem: jest.Mock;
  }>('@canopy/core-platform');
  afterEach(() => {
    platform.hostPlatformOperatingSystem.mockImplementation(
      jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
        .hostPlatformOperatingSystem,
    );
  });

  test.each(['darwin', 'linux', 'win32'] as const)(
    'reads the local archive and summary through core-daemon on %s',
    async (os) => {
      platform.hostPlatformOperatingSystem.mockReturnValue(os);
      jest
        .spyOn(AgentHostRoute, 'selectAgentHostRoute')
        .mockReturnValue('daemon');
      const ws = workspace('cowork');
      const chatId = 'archived-local';
      const historyDir = join(ws.root, 'chat-history', chatId);
      type Files = Record<string, string>;
      async function archiveFiles(): Promise<Files> {
        const files: Files = {};
        for (const relative of await readdir(historyDir, { recursive: true })) {
          const path = join(historyDir, relative);
          if ((await stat(path)).isFile())
            files[relative] = (await readFile(path)).toString('base64');
        }
        return files;
      }
      const daemonModule = createDaemonChatHistoryArchiveModule({
        storage: createDaemonChatHistoryArchiveStorage({
          dataRoot,
          getRepository: () => undefined,
        }),
      });
      const daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: daemonModule.definitions,
        handlers: daemonModule.handlers,
      });
      const atDaemon: { start?: Files; end?: Files } = {};
      const query = jest.fn(
        async (operation: string, params: unknown): Promise<unknown> => {
          if (operation === 'core.chat.storedAttachments.get')
            return {
              messages: [{ messageId: 'prompt', attachments: [] }],
              unknownMessageIds: [],
            };
          atDaemon.start = await archiveFiles();
          const result: unknown = await daemon.query(
            'core.chat.history.archive.get',
            CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS[
              'core.chat.history.archive.get'
            ].params.parse(params),
            {
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-main:chat-reads',
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'desktop',
                grants: ['core.chat.read'],
              },
            },
          );
          atDaemon.end = await archiveFiles();
          expect(operation).toBe('core.chat.history.archive.get');
          return result;
        },
      );
      const connections = jest.mocked(
        DaemonAccess.getElectronDaemonConnections,
      );
      connections.mockClear();
      const get = jest.fn().mockResolvedValue({ client: { query } });
      connections.mockReturnValue({ get } as unknown as ReturnType<
        typeof DaemonAccess.getElectronDaemonConnections
      >);
      const filesContext = jest.mocked(
        DaemonAccess.getElectronDaemonFilesContext,
      );
      filesContext.mockClear();
      filesContext.mockResolvedValue({
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      } as unknown as Awaited<
        ReturnType<typeof DaemonAccess.getElectronDaemonFilesContext>
      >);
      await mkdir(historyDir, { recursive: true });
      await writeFile(join(historyDir, 'summary.md'), 'Local summary');
      const tab: PersistedChatTab = {
        id: chatId,
        title: 'Local archive',
        createdAt: T0,
        messages: [
          {
            id: 'prompt',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Archived prompt' }],
          },
        ],
      };
      await writeFile(
        join(historyDir, 'conversation.json'),
        JSON.stringify({
          version: 1,
          projectId: ws.id,
          chatId,
          archivedAt: T1,
          tab,
        }),
      );
      jest.mocked(registerIpcHandler).mockClear();
      registerStandaloneChatHandlers();
      function handler(channel: string): (request: object) => unknown {
        const call = jest
          .mocked(registerIpcHandler)
          .mock.calls.find(([registered]) => registered === channel);
        const registered = call?.[1];
        if (typeof registered !== 'function')
          throw new Error(`No handler for ${channel}`);
        return (request) => {
          const reply: unknown = Reflect.apply(registered, undefined, [
            { sender: { id: 1 } },
            request,
          ]);
          return reply;
        };
      }
      const request = { projectId: ws.id, chatId };
      const beforeRead = await archiveFiles();

      const archive = await handler(IPC_CHANNELS.standaloneChatReadArchive)(
        request,
      );
      const afterRead = await archiveFiles();
      const localTab: unknown = expect.objectContaining({
        id: chatId,
        title: 'Local archive',
      });
      expect(archive).toEqual({
        snapshot: {
          version: 1,
          projectId: ws.id,
          chatId,
          archivedAt: T1,
          tab: localTab,
        },
        transcriptScope: {
          projectId: ws.id,
          worktreeId: COWORK_HOME_WORKTREE_ID,
          chatId,
          standaloneHistory: true,
        },
        summary: 'Local summary',
        legacySummaryOnly: false,
      });
      expect(query.mock.calls).toEqual([
        ['core.chat.history.archive.get', request],
        [
          'core.chat.storedAttachments.get',
          expect.objectContaining({
            messageIds: ['prompt'],
            standaloneHistory: true,
          }),
        ],
      ]);
      expect(filesContext).toHaveBeenCalled();
      expect(atDaemon.start).toEqual(beforeRead);
      expect(afterRead).toEqual(atDaemon.end);
      expect(afterRead).not.toEqual(beforeRead);
      const actualAccess = jest.requireActual<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      filesContext.mockImplementation(
        actualAccess.getElectronDaemonFilesContext,
      );
      connections.mockImplementation(actualAccess.getElectronDaemonConnections);
    },
  );
});

describe('the cross-process registry lock in Electron main (CAN-9912)', () => {
  const LOCK = '.work-entries.json.lock';
  const deadOwner = JSON.stringify({
    pid: 2 ** 22 + 7,
    token: 'x',
    createdAt: 0,
  });

  test('main waits for another holder of the lockfile, then writes and releases it', async () => {
    const ws = workspace('cowork');
    const rows = ['a', 'b'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, bytes(rows));
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered = (): void => undefined;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const peer = withWorkEntryRegistryLock(registryPath(ws), async (held) => {
      expect(held).toBe(true);
      entered();
      await gate;
    });
    await holding;
    const reorder = reorderWorkEntries(ws.id, ['b', 'a']);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await raw(ws)).toBe(bytes(rows));
    release();
    await peer;
    await reorder;
    expect(await raw(ws)).toBe(bytes([rows[1], rows[0]]));
    expect(await readdir(ws.root)).toEqual(['work-entries.json']);
  });

  test('a refused Bot store still answers a transaction that writes nothing, and refuses its first write', async () => {
    const ws = workspace('cowork');
    const a = { id: 'a', createdAt: T0 };
    await seed(ws, bytes([a]));
    jest
      .spyOn(BotEntryGuard, 'guardBotStorageFile')
      .mockRejectedValue(new Error('Bot storage refused'));
    await appendWorkEntryRows(ws.id, [a]);
    expect(
      await rejection(appendWorkEntryRows(ws.id, [{ id: 'b', createdAt: T1 }])),
    ).toBe('Bot storage refused');
    expect(await raw(ws)).toBe(bytes([a]));
    expect(await readdir(ws.root)).toEqual(['work-entries.json']);
  });

  test('workspace purge keeps the lock until the index removal commits; the folder stage then drops it under the lock', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    const staged = `${LOCK}-${randomUUID()}.tmp`;
    await writeFile(join(ws.root, LOCK), deadOwner);
    await writeFile(join(ws.root, staged), deadOwner);
    await writeFile(join(ws.root, 'notes.txt'), 'x');
    await removeWorkspaceNonW5Children(ws.id);
    expect((await readdir(ws.root)).sort()).toEqual([LOCK, staged].sort());
    await rm(join(ws.root, staged));
    await removeWorkspaceDirectoryAfterRecordRemoval(ws.id);
    expect(
      await access(ws.root).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  const retireAndClear = async (workspaceId: string): Promise<void> => {
    await retireWorkEntryWorkspaceDurably(workspaceId);
    await clearWorkEntrySummariesForWorkspace(workspaceId);
  };

  test('workspace purge keeps the retired marker until the index removal commits; the folder stage lifts it under the lock', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    await retireAndClear(ws.id);
    const marker = '.work-entries.retired';
    expect(JSON.parse(await readFile(join(ws.root, marker), 'utf8'))).toEqual(
      expect.objectContaining({ pid: process.pid }),
    );
    await writeFile(join(ws.root, 'notes.txt'), 'x');
    await removeWorkspaceNonW5Children(ws.id);
    expect(await readdir(ws.root)).toEqual([marker]);
    await removeWorkspaceDirectoryAfterRecordRemoval(ws.id);
    expect(
      await access(ws.root).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    await activateWorkEntryWorkspace(ws.id);
  });

  test('deletion fences and lifts the indexed workspace the purge removes, even when the legacy map names its id', async () => {
    const ws = workspace('cowork');
    const other = workspace('cowork');
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    await seed(other, bytes([{ id: 'a', createdAt: T0 }]));
    await writeCoworkMigrationMap({ [ws.id]: other.id });
    try {
      await retireAndClear(ws.id);
      expect(await readdir(ws.root)).toContain('.work-entries.retired');
      expect(await readdir(other.root)).toEqual(['work-entries.json']);
      await activateWorkEntryWorkspace(ws.id);
      expect(await readdir(ws.root)).toEqual(['work-entries.json']);
    } finally {
      coworkMigrationMapTestExports.resetCache();
    }
  });

  test('a rolled-back deletion lifts the retired marker', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'a', createdAt: T0 }]));
    await retireAndClear(ws.id);
    expect((await readdir(ws.root)).sort()).toEqual(
      ['.work-entries.retired', 'work-entries.json'].sort(),
    );
    const lifted = activateWorkEntryWorkspace(ws.id);
    await createWorkEntry(ws.id, { id: 'b' });
    await lifted;
    await retireAndClear(ws.id);
    const queued = activateWorkEntryWorkspace(ws.id);
    await retireAndClear(ws.id);
    await queued;
    expect(await readdir(ws.root)).toContain('.work-entries.retired');
    await activateWorkEntryWorkspace(ws.id);
    expect(await readdir(ws.root)).toEqual(['work-entries.json']);
  });
});

describe('core-daemon Auto Delete stamp (core.workspace.cowork.update revision 3, CAN-10387)', () => {
  const daemonHost = (
    indexed: boolean | null,
  ): ReturnType<typeof createW5WorkEntryHost> =>
    createW5WorkEntryHost({
      root: join(dataRoot, 'workspaces'),
      appWorkspacesRoot: join(dataRoot, 'app-workspaces'),
      rename: (source, target) => rename(source, target),
      guardBotStorage: () => Promise.resolve(),
      readManifest: () => Promise.resolve({ authority: 'absent' }),
      isIndexed: () => Promise.resolve(indexed),
      orderGroups: (state) => state.groups,
    });

  test("writes main's touch-all bytes and publishes nothing", async () => {
    const rows = [
      { id: 'one', createdAt: T0, lastTouchedAt: T0, pinned: true },
      { id: 'two', createdAt: T1, extra: { kept: 1 } },
    ];
    const byMain = workspace('cowork');
    const byDaemon = workspace('cowork');
    await seed(byMain, bytes(rows));
    await seed(byDaemon, bytes(rows));
    await touchAllWorkEntries(byMain.id, '2026-11-21T00:00:00Z');
    expect(groupPublishes).toEqual([byMain.id]);
    const notified: string[] = [];
    const stop = SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
      notified.push(id),
    );
    try {
      await daemonHost(true).touchAll(byDaemon.id, '2026-11-21T00:00:00Z');
    } finally {
      stop();
    }
    expect(notified).toEqual([]);
    expect(await raw(byDaemon)).toBe(await raw(byMain));
    expect(groupPublishes).toEqual([byMain.id]);
    expect(listChanged).toEqual([]);
    expect(await strays(byDaemon)).toEqual([]);
  });

  test('refuses an invalid stamp and a deleted or unlisted workspace, writing nothing', async () => {
    const ws = workspace('cowork');
    const text = bytes([{ id: 'one', createdAt: T0 }]);
    await seed(ws, text);
    expect(
      await rejection(daemonHost(true).touchAll(ws.id, 'not-a-date')),
    ).toBe('Invalid work entry lastTouchedAt');
    await expect(daemonHost(false).touchAll(ws.id, T2)).rejects.toThrow();
    await expect(daemonHost(null).touchAll(ws.id, T2)).rejects.toThrow();
    expect(await raw(ws)).toBe(text);
    const gone = workspace('cowork');
    await expect(daemonHost(true).touchAll(gone.id, T2)).rejects.toThrow();
    await expect(access(gone.root)).rejects.toThrow();
  });
});

registerDaemonSidebarGroupListRouteSuite();

describe('Work Entry archived chat capture (CAN-9912 S27b)', () => {
  test.each(['archive', 'delete'] as const)(
    'captures before %s and keeps the entry on refusal',
    async (operation) => {
      for (const scenario of [
        'refuse',
        'success',
        'service-lost',
        'row-retry',
      ]) {
        const refuse = scenario === 'refuse';
        const rows = ['a', 'b'].map((id) => ({
          id,
          title: id,
          createdAt: T0,
          summary: MISSING_SUMMARY,
        }));
        const steps: string[] = [];
        jest
          .spyOn(SessionManager, 'destroyWorktreeSessions')
          .mockImplementation(() => {
            steps.push('sessions');
            return Promise.resolve();
          });
        jest
          .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
          .mockResolvedValue(7);
        jest
          .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
          .mockImplementation((_project, _entry, options) => {
            expect(options?.archivedChatsWiped).toBe(true);
            steps.push('cleanup');
            return Promise.resolve([]);
          });
        jest
          .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
          .mockImplementation(() => undefined);
        jest
          .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
          .mockImplementation(() => undefined);
        jest
          .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
          .mockResolvedValue('prepared');
        jest
          .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
          .mockResolvedValue(false);
        jest
          .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
          .mockResolvedValue(undefined);
        const cost = await import('../../cost-index/lifecycle');
        jest
          .spyOn(cost, 'prepareEntryCostArchive')
          .mockResolvedValue(undefined);
        jest.spyOn(cost, 'finishEntryCostArchive').mockResolvedValue(undefined);
        jest
          .spyOn(cost, 'captureEntryCostArchive')
          .mockResolvedValue(undefined);
        jest
          .spyOn(
            TelemetrySync.getTelemetrySyncService(),
            'drainWorktreeForDeletion',
          )
          .mockResolvedValue(undefined);

        const ws = workspace('cowork');
        await seed(ws, `${bytes(rows)}\n`);
        const scope = { projectId: ws.id, worktreeId: 'a' };
        const destination = {
          kind: 'archivedContainer',
          projectId: ws.id,
          containerId: 'a',
        };
        const root = join(ws.root, 'archived-containers', 'a');
        const host = createChatStateServiceFixture({
          daemonStorage: true,
          scopeRoute: inProcessScopeRoute(),
        });
        await host.createChat(scope);
        const calls: string[] = [];
        const denied = new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Capture refused',
          retry: { kind: 'never' },
        });
        const route = createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'win32',
          daemon: async (name, params, attempt) => {
            attempt.markReached();
            calls.push(name);
            if (name === 'core.chat.scope.deletion.begin' && 'fence' in params)
              return { fenceId: params.fence, expiresAt: T1 } as never;
            if (name === 'core.chat.scope.capture') {
              expect(params).toMatchObject({
                scope,
                destination,
                fenceId: 'storage',
              });
              expect(params._meta?.idempotencyKey).toEqual(expect.any(String));
              if (refuse) throw denied;
              await host.repository.captureArchivedScope(
                scope,
                root,
                calls.includes('wipe'),
                await host.repository.scopeStorageMissing(scope),
                {
                  check: () => {},
                  beforePublish: () => {},
                  checkCount: () => {},
                },
              );
              return {
                location: destination,
                capturedChatIds: ['chat-1'],
                capturedArchiveIds: [],
              } as never;
            }
            if ('wipe' in params && !params.wipe && scenario === 'service-lost')
              throw new Error('Lost service fence after row removal');
            if ('wipe' in params && params.wipe) {
              expect(params.fenceId).toBe('storage');
              expect(
                JSON.parse(
                  await readFile(join(root, 'container.json'), 'utf8'),
                ),
              ).toMatchObject({ chatCount: 1 });
              await host.service.deleteScope(scope);
              calls.push('wipe');
            }
            return { outcome: 'applied', removedChatIds: ['chat-1'] } as never;
          },
        });
        const routes =
          await import('../../canopy-runtime/daemon-chat-scope-route');
        jest.spyOn(routes, 'createChatScopeRoute').mockReturnValue(route);
        jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
          throw new Error('Main cannot open chat state');
        });
        jest.spyOn(ChatQueue, 'isMainChatQueueAdmitted').mockReturnValue(false);

        const io = await import('../../archive/desktop-archive-io-runner');
        const { executeArchiveIoRequest } =
          await import('../../archive/desktop-archive-io-engine');
        jest.spyOn(io, 'runArchiveIoRequest').mockImplementation((request) =>
          executeArchiveIoRequest(request, new AbortController().signal, {
            progress: () => {},
            child: { started: () => {}, exited: () => {} },
          }),
        );
        try {
          const retire =
            operation === 'archive' ? archiveWorkEntry : deleteWorkEntry;
          const request = { workspaceId: ws.id, entryId: 'a' };
          if (scenario === 'row-retry') {
            jest
              .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
              .mockRejectedValueOnce(new Error('Row write failed'));
            await expect(retire(request)).rejects.toThrow('Row write failed');
            expect(await raw(ws)).toBe(`${bytes(rows)}
`);
            expect(await host.repository.scopeStorageMissing(scope)).toBe(true);
            expect(calls).toContain('wipe');
            steps.length = 0;
          }
          const result = retire(request);
          if (refuse) {
            await expect(result).rejects.toMatchObject({
              payload: { kind: 'permission_denied' },
            });
            expect(calls).toContain('core.chat.scope.deletion.abort');
            expect(calls).not.toContain('core.chat.scope.deletion.complete');
            expect(steps).toEqual(['sessions']);
            expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
            await expect(
              stat(join(root, 'container.json')),
            ).rejects.toMatchObject({ code: 'ENOENT' });
          } else {
            await result;
            expect(calls).toContain('wipe');
            expect(steps).toEqual(['sessions', 'cleanup']);
            expect(
              z
                .object({ entries: z.array(z.object({ id: z.string() })) })
                .parse(JSON.parse(await raw(ws)))
                .entries.map((row) => row.id),
            ).toEqual(['b']);
            const saved = await new ChatStateV2Backend(
              new ChatStorageV2(root, 'a'),
            ).state();
            expect(saved.tabsFile.tabs.map((tab) => tab.id)).toEqual([
              'chat-1',
            ]);
          }
          expect(
            calls.filter((n) => n === 'core.chat.scope.capture'),
          ).toHaveLength(scenario === 'row-retry' ? 2 : 1);
        } finally {
          jest.restoreAllMocks();
          await host.dispose();
        }
      }
    },
  );

  it('S27b reconciles published archive metadata when a retry append reply is lost and protects pending Work Entry archives from retention purge', async () => {
    const { archiveWorkEntry } = await import('../work-entry-archive');
    const {
      readArchivedContainerManifest,
      readArchivedContainerManifestIncludingExpired,
    } = await import('../archived-containers');
    const { purgeExpiredArchivedContainersForWorkspace } =
      await import('../archived-container-retention');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { ChatStateV2Backend } =
      await import('../../services/chat-state-v2-backend');
    const { ChatStorageV2 } = await import('../chat-storage-v2');
    const McpDefaults =
      await import('../inherited-plugin-defaults-normalization');
    const { withArchiveCaptureWriter } =
      await import('../chat-delta-journal/writer-lock');

    const rows = [
      { id: 'a', title: 'a', createdAt: T0, summary: MISSING_SUMMARY },
    ];
    const ws = workspace('cowork');
    await seed(ws, `${bytes(rows)}\n`);
    const scope = { projectId: ws.id, worktreeId: 'a' };
    const destination = {
      kind: 'archivedContainer' as const,
      projectId: ws.id,
      containerId: 'a',
    };
    const root = join(ws.root, 'archived-containers', 'a');
    const host = createChatStateServiceFixture({
      daemonStorage: true,
      scopeRoute: inProcessScopeRoute(),
    });
    await host.createChat(scope);

    let mcpServers: Array<{
      serverId: string;
      configId: string;
      connectionId?: string;
    }> = [{ serverId: 'srv-a', configId: 'cfg-a' }];
    let captureAttempt = 0;
    const failWipe = true;

    jest
      .spyOn(SessionManager, 'destroyWorktreeSessions')
      .mockResolvedValue(undefined);
    jest
      .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
      .mockResolvedValue(7);
    jest
      .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
      .mockResolvedValue([]);
    jest
      .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
      .mockImplementation(() => undefined);
    jest
      .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
      .mockImplementation(() => undefined);
    const cost = await import('../../cost-index/lifecycle');
    jest.spyOn(cost, 'prepareEntryCostArchive').mockResolvedValue(undefined);
    jest.spyOn(cost, 'finishEntryCostArchive').mockResolvedValue(undefined);
    jest.spyOn(cost, 'captureEntryCostArchive').mockResolvedValue(undefined);
    jest
      .spyOn(
        TelemetrySync.getTelemetrySyncService(),
        'drainWorktreeForDeletion',
      )
      .mockResolvedValue(undefined);
    jest
      .spyOn(McpDefaults, 'readMcpServersBefore')
      .mockImplementation(() => Promise.resolve(mcpServers));
    jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('Main cannot open chat state');
    });
    jest.spyOn(ChatQueue, 'isMainChatQueueAdmitted').mockReturnValue(false);
    const io = await import('../../archive/desktop-archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/desktop-archive-io-engine');
    jest.spyOn(io, 'runArchiveIoRequest').mockImplementation((request) =>
      executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
    );

    const routes = await import('../../canopy-runtime/daemon-chat-scope-route');
    const createChatScopeRoute = routes.createChatScopeRoute;
    const route = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      daemon: async (name, params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        if (name === 'core.chat.scope.deletion.begin' && 'fence' in params)
          return { fenceId: params.fence, expiresAt: T1 } as never;
        if (name === 'core.chat.scope.capture') {
          captureAttempt += 1;
          const key = params._meta?.idempotencyKey;
          if (!key) throw new Error('Expected capture idempotencyKey');
          const append = captureAttempt > 1;
          const result = await withArchiveCaptureWriter(root, key, async () => {
            const saved = await host.repository.captureArchivedScope(
              scope,
              root,
              append,
              await host.repository.scopeStorageMissing(scope),
              {
                check: () => {},
                beforePublish: () => {},
                checkCount: () => {},
              },
            );
            return {
              location: destination,
              capturedChatIds: saved.tabsFile.tabs.map((tab) => tab.id),
              capturedArchiveIds: saved.archivesFile.archived.map(
                (entry) => entry.tab.id,
              ),
            };
          });
          if (captureAttempt === 2) {
            throw new Error('Dropped reply after append selection');
          }
          return result as never;
        }
        if ('wipe' in params && params.wipe) {
          if (failWipe)
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.chat.scope.leaseExpired',
              message: 'Wipe failed after initial publish',
              retry: { kind: 'never' },
            });
          await host.service.deleteScope(scope);
        }
        return { outcome: 'applied', removedChatIds: [] } as never;
      },
    });
    const scopeRouteSpy = jest
      .spyOn(routes, 'createChatScopeRoute')
      .mockReturnValue(route);

    try {
      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toThrow('Wipe failed after initial publish');
      const initialManifest = await readArchivedContainerManifest(ws.id, 'a');
      expect(initialManifest.chatCount).toBe(1);
      expect(initialManifest.projectMcpServers).toEqual(mcpServers);

      await host.repository.transact(
        scope,
        [
          {
            type: 'tab.created',
            tab: {
              id: 'chat-2',
              title: 'Second',
              createdAt: T0,
              messages: [],
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'add-chat-2' },
      );
      mcpServers = [{ serverId: 'srv-b', configId: 'cfg-b' }];

      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);

      expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
      const stored = await new ChatStateV2Backend(
        new ChatStorageV2(root, 'a'),
      ).committedState();
      expect(stored.tabsFile.tabs.map((tab) => tab.id)).toEqual([
        'chat-1',
        'chat-2',
      ]);
      const reconciled = await readArchivedContainerManifest(ws.id, 'a');
      expect(reconciled.chatCount).toBe(2);
      expect(reconciled.archivedChatCount).toBe(0);
      expect(reconciled.projectMcpServers).toBeUndefined();

      await writeFile(
        join(root, 'container.json'),
        `${JSON.stringify(initialManifest, null, 2)}\n`,
        'utf8',
      );
      await writeFile(
        join(root, '.append-intent.json'),
        `${JSON.stringify({
          version: 1,
          createdAt: initialManifest.createdAt,
          projectMcpServers: mcpServers,
        })}\n`,
        'utf8',
      );
      const crashRead = await readArchivedContainerManifest(ws.id, 'a');
      expect(crashRead.chatCount).toBe(2);
      expect(crashRead.archivedChatCount).toBe(0);
      expect(crashRead.projectMcpServers).toBeUndefined();

      mcpServers = [{ serverId: 'srv-c', configId: 'cfg-c' }];
      const refusedRoute = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'darwin',
        daemon: (name, params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          if (name === 'core.chat.scope.deletion.begin' && 'fence' in params)
            return Promise.resolve({
              fenceId: params.fence,
              expiresAt: T1,
            } as never);
          if (name === 'core.chat.scope.capture') {
            return Promise.reject(
              new CanopyOperationError({
                kind: 'permission_denied',
                message: 'Refused retry capture',
                retry: { kind: 'never' },
              }),
            );
          }
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          } as never);
        },
      });
      scopeRouteSpy.mockReturnValue(refusedRoute);
      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toThrow('Refused retry capture');
      await expect(
        stat(join(root, '.append-intent.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      const persistedRaw = JSON.parse(
        await readFile(join(root, 'container.json'), 'utf8'),
      ) as { chatCount: number; projectMcpServers?: unknown };
      expect(persistedRaw.chatCount).toBe(2);
      expect(persistedRaw.projectMcpServers).toBeUndefined();

      await writeFile(
        join(root, 'container.json'),
        `${JSON.stringify(initialManifest, null, 2)}\n`,
        'utf8',
      );
      await writeFile(
        join(root, '.append-intent.json'),
        `${JSON.stringify({
          version: 1,
          createdAt: initialManifest.createdAt,
          projectMcpServers: [{ serverId: 'srv-b', configId: 'cfg-b' }],
        })}\n`,
        'utf8',
      );
      const realFs =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const originalOpenIntent = realFs.open.bind(realFs);
      const intentOpenFail = jest
        .spyOn(realFs, 'open')
        .mockImplementation(async (path, flags, mode) => {
          if (String(path) === join(root, '.append-intent.json')) {
            throw Object.assign(new Error('EBUSY: append intent locked'), {
              code: 'EBUSY',
            });
          }
          return originalOpenIntent(path, flags, mode);
        });
      try {
        await expect(
          commitArchivedContainer({ ...initialManifest, lockedAt: T1 }),
        ).rejects.toMatchObject({ code: 'EBUSY' });
      } finally {
        intentOpenFail.mockRestore();
      }
      await expect(
        stat(join(root, '.append-intent.json')),
      ).resolves.toBeDefined();
      await commitArchivedContainer({ ...initialManifest, lockedAt: T1 });
      await expect(
        stat(join(root, '.append-intent.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      const mergedRaw = JSON.parse(
        await readFile(join(root, 'container.json'), 'utf8'),
      ) as {
        chatCount: number;
        lockedAt?: string;
        projectMcpServers?: unknown;
      };
      expect(mergedRaw.lockedAt).toBe(T1);
      expect(mergedRaw.chatCount).toBe(2);
      expect(mergedRaw.projectMcpServers).toBeUndefined();
      await commitArchivedContainer(reconciled);

      await host.repository.transact(
        scope,
        [
          {
            type: 'tab.created',
            tab: {
              id: 'chat-3',
              title: 'Pending Journal Chat',
              createdAt: T0,
              messages: [
                {
                  id: 'msg-pending-3',
                  role: 'user',
                  timestamp: Date.parse(T0),
                  blocks: [{ type: 'text', text: 'staged pending message' }],
                },
              ],
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'add-chat-3' },
      );
      const realFsPromises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const originalRename = realFsPromises.rename.bind(realFsPromises);
      let faultedLiveIndex = false;
      const interruptedRoute = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'darwin',
        daemon: async (name, params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          if (name === 'core.chat.scope.deletion.begin' && 'fence' in params)
            return { fenceId: params.fence, expiresAt: T1 } as never;
          if (name === 'core.chat.scope.capture') {
            const key = params._meta?.idempotencyKey;
            if (!key) throw new Error('Expected capture idempotencyKey');
            const renameSpy = jest
              .spyOn(realFsPromises, 'rename')
              .mockImplementation(async (from, to) => {
                if (
                  String(to).startsWith(root) &&
                  String(to).endsWith('live-index.json')
                ) {
                  faultedLiveIndex = true;
                  throw Object.assign(new Error('EBUSY: live-index locked'), {
                    code: 'EBUSY',
                  });
                }
                return originalRename(from, to);
              });
            try {
              await withArchiveCaptureWriter(root, key, () =>
                host.repository.captureArchivedScope(scope, root, true, false, {
                  check: () => {},
                  beforePublish: () => {},
                  checkCount: () => {},
                }),
              );
            } finally {
              renameSpy.mockRestore();
            }
          }
          return { outcome: 'applied', removedChatIds: [] } as never;
        },
      });
      scopeRouteSpy.mockReturnValue(interruptedRoute);
      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toBeDefined();
      expect(faultedLiveIndex).toBe(true);
      const pendingJournal = await readFile(
        join(root, 'chat-storage-v2', 'a', 'metadata-journal.jsonl'),
        'utf8',
      );
      expect(pendingJournal.trim().length).toBeGreaterThan(0);
      const pendingManifest = await readArchivedContainerManifest(ws.id, 'a');
      expect(pendingManifest.chatCount).toBe(3);
      const { archivedContainerHoldsChatReadOnly, readArchivedContainerChats } =
        await import('../archived-containers');
      await expect(
        archivedContainerHoldsChatReadOnly(ws.id, 'a', 'chat-3'),
      ).resolves.toBe(true);
      const desktopChats = await readArchivedContainerChats(ws.id, 'a', {
        chatIds: ['chat-3'],
        fullTranscript: true,
      });
      expect(desktopChats.tabs.map((tab) => tab.id)).toEqual([
        'chat-1',
        'chat-2',
        'chat-3',
      ]);
      expect(
        desktopChats.tabs.find((tab) => tab.id === 'chat-3')?.messages,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'msg-pending-3',
            blocks: [{ type: 'text', text: 'staged pending message' }],
          }),
        ]),
      );

      const isWorkEntrySpy = jest
        .spyOn(WorkspaceRegistry, 'isWorkEntryWorkspace')
        .mockReturnValue(false);
      const farFuture = Date.parse(reconciled.expiresAt) + 24 * 60 * 60 * 1_000;
      await expect(
        purgeExpiredArchivedContainersForWorkspace(ws.id, farFuture),
      ).resolves.toBe(0);
      await expect(
        readArchivedContainerManifestIncludingExpired(ws.id, 'a'),
      ).resolves.toMatchObject({ id: 'a', chatCount: 3 });
      isWorkEntrySpy.mockRestore();

      await CoworkWorkEntries.removeWorkEntryRow(ws.id, 'a');
      await expect(
        purgeExpiredArchivedContainersForWorkspace(ws.id, farFuture),
      ).resolves.toBe(1);
      await expect(stat(join(root, 'container.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      jest.restoreAllMocks();
      await host.dispose();
    }
  });

  it('defers layout-mode discard, telemetry drain, and data purge hold until after the daemon confirms the wipe on delete and archive (S27b)', async () => {
    const { withArchiveCaptureWriter } =
      await import('../chat-delta-journal/writer-lock');
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    const WorktreeDataPurgeQueue = await import('../worktree-data-purge-queue');
    const McpDefaults =
      await import('../inherited-plugin-defaults-normalization');
    const cost = await import('../../cost-index/lifecycle');
    const io = await import('../../archive/desktop-archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/desktop-archive-io-engine');
    const routes = await import('../../canopy-runtime/daemon-chat-scope-route');

    for (const operation of ['delete', 'archive'] as const) {
      const entryId = operation === 'delete' ? 'del-entry' : 'arc-entry';
      const rows = [
        {
          id: entryId,
          title: entryId,
          createdAt: T0,
          summary: MISSING_SUMMARY,
        },
      ];
      const ws = workspace('cowork');
      await seed(ws, `${bytes(rows)}\n`);
      const scope = { projectId: ws.id, worktreeId: entryId };
      const destination = {
        kind: 'archivedContainer' as const,
        projectId: ws.id,
        containerId: entryId,
      };
      const root = join(ws.root, 'archived-containers', entryId);
      const host = createChatStateServiceFixture({
        daemonStorage: true,
        scopeRoute: inProcessScopeRoute(),
      });
      await host.createChat(scope);

      const events: string[] = [];
      let failWipe = true;
      let captureCount = 0;

      const commitDiscard = jest.fn(() => {
        events.push('commitDiscard');
        return Promise.resolve();
      });
      const releaseModeHold = jest.fn(() => {
        events.push('releaseModeHold');
      });
      jest
        .spyOn(panelLayoutModePersistenceStore, 'suspendForCleanup')
        .mockResolvedValue({
          commitDiscard,
          release: releaseModeHold,
        });
      const drainTelemetry = jest
        .spyOn(
          TelemetrySync.getTelemetrySyncService(),
          'drainWorktreeForDeletion',
        )
        .mockImplementation(() => {
          events.push('drainTelemetry');
          return Promise.resolve();
        });
      const holdWorktreeData = jest
        .spyOn(WorktreeDataPurgeQueue, 'holdWorktreeDataForCleanup')
        .mockImplementation(() => {
          events.push('holdWorktreeData');
          return Promise.resolve((): void => {
            events.push('releaseWorktreeDataHold');
          });
        });
      jest
        .spyOn(SessionManager, 'destroyWorktreeSessions')
        .mockResolvedValue(undefined);
      jest
        .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
        .mockResolvedValue(7);
      jest
        .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
        .mockResolvedValue([]);
      jest
        .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
        .mockImplementation(() => undefined);
      jest
        .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
        .mockImplementation(() => undefined);
      jest
        .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
        .mockResolvedValue('prepared');
      jest
        .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
        .mockResolvedValue(false);
      jest
        .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
        .mockResolvedValue(undefined);
      jest.spyOn(cost, 'prepareEntryCostArchive').mockResolvedValue(undefined);
      jest.spyOn(cost, 'finishEntryCostArchive').mockResolvedValue(undefined);
      jest.spyOn(cost, 'captureEntryCostArchive').mockResolvedValue(undefined);
      jest.spyOn(McpDefaults, 'readMcpServersBefore').mockResolvedValue([]);
      jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
        throw new Error('Main cannot open chat state');
      });
      jest.spyOn(ChatQueue, 'isMainChatQueueAdmitted').mockReturnValue(false);
      jest.spyOn(io, 'runArchiveIoRequest').mockImplementation((request) =>
        executeArchiveIoRequest(request, new AbortController().signal, {
          progress: () => {},
          child: { started: () => {}, exited: () => {} },
        }),
      );

      const createChatScopeRoute = routes.createChatScopeRoute;
      const route = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'darwin',
        daemon: async (name, params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          if (name === 'core.chat.scope.deletion.begin' && 'fence' in params)
            return { fenceId: params.fence, expiresAt: T1 } as never;
          if (name === 'core.chat.scope.capture') {
            captureCount += 1;
            const key = params._meta?.idempotencyKey;
            if (!key) throw new Error('Expected capture idempotencyKey');
            const append = captureCount > 1;
            const result = await withArchiveCaptureWriter(
              root,
              key,
              async () => {
                const saved = await host.repository.captureArchivedScope(
                  scope,
                  root,
                  append,
                  await host.repository.scopeStorageMissing(scope),
                  {
                    check: () => {},
                    beforePublish: () => {},
                    checkCount: () => {},
                  },
                );
                return {
                  location: destination,
                  capturedChatIds: saved.tabsFile.tabs.map((tab) => tab.id),
                  capturedArchiveIds: saved.archivesFile.archived.map(
                    (entry) => entry.tab.id,
                  ),
                };
              },
            );
            events.push('capture');
            return result as never;
          }
          if ('wipe' in params && params.wipe) {
            if (failWipe) {
              events.push('wipe-failed');
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.chat.scope.leaseExpired',
                message: 'Wipe failed after container publish',
                retry: { kind: 'never' },
              });
            }
            await host.service.deleteScope(scope);
            events.push('wipe-confirmed');
          }
          return { outcome: 'applied', removedChatIds: [] } as never;
        },
      });
      jest.spyOn(routes, 'createChatScopeRoute').mockReturnValue(route);

      const runOperation = (): Promise<unknown> =>
        operation === 'delete'
          ? deleteWorkEntry({ workspaceId: ws.id, entryId })
          : archiveWorkEntry({ workspaceId: ws.id, entryId });

      try {
        await expect(runOperation()).rejects.toThrow(
          'Wipe failed after container publish',
        );
        expect(commitDiscard).not.toHaveBeenCalled();
        expect(drainTelemetry).not.toHaveBeenCalled();
        expect(holdWorktreeData).not.toHaveBeenCalled();
        expect(releaseModeHold).toHaveBeenCalledTimes(1);

        events.length = 0;
        failWipe = false;
        await runOperation();
        expect(commitDiscard).toHaveBeenCalledTimes(1);
        expect(drainTelemetry).toHaveBeenCalledTimes(1);
        expect(holdWorktreeData).toHaveBeenCalledTimes(1);
        const wipeIndex = events.indexOf('wipe-confirmed');
        expect(wipeIndex).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('commitDiscard')).toBeGreaterThan(wipeIndex);
        expect(events.indexOf('drainTelemetry')).toBeGreaterThan(wipeIndex);
        expect(events.indexOf('holdWorktreeData')).toBeGreaterThan(wipeIndex);
      } finally {
        jest.restoreAllMocks();
        await host.dispose();
      }
    }
  }, 30000);
});

registerChatHistoryLegacySuite();
registerFlatChatSplitSuite(dataRoot);
registerCoworkCreateFolderLimitSuite(dataRoot);

describe('CAN-9908 standalone-chat:init and standalone-chat:resume-archive on core-daemon', () => {
  const historyQuery = jest
    .fn<Promise<unknown>, [string, unknown?]>()
    .mockImplementation((operation: string) =>
      operation === 'core.chat.history.records.page'
        ? Promise.resolve({ records: [] })
        : Promise.reject(new Error(`Unexpected daemon query: ${operation}`)),
    );
  const platformMock = jest.requireMock<{
    hostPlatformOperatingSystem: jest.Mock;
  }>('@canopy/core-platform');
  let latchedSpy: jest.SpyInstance<boolean, []>;
  beforeEach(() => {
    latchedSpy = jest
      .spyOn(DaemonHealth.getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
  });
  afterEach(() => {
    latchedSpy.mockRestore();
    platformMock.hostPlatformOperatingSystem.mockImplementation(
      jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
        .hostPlatformOperatingSystem,
    );
  });

  test.each(['darwin', 'linux', 'win32'] as const)(
    'routes standalone-chat:init and standalone-chat:resume-archive through core-daemon on %s without in-process fallback',
    async (platform) => {
      const ws = workspace('cowork');
      await seed(ws, bytes([{ id: 'entry-dest', createdAt: T0 }]));
      const instruction = jest
        .fn<Promise<unknown>, [string, unknown, unknown?]>()
        .mockImplementation((operation: string) => {
          if (operation === 'core.chat.standalone.init') {
            return Promise.resolve({
              workspaceId: ws.id,
              workspaceType: 'cowork',
              prunedLegacyCount: 0,
              prunedUnifiedCount: 0,
            });
          }
          if (operation === 'core.chat.history.scaffold') {
            return Promise.resolve({ ready: true });
          }
          if (operation === 'core.chat.history.archive.resume') {
            return Promise.resolve({
              tab: {
                id: 'resumed-tab-1',
                title: 'Resumed archive',
                createdAt: T1,
                messages: [
                  {
                    id: 'msg-1',
                    role: 'user',
                    timestamp: Date.parse(T1),
                    blocks: [{ type: 'text', text: 'hello' }],
                  },
                ],
              },
              installed: true,
            });
          }
          return Promise.reject(
            new Error(`Unexpected daemon instruction: ${operation}`),
          );
        });

      platformMock.hostPlatformOperatingSystem.mockReturnValue(platform);
      jest
        .spyOn(AgentHostRoute, 'selectAgentHostRoute')
        .mockReturnValue('daemon');
      const daemonAccess = jest.requireActual<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      jest
        .spyOn(DaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: dataRoot,
        });
      jest.spyOn(DaemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: { instruction, query: historyQuery },
        }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
        throw new Error('Main must not open ChatStateService on daemon route');
      });

      try {
        jest.mocked(registerIpcHandler).mockClear();
        registerStandaloneChatHandlers();
        const findHandler = (
          channel: string,
        ): ((req: unknown) => Promise<unknown>) => {
          const call = jest
            .mocked(registerIpcHandler)
            .mock.calls.find(([registered]) => registered === channel);
          const fn = call?.[1];
          if (typeof fn !== 'function')
            throw new Error(`No handler for ${channel}`);
          return (req: unknown) =>
            Reflect.apply(fn, undefined, [undefined, req]) as Promise<unknown>;
        };

        await findHandler(IPC_CHANNELS.standaloneChatInit)(ws.id);
        expect(instruction).toHaveBeenCalledWith('core.chat.standalone.init', {
          projectId: ws.id,
        });

        const resumed = await findHandler(
          IPC_CHANNELS.standaloneChatResumeArchive,
        )({
          projectId: ws.id,
          chatId: 'archived-chat-1',
          mode: 'resume',
          destinationEntryId: 'entry-dest',
        });
        expect(instruction).toHaveBeenCalledWith(
          'core.chat.history.archive.resume',
          expect.objectContaining({
            projectId: ws.id,
            chatId: 'archived-chat-1',
            mode: 'resume',
            destinationEntryId: 'entry-dest',
          }),
          expect.anything(),
        );
        expect(resumed).toMatchObject({
          tab: {
            id: 'resumed-tab-1',
            title: 'Resumed archive',
          },
        });
      } finally {
        jest.restoreAllMocks();
      }
    },
  );

  test('fails closed with zero in-process fallback when core-daemon is unreachable', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry-dest', createdAt: T0 }]));
    platformMock.hostPlatformOperatingSystem.mockReturnValue('darwin');
    jest
      .spyOn(AgentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('daemon');
    jest.spyOn(DaemonAccess, 'getElectronDaemonFilesContext').mockRejectedValue(
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Daemon unavailable',
        retry: { kind: 'same_request' },
      }),
    );
    const chatStateSpy = jest
      .spyOn(ChatState, 'getChatStateService')
      .mockImplementation(() => {
        throw new Error('Main must not open ChatStateService on fallback');
      });

    try {
      jest.mocked(registerIpcHandler).mockClear();
      registerStandaloneChatHandlers();
      const findHandler = (
        channel: string,
      ): ((req: unknown) => Promise<unknown>) => {
        const call = jest
          .mocked(registerIpcHandler)
          .mock.calls.find(([registered]) => registered === channel);
        const fn = call?.[1];
        if (typeof fn !== 'function')
          throw new Error(`No handler for ${channel}`);
        return (req: unknown) =>
          Reflect.apply(fn, undefined, [undefined, req]) as Promise<unknown>;
      };

      await expect(
        findHandler(IPC_CHANNELS.standaloneChatInit)(ws.id),
      ).rejects.toThrow();
      await expect(
        findHandler(IPC_CHANNELS.standaloneChatResumeArchive)({
          projectId: ws.id,
          chatId: 'archived-chat-1',
          mode: 'resume',
          destinationEntryId: 'entry-dest',
        }),
      ).rejects.toThrow();
      expect(chatStateSpy).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  function standaloneDaemonHarness(
    platform: 'darwin' | 'linux' | 'win32',
    instruction: jest.Mock<Promise<unknown>, [string, unknown, unknown?]>,
  ): (channel: string) => (req: unknown) => Promise<unknown> {
    platformMock.hostPlatformOperatingSystem.mockReturnValue(platform);
    jest
      .spyOn(AgentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('daemon');
    const daemonAccess = jest.requireActual<typeof DaemonAccess>(
      '../../canopy-runtime/electron-daemon-access',
    );
    jest
      .spyOn(DaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        canonicalDataRoot: dataRoot,
      });
    jest.spyOn(DaemonAccess, 'getElectronDaemonConnections').mockReturnValue({
      get: jest
        .fn()
        .mockResolvedValue({ client: { instruction, query: historyQuery } }),
    } as unknown as ReturnType<
      typeof daemonAccess.getElectronDaemonConnections
    >);
    jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('Main must not open ChatStateService on daemon route');
    });
    jest.mocked(registerIpcHandler).mockClear();
    registerStandaloneChatHandlers();
    return (channel) => {
      const call = jest
        .mocked(registerIpcHandler)
        .mock.calls.find(([registered]) => registered === channel);
      const fn = call?.[1];
      if (typeof fn !== 'function')
        throw new Error(`No handler for ${channel}`);
      return (req) =>
        Reflect.apply(fn, undefined, [undefined, req]) as Promise<unknown>;
    };
  }

  const resumedPortable = {
    id: 'resumed-tab-2',
    title: 'Resumed archive',
    createdAt: T1,
    messages: [
      {
        id: 'msg-image',
        role: 'user',
        timestamp: Date.parse(T1),
        blocks: [{ type: 'image', mediaType: 'image/png' }],
      },
    ],
  };
  const resumeRequest = (destinationEntryId: string): unknown => ({
    projectId: 'placeholder',
    chatId: 'archived-chat-2',
    mode: 'resume',
    destinationEntryId,
  });

  test('init seeds the managed home in main after core-daemon admits the workspace, and gates memory import on the registry only', async () => {
    const ws = workspace('cowork');
    const stranger = workspace('unregistered');
    await mkdir(stranger.root, { recursive: true });
    const instruction = jest
      .fn<Promise<unknown>, [string, unknown, unknown?]>()
      .mockImplementation((_operation: string, params: unknown) =>
        Promise.resolve({
          workspaceId: (params as { projectId: string }).projectId,
          workspaceType: 'cowork',
          prunedLegacyCount: 0,
          prunedUnifiedCount: 0,
        }),
      );
    const enqueue = jest
      .spyOn(MemoryImportJob, 'enqueueWorkspaceLocalMemoryImportBatch')
      .mockResolvedValue(undefined as never);
    try {
      const handler = standaloneDaemonHarness('linux', instruction);
      await handler(IPC_CHANNELS.standaloneChatInit)(ws.id);
      await expect(
        readFile(join(ws.root, 'home', 'CLAUDE.md'), 'utf8'),
      ).resolves.toEqual(expect.any(String));
      await expect(
        stat(join(ws.root, 'home', '.canopy', 'notes')),
      ).resolves.toBeDefined();

      enqueue.mockClear();
      await handler(IPC_CHANNELS.standaloneChatInit)(stranger.id).catch(
        () => undefined,
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(enqueue).not.toHaveBeenCalledWith(stranger.id);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('init while core-daemon is marked down resolves without opening a session or writing', async () => {
    const ws = workspace('cowork');
    await mkdir(ws.root, { recursive: true });
    const instruction = jest
      .fn<Promise<unknown>, [string, unknown, unknown?]>()
      .mockRejectedValue(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'Daemon unavailable',
          retry: { kind: 'same_request' },
        }),
      );
    const rebuild = jest.spyOn(HistoryIndex, 'rebuildHistoryIndex');
    const enqueue = jest
      .spyOn(MemoryImportJob, 'enqueueWorkspaceLocalMemoryImportBatch')
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(DaemonHealth.getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(true);
    try {
      const handler = standaloneDaemonHarness('darwin', instruction);
      jest.mocked(DaemonAccess.getElectronDaemonConnections).mockClear();
      await expect(
        handler(IPC_CHANNELS.standaloneChatInit)(ws.id),
      ).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(DaemonAccess.getElectronDaemonConnections).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
      expect(rebuild).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      await expect(readdir(ws.root)).resolves.toEqual([]);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('init refused by core-daemon seeds no home and still rebuilds the history index', async () => {
    const ws = workspace('cowork');
    await mkdir(ws.root, { recursive: true });
    const instruction = jest
      .fn<Promise<unknown>, [string, unknown, unknown?]>()
      .mockRejectedValue(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.chat.standalone.invalidState',
          message: 'The workspace configuration must be a regular file.',
          retry: { kind: 'never' },
        }),
      );
    const rebuild = jest.spyOn(HistoryIndex, 'rebuildHistoryIndex');
    try {
      const handler = standaloneDaemonHarness('darwin', instruction);
      await expect(
        handler(IPC_CHANNELS.standaloneChatInit)(ws.id),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.standalone.invalidState' },
      });
      await expect(stat(join(ws.root, 'home'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(rebuild).toHaveBeenCalledWith(ws.id);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('resume returns the installed tab from canonical daemon state, with one idempotency key across the outcome-unknown replay', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry-dest', createdAt: T0 }]));
    let resumeCalls = 0;
    const instruction = jest
      .fn<Promise<unknown>, [string, unknown, unknown?]>()
      .mockImplementation((operation: string) => {
        if (operation !== 'core.chat.history.archive.resume')
          return Promise.reject(new Error(`Unexpected ${operation}`));
        resumeCalls += 1;
        return resumeCalls === 1
          ? Promise.reject(new CanopyOutcomeUnknownError())
          : Promise.resolve({ tab: resumedPortable, installed: true });
      });
    const canonical = {
      id: resumedPortable.id,
      title: resumedPortable.title,
      createdAt: T1,
      messages: [],
      transcriptLoaded: false,
      model: 'claude-opus',
      modelConfig: { speed: 'fast' },
      approvalMode: 'auto',
    };
    const getState = jest.fn().mockResolvedValue({
      tabsFile: { version: 1, activeTabId: canonical.id, tabs: [canonical] },
    });
    jest
      .spyOn(ChatStateIpc, 'getChatStateCommandPort')
      .mockReturnValue({ getState } as unknown as ReturnType<
        typeof ChatStateIpc.getChatStateCommandPort
      >);
    try {
      const handler = standaloneDaemonHarness('win32', instruction);
      const resumed = await handler(IPC_CHANNELS.standaloneChatResumeArchive)({
        ...(resumeRequest('entry-dest') as object),
        projectId: ws.id,
      });
      expect(resumed).toEqual({ tab: canonical });
      expect(getState).toHaveBeenCalledWith({
        projectId: ws.id,
        worktreeId: 'entry-dest',
      });
      const keys = instruction.mock.calls
        .filter(
          ([operation]) => operation === 'core.chat.history.archive.resume',
        )
        .map(
          ([, , options]) =>
            (options as { metadata: { idempotencyKey: string } }).metadata
              .idempotencyKey,
        );
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('resume never fails once the daemon installed the tab, even when display projection and the canonical read fail', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry-dest', createdAt: T0 }]));
    const instruction = jest
      .fn<Promise<unknown>, [string, unknown, unknown?]>()
      .mockResolvedValue({
        tab: { ...resumedPortable, messages: 'not-rows' },
        installed: true,
      });
    jest.spyOn(ChatStateIpc, 'getChatStateCommandPort').mockReturnValue({
      getState: jest.fn().mockRejectedValue(new Error('read failed')),
    } as unknown as ReturnType<typeof ChatStateIpc.getChatStateCommandPort>);
    try {
      const handler = standaloneDaemonHarness('linux', instruction);
      await expect(
        handler(IPC_CHANNELS.standaloneChatResumeArchive)({
          ...(resumeRequest('entry-dest') as object),
          projectId: ws.id,
        }),
      ).resolves.toEqual({
        tab: {
          id: resumedPortable.id,
          title: resumedPortable.title,
          createdAt: T1,
          messages: [],
        },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
    } finally {
      jest.restoreAllMocks();
    }
  });
});

describe("a chat's Work Entry once core-daemon owns chats (CAN-9913)", () => {
  type Scope = { projectId: string; worktreeId: string };
  let chats: ReturnType<typeof createChatStateServiceFixture>;
  beforeEach(() => {
    chats = createChatStateServiceFixture({
      canonicalPaths: true,
      daemonStorage: true,
      stubDaemonScope: true,
    });
    jest
      .spyOn(DaemonChatPorts, 'resolveDaemonChatTabsFilePath')
      .mockImplementation(getWorkspaceChatTabsFilePath);
    const reads = createDaemonChatReadsModule({
      getRepository: () => chats.repository,
      dataRoot,
    });
    const snapshot = reads.handlers.queries['core.chat.snapshot.get'];
    if (!snapshot) throw new Error('Expected the snapshot read');
    jest
      .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
      .mockReturnValue({
        daemonChatStatePort: {},
        query: (
          operation: string,
          params: { scope: { workspaceId: string; worktreeId: string } },
          { caller }: { caller: CanopyCallerDescriptor },
        ): Promise<unknown> => {
          expect(operation).toBe('core.chat.snapshot.get');
          return Promise.resolve(
            snapshot(params, {
              caller,
              requestId: randomUUID(),
              metadata: {},
              signal: new AbortController().signal,
            }),
          );
        },
      } as unknown as ReturnType<
        typeof DesktopRuntime.getActiveDesktopRuntimeIfAccepting
      >);
  });
  afterEach(() => chats.dispose());

  const tab = (
    id: string,
  ): { id: string; title: string; createdAt: string; messages: never[] } => ({
    id,
    title: id,
    createdAt: T0,
    messages: [],
  });
  const addLive = (scope: Scope, id: string): Promise<unknown> =>
    chats.repository.transact(scope, [{ type: 'tab.created', tab: tab(id) }], {
      source: 'renderer-command',
      mutationId: randomUUID(),
    });
  const addArchived = (scope: Scope, id: string): Promise<unknown> =>
    chats.repository.transact(
      scope,
      [
        {
          type: 'archive.upserted',
          entry: {
            tab: { ...tab(id), providerType: 'claude' },
            archivedAt: T1,
            turnCount: 1,
            unread: false,
          },
        },
      ],
      { source: 'renderer-command', mutationId: randomUUID() },
    );

  async function entries(): Promise<{
    ws: Workspace;
    first: Scope;
    second: Scope;
  }> {
    const ws = workspace('cowork');
    await seed(
      ws,
      bytes(['unused', 'first', 'second'].map((id) => ({ id, createdAt: T0 }))),
    );
    return {
      ws,
      first: { projectId: ws.id, worktreeId: 'first' },
      second: { projectId: ws.id, worktreeId: 'second' },
    };
  }

  test('counts an entry with no chat storage as empty', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'unused', createdAt: T0 }]));
    await expect(resolveWorkEntryForChat(ws.id, 'deleted')).resolves.toEqual({
      entryId: null,
      archivedInEntryId: null,
    });
  });

  test('finds a live chat whose saved summary is out of date', async () => {
    const { ws, first } = await entries();
    await addLive(first, 'live');
    await listWorkEntries(ws.id);
    expect(await raw(ws)).toContain('"id": "live"');
    await addLive(first, 'later');
    await expect(resolveWorkEntryForChat(ws.id, 'live')).resolves.toEqual({
      entryId: 'first',
      archivedInEntryId: null,
    });
  });

  test('prefers a live chat in a later entry to an archived one in an earlier entry', async () => {
    const { ws, first, second } = await entries();
    await addArchived(first, 'both');
    await addLive(second, 'both');
    await expect(resolveWorkEntryForChat(ws.id, 'both')).resolves.toEqual({
      entryId: 'second',
      archivedInEntryId: null,
    });
  });

  test('fails the lookup when one entry cannot be read, never answering deleted', async () => {
    const { ws, first } = await entries();
    await addLive(first, 'live');
    const none = { entryId: null, archivedInEntryId: null };
    await expect(resolveWorkEntryForChat(ws.id, 'deleted')).resolves.toEqual(
      none,
    );
    const manifest = join(ws.root, 'chat-storage-manifests', 'second.json');
    await writeFile(manifest, '{"version":2}');
    try {
      await expect(resolveWorkEntryForChat(ws.id, 'deleted')).rejects.toThrow(
        'Chat state read failed.',
      );
    } finally {
      await unlink(manifest);
    }
  });
});

describe("an entry's source, as the window gets it from core-daemon", () => {
  const ENTRY_ID = '00000000-0000-4000-8000-00000000e001';
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'window-1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const entry = {
    entry: { entryId: ENTRY_ID, origin: { kind: 'chat', chatId: 'chat-1' } },
    sourceAvailability: 'archived',
    history: null,
  };

  test.each([
    [
      'where it opens',
      {
        source: {
          availability: 'archived',
          target: {
            kind: 'chat',
            projectId: 'app-advisor',
            worktreeId: 'advisor-1',
            chatId: 'chat-1',
            archived: true,
          },
        },
      },
    ],
    ['nothing to open', { source: { availability: 'deleted', target: null } }],
    ['one that could not be checked', { source: null }],
    ['none, from an older core-daemon', {}],
  ])('shows the entry and %s', async (_name, answered) => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'first', createdAt: T0 }]));
    jest
      .spyOn(LedgerLifecycle, 'ledgerDatabaseMayExist')
      .mockResolvedValue(true);
    jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
    const query = jest.fn().mockResolvedValue({ ...entry, ...answered });
    await expect(
      getLedgerEntryForView({ query }, WINDOW, {
        scope: { projectId: ws.id, worktreeId: 'first' },
        entryId: ENTRY_ID,
      }),
    ).resolves.toEqual({
      status: 'ok',
      value: { entry, source: 'source' in answered ? answered.source : null },
    });
    expect(query.mock.calls).toEqual([
      [
        'core.ledger.entry.get',
        { entryId: ENTRY_ID, revision: 2, includeHistory: true },
        {
          caller: expect.objectContaining({
            grants: ['core.ledger.read'],
          }) as unknown,
        },
      ],
    ]);
  });
});
