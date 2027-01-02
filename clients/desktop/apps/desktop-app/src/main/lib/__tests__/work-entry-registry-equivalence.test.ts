import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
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
  writeFile,
} from 'node:fs/promises';
import { BrowserWindow } from 'electron';

import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ChatTabsFile,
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

import {
  CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  WorkEntryRegistryRevisionConflictError,
  workEntryRegistryRevision,
  withWorkEntryRegistryLock,
} from '@canopy/core-runtime/node/work-entries';
import {
  removeWorkspaceDirectoryAfterRecordRemoval,
  removeWorkspaceNonW5Children,
} from '../w5-workspace-directory-removal';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
} from '@canopy/core-client/outcome';
import * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as AgentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import * as ChatStateIpc from '../../ipc/chat-state';
import * as MemoryImportJob from '../../memory/local/import/import-job';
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
import { ChatStorageV2 } from '../chat-storage-v2';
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
import * as CoworkMigrationMap from '../cowork-migration-map';
import {
  COWORK_WORKSPACES_MIGRATION_KEY,
  migrateStandaloneChatToCowork,
  moveHistoryDirs,
} from '../cowork-migration';
import * as CoworkRecords from '../cowork-workspace-records';
import { setAwaitedCoworkTabs } from '../cowork-late-tabs';
import * as ChatPluginRoute from '../daemon-chat-plugin-route';
import { ensureCoworkHomeScaffold } from '../chat-project-utils';
import {
  moveHistoryChatToDaemon,
  restoreRetiredHistory,
} from '../legacy-history-retirement';
import * as MainLogging from '../main-process-logging';
import { hasMigrationRun } from '../migrations';
import { createMigrationsLastGoodPath } from '../migrations-file-paths';
import * as HistoryIndex from '../standalone-history-index';
import { workEntryReuseFingerprint } from '@canopy/core-runtime/node/work-entries/registry';
import { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { createDaemonChatBundleModule } from '../../../../../core-daemon/src/chat-host-bundle';
import * as DaemonChatPorts from '../../../../../core-daemon/src/chat-host-ports';
import { createDaemonChatReadsModule } from '../../../../../core-daemon/src/chat-host-reads';
import { DAEMON_CHAT_REPOSITORY_OPTIONS } from '../../../../../core-daemon/src/chat-host-repository-options';
import {
  addFormat4OnlyContent,
  FORMAT_4_ONLY_CONTENT,
  FORMAT_4_ONLY_TEXT,
  readFormat4OnlyContent,
} from '../../../../../core-daemon/src/__tests__/format4-archive-fixtures';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import { historyDaemonForGolden } from '../../__tests__/helpers/chat-history-daemon';
import {
  DAEMON_CHAT_HISTORY_READ_PLATFORMS,
  historyMayHoldSharedRun,
  historyMessages,
  historyRecords,
} from '../../canopy-runtime/daemon-chat-history-reads';
import {
  DAEMON_CHAT_HISTORY_WRITE_PLATFORMS,
  migrateChatHistoryOnDaemon,
  pruneChatHistoryOnDaemon,
  pruneChatHistorySelectionsOnDaemon,
  scaffoldChatHistoryOnDaemon,
} from '../../canopy-runtime/daemon-chat-history-route';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import * as DesktopRuntime from '../../canopy-runtime/desktop-runtime';
import { getFeatureFlagService } from '../../feature-flags';
import { getLedgerEntryForView } from '../../ipc/ledger';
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
import * as ScopeQueue from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as ChatQueue from '../../services/chat-queue-service';
import * as ChatState from '../../services/chat-state-service';
import * as WorkspaceRegistry from '../workspace-registry';
import { workEntryRepository } from '../work-entry-repository';
import { runWithWorktreeArchiveDeletionLifecycle } from '../worktree-service';
import { createChatScopeRoute } from '../../canopy-runtime/daemon-chat-scope-route';

import { archiveWorkEntry } from '../work-entry-archive';
import {
  deleteWorkEntry,
  withWorkEntryDeletionRetirement,
} from '../work-entry-delete';
import * as McpDefaults from '../inherited-plugin-defaults-normalization';
import { purgeExpiredArchivedContainersForWorkspace } from '../archived-container-retention';
import {
  keepPortableEvidence,
  projectPortableChatIndexes,
} from '@canopy/core-runtime/node/chat/storage/portable-chat-filter';

import * as BrowserLifecycle from '../../browser/browser-profile-lifecycle';
import * as Watchers from '../../app-advisor/watchers';
import * as LedgerLifecycle from '../../ledger/lifecycle';
import * as StandaloneChatService from '../../services/standalone-chat-service';
import * as WorkspaceTargetExclusion from '../workspace-target-exclusion';
import * as CoworkWorkEntries from '../cowork-work-entries';
import {
  withArchiveCaptureReservation,
  withArchiveCaptureWriter,
} from '../chat-delta-journal/writer-lock';
import { PrimaryChatProtectedError } from '../../bots/primary-chat';
import { READ_ONLY_SCOPE_ERROR } from '../read-only-scope';
import {
  archivedContainerHoldsChatReadOnly,
  beginArchivedContainerCapture,
  commitArchivedContainer,
  listArchivedContainerManifests,
  readArchivedContainerChats,
  readArchivedContainerManifest,
} from '../archived-containers';
import { createArchivedContainerTiming } from '../archived-container-retention';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../../canopy-runtime/runtime-cause-error';

import * as WorkEntryRoute from '../../canopy-runtime/daemon-work-entry-route';
import { DESKTOP_WORK_ENTRY_HOST } from '../../canopy-runtime/core-work-entry-adapter';
import { registerSidebarItemGroupHandlers } from '../../ipc/sidebar-item-groups';
import { registerDaemonSidebarGroupListRouteSuite } from '../../canopy-runtime/__tests__/daemon-sidebar-group-list-route-suite';
import { initializeSidebarItemGroups } from '../../services/sidebar-item-groups-service';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import { runWithSidebarGroupCommitOptions } from '../../canopy-runtime/core-sidebar-group-adapter';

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
  type RemovalFaults,
  type RemovalRoute,
} from './fixtures/work-entry-removal-trace';
import { legacyW5StorageControls } from './fixtures/w5-legacy-storage';
import { registerChatHistoryLegacySuite } from './fixtures/chat-history-legacy-suite';
import { registerFlatChatSplitSuite } from './fixtures/flat-chat-split-suite';
import { registerCoworkCreateFolderLimitSuite } from './cowork-create-folder-limit-suite';
import { afterSave } from '../../canopy-runtime/electron-daemon-worktree-settings-access';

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

const T0 = '2026-11-20T10:00:00.000Z';
const T1 = '2026-11-20T11:00:00.000Z';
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

function partial<T>(parts: object): T;
function partial(parts: object): unknown {
  const made: unknown = Object.assign(Object.create(null), parts);
  return made;
}
function missing(error: unknown): void {
  if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
}
async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    (error: unknown): boolean => {
      missing(error);
      return false;
    },
  );
}
async function writeFiles(
  dir: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text, 'utf8');
  }
}
async function until(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 400 && !condition(); tick += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected a rejection');
}
async function payload(
  promise: Promise<unknown>,
): Promise<CanopyOperationError['payload']> {
  try {
    await promise;
  } catch (error) {
    if (
      error instanceof CanopyOperationError ||
      error instanceof CanopyClientError
    )
      return error.payload;
    throw error;
  }
  throw new Error('Expected a typed refusal');
}
async function typed(
  promise: Promise<unknown>,
): Promise<{ kind: string; code: string | undefined; retry: unknown }> {
  const { kind, code, retry } = await payload(promise);
  return { kind, code, retry };
}

type Kind = 'cowork' | 'app-advisor' | 'bot' | 'unregistered';
interface Workspace {
  id: string;
  root: string;
}
jest.setTimeout(30_000);
let serial = 0;
const registered = new Map<string, 'cowork' | 'single-repo'>();
function register(id?: string, type?: 'cowork' | 'single-repo'): void {
  if (id && type) registered.set(id, type);
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map(registered),
    new Map([...registered.keys()].map((known) => [known, null])),
    { completeIndex: true },
  );
}
function workspace(kind: Kind): Workspace {
  serial += 1;
  if (kind === 'cowork' || kind === 'unregistered') {
    const id = `${kind}-${String(serial)}`;
    register(id, kind === 'cowork' ? kind : undefined);
    return { id, root: join(dataRoot, 'workspaces', id) };
  }
  register();
  const id =
    kind === 'app-advisor'
      ? 'app-advisor'
      : `bot--01jqrstvwxyz${String(serial).padStart(14, '0')}`;
  const botId = botIdForProjectId(id);
  if (kind === 'bot' && botId)
    mockAdmittedBots.push({ botId, kind: 'custom', deletedAt: null });
  return { id, root: join(dataRoot, 'app-workspaces', id) };
}
async function whileKnownAs<T>(
  olderId: string,
  id: string,
  then: () => Promise<T>,
): Promise<T> {
  await writeCoworkMigrationMap({ [olderId]: id });
  try {
    return await then();
  } finally {
    await writeCoworkMigrationMap({});
    coworkMigrationMapTestExports.resetCache();
  }
}
function codeWorkspace(): string {
  const id = `code-${String(serial)}`;
  register(id, 'single-repo');
  return id;
}

const registryPath = (ws: Workspace): string =>
  join(ws.root, 'work-entries.json');
const bytes = (entries: object[]): string =>
  JSON.stringify({ version: 1, entries }, null, 2);
const raw = (ws: Workspace): Promise<string> =>
  readFile(registryPath(ws), 'utf8');
const seed = (ws: Workspace, text: string): Promise<void> =>
  writeFiles(ws.root, { 'work-entries.json': text });
const strays = async (ws: Workspace): Promise<string[]> =>
  (await readdir(ws.root)).filter((name) => name.endsWith('.tmp'));

const chatTabs = (id: string, title: string, extra = {}): ChatTabsFile => ({
  version: 1,
  activeTabId: id,
  tabs: [{ id, title, createdAt: T0, messages: [], ...extra }],
});

function send(channel: string, request: unknown): Promise<unknown> {
  const handler = jest
    .mocked(registerIpcHandler)
    .mock.calls.findLast(([registered]) => registered === channel)?.[1];
  if (!handler) throw new Error(`No ${channel} handler`);
  return Promise.resolve(
    Reflect.apply(handler, undefined, [{ sender: { id: 1 } }, request]),
  );
}

const desktop = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'work-entry-test',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
} as const;
const UNTRUSTED_CALLERS: CanopyCallerDescriptor[] = [
  {
    ...desktop,
    clientInstanceId: 'portal-session:session-1',
    interfaceKind: 'portal',
    grants: ['core.worktree.read'],
  },
  {
    ...desktop,
    clientInstanceId: 'agent-action:chat-1',
    interfaceKind: 'mcp',
    grants: ['core.workspace.read', 'core.worktree.read'],
  },
  {
    ...desktop,
    principalId: 'local-desktop-renderer:main',
    grants: ['core.workspace.read', 'core.worktree.read'],
  },
  {
    ...desktop,
    principalId: 'remote-device:device-1',
    grants: ['core.update.read', 'core.update.write'],
  },
];
function instruct(
  operation: string,
  params: object,
  options: { caller?: CanopyCallerDescriptor; key?: string } = {},
): Promise<unknown> {
  const runtime = getActiveDesktopRuntime();
  const caller = options.caller ?? {
    ...desktop,
    grants: ['core.workEntry.write', 'core.sidebar.write'],
  };
  const metadata = { idempotencyKey: options.key ?? randomUUID() };
  const perform: unknown = Reflect.get(runtime, 'instruction');
  if (typeof perform !== 'function') throw new Error('No instructions.');
  return Promise.resolve<unknown>(
    Reflect.apply(perform, runtime, [operation, params, { caller, metadata }]),
  );
}

function desktopRuntime(registerHandlers: () => void): void {
  let runtime: ReturnType<typeof createDesktopRuntime>;
  beforeEach(() => {
    const health = DaemonHealth.getElectronDaemonHealth();
    jest
      .spyOn(DaemonAccess.getElectronDaemonConnections(), 'get')
      .mockRejectedValue(new Error('No background service in this test.'));
    jest.spyOn(health, 'setConsumerEnabled').mockReturnValue(undefined);
    jest.spyOn(health, 'isLatched').mockReturnValue(false);
    jest.spyOn(health, 'noteFallback').mockReturnValue(undefined);
    runtime = createDesktopRuntime();
    registerHandlers();
  });
  afterEach(() => runtime.shutdown());
}

function backgroundService(): {
  readonly sent: {
    name: string;
    params: object;
    key: string;
    deadlineAt?: string;
  }[];
  readonly answers: (() => Promise<unknown>)[];
  readonly revisions: Map<string, number>;
  offers: boolean;
  down: boolean;
} {
  const service: ReturnType<typeof backgroundService> = {
    sent: [],
    answers: [],
    revisions: new Map(),
    offers: true,
    down: false,
  };
  let stop: () => void;
  beforeEach(() => {
    service.sent.length = 0;
    service.answers.length = 0;
    service.revisions.clear();
    service.offers = true;
    service.down = false;
    const client = partial<DaemonWorktreeSettingsClient>({
      instruction: (
        name: string,
        params: object,
        call: { metadata: { idempotencyKey: string; deadlineAt?: string } },
      ): Promise<unknown> => {
        const { idempotencyKey: key, deadlineAt } = call.metadata;
        service.sent.push({ name, params, key, deadlineAt });
        const answer = service.answers.shift();
        return answer ? answer() : Promise.reject(new Error('No answer'));
      },
      signal: new AbortController().signal,
      manifest: {
        has: () => service.offers,
        schemaRevisions: service.revisions,
      },
    });
    stop = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'linux',
        session: () =>
          service.down
            ? Promise.reject(markUnreachable(new Error('down'), 'start_failed'))
            : Promise.resolve(client),
        unreachableReason: daemonUnreachableReason,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
  });
  afterEach(() => {
    stop();
  });
  return service;
}

function signal(): { fired: Promise<void>; fire: () => void } {
  let fire = (): void => undefined;
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire };
}

interface ChatClient {
  instruction(
    operation: string,
    params: unknown,
    options?: { metadata?: { idempotencyKey?: string } },
  ): Promise<unknown>;
  query(operation: string, params: unknown): Promise<unknown>;
}
function serviceIs(client: Partial<ChatClient>): void {
  jest
    .mocked(DaemonAccess.getElectronDaemonConnections)
    .mockReturnValue(partial({ get: () => Promise.resolve({ client }) }));
  jest.mocked(DaemonAccess.getElectronDaemonFilesContext).mockResolvedValue(
    partial({
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      canonicalDataRoot: dataRoot,
    }),
  );
}
const NOT_THE_WRITER = {
  kind: 'unavailable',
  message: 'The daemon chat host is not running.',
  details: { reason: 'peer_chat_writer' },
  retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
} as const;
function serviceRefuses(
  payload: ConstructorParameters<typeof CanopyClientError>[0],
): void {
  const refuse = (): Promise<never> =>
    Promise.reject(new CanopyClientError(payload));
  serviceIs({ instruction: refuse, query: refuse });
}
const chatRepository = (
  options: Partial<ConstructorParameters<typeof ChatStateV2Repository>[0]> = {},
): ChatStateV2Repository =>
  new ChatStateV2Repository({
    ...DAEMON_CHAT_REPOSITORY_OPTIONS,
    writerPrincipal: 'daemon',
    ...options,
  });
function chatClient(repository?: ChatStateV2Repository): ChatClient {
  const { definitions, handlers } = createDaemonChatBundleModule({
    dataRoot,
    getRepository: () => repository,
  });
  const bundles = createCanopyDispatcher({
    profile: 'core',
    definitions,
    handlers,
  });
  const history = historyDaemonForGolden(dataRoot, repository);
  const answered = async (work: Promise<unknown>): Promise<unknown> => {
    try {
      return await work;
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? new CanopyClientError(error.payload)
        : error;
    }
  };
  return {
    query: (operation, params) => answered(history.query(operation, params)),
    instruction: (operation, params, options = {}) => {
      if (!operation.startsWith('core.chat.bundle.'))
        return answered(history.instruction(operation, params, options));
      const caller: CanopyCallerDescriptor = {
        ...desktop,
        clientInstanceId: 'electron-main:chat-lifecycle',
        grants: ['core.chat.write'],
        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      };
      const idempotencyKey = options.metadata?.idempotencyKey ?? randomUUID();
      const metadata = { idempotencyKey };
      return answered(
        Promise.resolve<unknown>(
          Reflect.apply(bundles.instruction.bind(bundles), undefined, [
            operation,
            params,
            { caller, metadata },
          ]),
        ),
      );
    },
  };
}
function chatService(): ChatClient & { repository: ChatStateV2Repository } {
  const service = partial<ReturnType<typeof chatService>>({});
  beforeEach(async () => {
    await mkdir(dataRoot, { recursive: true });
    const repository = chatRepository();
    Object.assign(service, { repository, ...chatClient(repository) });
    serviceIs(service);
  });
  afterEach(() => service.repository.drainAll());
  return service;
}
const chatTab = (
  id: string,
  extra: Partial<PersistedChatTab> = {},
): PersistedChatTab => ({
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
  ...extra,
});
const tabsFile = (
  tabs: PersistedChatTab[],
  extra: Partial<ChatTabsFile> = {},
): string =>
  JSON.stringify({
    version: 1,
    activeTabId: tabs[0]?.id ?? '',
    tabs,
    ...extra,
  });
const chatIds = ({ tabs }: ChatTabsFile): string[] =>
  tabs.map(({ id }) => id).sort();

function installFixtureRemoval(): void {
  jest
    .spyOn(WorkEntryRoute, 'prepareWorkEntryRemovalOnDaemon')
    .mockImplementation((workspaceId, entryId) =>
      Promise.resolve(async (createdAt: string): Promise<void> => {
        const file = await readWorkEntriesFileStrict(workspaceId);
        expect(file.entries.find((row) => row.id === entryId)?.createdAt).toBe(
          createdAt,
        );
        await CoworkWorkEntries.removeWorkEntryRow(workspaceId, entryId);
      }),
    );
}

const reconciler: {
  calls: { workspaceId: string; ids: string[]; options: unknown }[];
  plan?: {
    rows?: { id: string; createdAt: string }[];
    rollback?: () => Promise<void>;
    afterWrite?: () => Promise<void>;
  };
} = { calls: [] };
function recordReconciliations(): void {
  setWorkEntryRegistryReconciler((workspaceId, entries, options) => {
    reconciler.calls.push({
      workspaceId,
      ids: entries.map((entry) => entry.id),
      options,
    });
    return Promise.resolve({ rows: entries, ...reconciler.plan });
  });
}
const listChanged: string[] = [];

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
  await rm(join(dataRoot, 'app-workspaces', 'app-advisor'), {
    recursive: true,
    force: true,
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  legacyW5StorageControls().setAgentHostInProcessForTest(false);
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
afterAll(async () => {
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  await rm(join(dataRoot, '..'), { recursive: true, force: true });
});

test('a grouped create waits for the sidebar groups to be ready', async () => {
  const ws = workspace('cowork');
  expect(
    await rejection(
      createWorkEntry(ws.id, { id: 'grouped', sidebarItemGroupId: 'g1' }),
    ),
  ).toBe('Sidebar item group service is not initialized');
  expect(await exists(registryPath(ws))).toBe(false);
});

test('a first saved summary keeps an empty entry reusable until it has two chats', () => {
  const fingerprint = (chatCount?: number): string =>
    workEntryReuseFingerprint([
      {
        id: 'empty',
        createdAt: T0,
        ...(chatCount !== undefined && {
          summary: { version: 1, title: 'New Chat', chatCount, chats: [] },
        }),
      },
    ]);
  expect([0, 1].map(fingerprint)).toEqual([fingerprint(), fingerprint()]);
  expect(fingerprint(2)).not.toBe(fingerprint());
});

describe.each<Kind>(['cowork', 'app-advisor', 'bot'])('%s registry', (kind) => {
  let ws: Workspace;
  const a = { id: 'a', createdAt: T0 };
  const deleted = (): string => `Work Entry project has been deleted: ${ws.id}`;

  beforeAll(recordReconciliations);
  beforeEach(() => {
    ws = workspace(kind);
  });

  test('creates named and unnamed entries, then reuses the empty one', async () => {
    const alpha = {
      id: 'alpha',
      title: 'Alpha',
      createdAt: T0,
      lastTouchedAt: T0,
    };
    expect(
      await createWorkEntry(ws.id, { id: 'alpha', title: '  Alpha  ' }),
    ).toEqual({
      entry: { ...alpha, hasUserChanges: true, chatCount: 0 },
      reusedExistingEmpty: false,
    });
    expect(await raw(ws)).toBe(bytes([alpha]));
    expect(await createWorkEntry(ws.id, { id: 'alpha' })).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: 'alpha' },
    });
    expect(await raw(ws)).toBe(bytes([alpha]));
    expect(listChanged).toEqual([ws.id]);
    expect(await rejection(createWorkEntry(ws.id, { id: 'bad/id' }))).toMatch(
      /work entry id/,
    );

    setClock(T1);
    const { entry, reusedExistingEmpty } = await createWorkEntry(ws.id);
    expect(reusedExistingEmpty).toBe(false);
    expect(entry.id).toMatch(UUID);
    setClock(T2);
    expect(await createWorkEntry(ws.id)).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: entry.id, lastTouchedAt: T2 },
    });
    expect(await raw(ws)).toBe(
      bytes([
        {
          id: entry.id,
          createdAt: T1,
          lastTouchedAt: T2,
          summary: MISSING_SUMMARY,
        },
        { ...alpha, summary: MISSING_SUMMARY },
      ]),
    );
    expect(await strays(ws)).toEqual([]);
  });

  test("a new chat never reuses an entry someone arranged or a Bot's own", async () => {
    const arranged = { id: 'arranged', createdAt: T2 };
    const made = {
      id: 'made',
      createdAt: T1,
      createdBy: { kind: 'bot', botId: 'bot_01m8s1g2qf0nex3ns0tne8ac24' },
    };
    await seed(ws, bytes([a, made, arranged]));
    for (const [id, layout] of [
      ['arranged', {}],
      ['a', { hasUserChanges: false }],
    ] as const) {
      const path = getWorktreePanelLayoutFilePath(ws.id, id);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(layout));
    }
    expect(await createWorkEntry(ws.id)).toMatchObject({
      reusedExistingEmpty: true,
      entry: { id: 'a' },
    });
    expect(await raw(ws)).toContain('"hasUserChanges": true');
    await seed(ws, bytes([made]));
    const id: unknown = expect.stringMatching(UUID);
    expect(await createWorkEntry(ws.id)).toMatchObject({
      reusedExistingEmpty: false,
      entry: { id },
    });
  });

  test('runs changes made at once in order, past one that fails', async () => {
    await seed(ws, bytes([a]));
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
        { ...a, hasUserChanges: true, pinned: true },
      ]),
    );
  });

  test('saves names, statuses, pins and the latest activity', async () => {
    const one = { id: 'one', createdAt: T0, lastTouchedAt: T0 };
    const two = { id: 'two', createdAt: T0 };
    await seed(ws, bytes([one, two]));
    setClock(T1);
    const cleared = { ...one, lastTouchedAt: T1, hasUserChanges: true };
    const change = {
      title: ' Renamed ',
      status: 'done',
      pinned: true,
    } as const;
    expect(await updateWorkEntry(ws.id, 'one', change)).toBe(true);
    expect(await raw(ws)).toBe(
      bytes([{ ...cleared, ...change, title: 'Renamed' }, two]),
    );
    expect(
      await updateWorkEntry(ws.id, 'one', {
        title: null,
        status: 'active',
        pinned: false,
      }),
    ).toBe(true);
    for (const [id, patch] of [
      ['one', { hasUserChanges: true }],
      ['one', {}],
      ['missing', { pinned: true }],
    ] as const)
      expect(await updateWorkEntry(ws.id, id, patch)).toBe(false);
    expect(await raw(ws)).toBe(bytes([cleared, two]));

    await touchWorkEntry(ws.id, 'one', T0);
    await touchWorkEntry(ws.id, 'two', T2);
    expect(await raw(ws)).toBe(bytes([cleared, { ...two, lastTouchedAt: T2 }]));
    for (const touch of [
      touchWorkEntry(ws.id, 'one', 'not-a-date'),
      touchAllWorkEntries(ws.id, 'not-a-date'),
    ])
      expect(await rejection(touch)).toBe('Invalid work entry lastTouchedAt');
    await touchAllWorkEntries(ws.id, '2026-11-21T00:00:00Z');
    const lastTouchedAt = '2026-11-21T00:00:00.000Z';
    expect(await raw(ws)).toBe(
      bytes([
        { ...cleared, lastTouchedAt },
        { ...two, lastTouchedAt },
      ]),
    );
  });

  test('reorders only when every entry is listed once', async () => {
    const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, `${bytes(rows)}\n`);
    for (const ids of ['ab', 'abb', 'abx', 'abcd'])
      expect(await rejection(reorderWorkEntries(ws.id, [...ids]))).toBe(
        'Work entry reorder does not match entries',
      );
    expect(await raw(ws)).toBe(`${bytes(rows)}\n`);
    expect(listChanged).toEqual([]);
    await reorderWorkEntries(ws.id, ['c', 'a', 'b']);
    expect(await raw(ws)).toBe(bytes([rows[2], rows[0], rows[1]]));
    expect(listChanged).toEqual([ws.id]);
  });

  test('a saved group change refreshes the sidebar even when a later step fails', async () => {
    const b = { id: 'b', createdAt: T1 };
    await seed(ws, bytes([a]));
    await updateWorkEntryRegistry(
      ws.id,
      (entries) => Promise.resolve([...entries, b]),
      { newItemId: 'b', sidebarItemGroupId: 'g1' },
    );
    expect(reconciler.calls).toEqual([
      {
        workspaceId: ws.id,
        ids: ['a', 'b'],
        options: { newItemId: 'b', sidebarItemGroupId: 'g1' },
      },
    ]);
    const afterWrite = (): Promise<void> =>
      Promise.reject(new Error('later step'));
    expect(
      await rejection(
        updateWorkEntryRegistry(
          ws.id,
          (entries) => Promise.resolve(entries.slice(1)),
          { afterWrite },
        ),
      ),
    ).toBe('later step');
    expect(await raw(ws)).toBe(bytes([b]));
    reconciler.plan = { afterWrite };
    expect(
      await rejection(
        updateWorkEntryRegistry(ws.id, (entries) =>
          Promise.resolve([...entries, a]),
        ),
      ),
    ).toBe('later step');
    expect(await raw(ws)).toBe(bytes([b, a]));
    expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
  });

  test('adds only unknown entries, and removes an unstarted one only while it is the same and empty', async () => {
    const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, bytes([a]));
    await appendWorkEntryRows(ws.id, [
      { ...a, title: 'dup' },
      ...rows.slice(1),
      { ...rows[1], title: 'dup' },
    ]);
    expect(await raw(ws)).toBe(bytes(rows));
    const asked = jest.fn(
      (_operation: string, { scope }: { scope: { worktreeId: string } }) =>
        Promise.resolve({
          tabs: {
            activeTabId: '',
            items: scope.worktreeId === 'c' ? [{ chatId: 'chat-c' }] : [],
          },
          archives: [],
        }),
    );
    setDesktopCanopyRuntime(partial({ query: asked }));
    try {
      for (const [id, createdAt] of [
        ['b', T1],
        ['missing', T0],
        ['c', T0],
      ])
        await removeUnstartedWorkEntry(ws.id, id, createdAt);
      asked.mockRejectedValueOnce(new Error('service down'));
      await expect(removeUnstartedWorkEntry(ws.id, 'b', T0)).rejects.toThrow(
        'service down',
      );
      expect(await raw(ws)).toBe(bytes(rows));
      listChanged.length = 0;
      await removeUnstartedWorkEntry(ws.id, 'b', T0);
    } finally {
      setDesktopCanopyRuntime(null);
    }
    expect(
      asked.mock.calls.map(([operation, { scope }]) => [
        operation,
        scope.worktreeId,
      ]),
    ).toEqual(['c', 'b', 'b'].map((id) => ['core.chat.snapshot.get', id]));
    expect(listChanged).toEqual([ws.id]);
    await removeWorkEntryRow(ws.id, 'c');
    await removeWorkEntryRow(ws.id, 'missing');
    expect(await raw(ws)).toBe(bytes([a]));
  });

  test('installs a raw registry unchanged and silently unless retired', async (): Promise<void> => {
    const original = Buffer.concat([
      Buffer.from(
        `{"version":1,"entries":[{"id":"a","createdAt":"${T0}","t":"`,
      ),
      Buffer.from([0xff, 0xc3]),
      Buffer.from('"}]}\n'),
    ]);
    const changed = jest.fn();
    const stop = SidebarItemGroups.onSidebarItemGroupsChanged(changed);
    try {
      await workEntryRepository.installRaw(ws.id, original);
      expect(await readFile(registryPath(ws))).toEqual(original);
      await expect(
        workEntryRepository.installRaw(ws.id, Buffer.from('{"version":2}')),
      ).rejects.toThrow('Invalid work-entry registry');
      await workEntryRepository.retire(ws.id);
      await expect(
        workEntryRepository.installRaw(ws.id, Buffer.from(bytes([]))),
      ).rejects.toThrow(deleted());
      expect(await readFile(registryPath(ws))).toEqual(original);
      expect(reconciler.calls).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
      expect(listChanged).toEqual([]);
    } finally {
      workEntryRepository.activate(ws.id);
      stop();
    }
  });

  test('never removes an entry recreated under the same id', async () => {
    await seed(ws, bytes([a]));
    await expect(
      workEntryRepository.removeRow(ws.id, 'a', { expectedCreatedAt: T1 }),
    ).rejects.toMatchObject({
      entryId: 'a',
      expectedCreatedAt: T1,
      currentCreatedAt: T0,
    });
    expect(await raw(ws)).toBe(bytes([a]));
    expect(listChanged).toEqual([]);
    await workEntryRepository.removeRow(ws.id, 'a', { expectedCreatedAt: T0 });
    expect(await raw(ws)).toBe(bytes([]));
  });

  test('never overwrites a registry it cannot read', async () => {
    expect(await readWorkEntryRegistryRowState(ws.id, 'a')).toBe(
      'missing-registry',
    );
    expect(await workEntryRegistryExists(ws.id)).toBe(false);
    for (const [corrupt, reason] of [
      ['{"version":1,"entries":[{"id":7}]}', 'Invalid work-entry registry'],
      ['{not json', 'JSON'],
    ]) {
      await seed(ws, corrupt);
      const changes = {
        create: createWorkEntry(ws.id, { id: 'a' }),
        update: updateWorkEntry(ws.id, 'a', { pinned: true }),
        reorder: reorderWorkEntries(ws.id, []),
        remove: removeWorkEntryRow(ws.id, 'a'),
        append: appendWorkEntryRows(ws.id, [a]),
        touch: touchAllWorkEntries(ws.id),
        groups: updateWorkEntryRegistry(ws.id, () => Promise.resolve([])),
        rowState: readWorkEntryRegistryRowState(ws.id, 'a'),
        list: listWorkEntries(ws.id, { strictRead: true }),
        summaries: listWorkEntryChatSummaries(ws.id, { strictRead: true }),
      };
      const said: unknown = expect.stringContaining(reason);
      for (const [name, change] of Object.entries(changes))
        expect({ name, said: await rejection(change) }).toEqual({
          name,
          said,
        });
      expect(await raw(ws)).toBe(corrupt);
      expect(await listWorkEntries(ws.id)).toEqual([]);
      expect(await listWorkEntryChatSummaries(ws.id)).toEqual([]);
      expect(await listWorkEntryIds(ws.id)).toEqual([]);
      expect(await workEntryRegistryExists(ws.id)).toBe(true);
    }
    expect(listChanged).toEqual([]);
    expect(await strays(ws)).toEqual([]);
  });

  test('a deleted project takes no more changes until it is restored', async () => {
    await seed(ws, bytes([a]));
    const install = AtomicFile.renameWithRetry;
    let cleared: Promise<void> | undefined;
    jest
      .spyOn(AtomicFile, 'renameWithRetry')
      .mockImplementation(async (...args) => {
        await install(...args);
        cleared ??= clearWorkEntrySummariesForWorkspace(ws.id);
      });
    const rollback = jest.fn(() => Promise.resolve());
    reconciler.plan = { rollback };
    const pin = updateWorkEntry(ws.id, 'a', { pinned: true });
    expect(await rejection(pin)).toBe(deleted());
    await cleared;
    expect(rollback).toHaveBeenCalledTimes(1);
    const pinned = { ...a, hasUserChanges: true, pinned: true };
    for (const change of [
      createWorkEntry(ws.id, { id: 'b' }),
      updateWorkEntry(ws.id, 'a', { pinned: false }),
      removeWorkEntryRow(ws.id, 'a'),
      updateWorkEntryRegistry(ws.id, (rows) => Promise.resolve(rows)),
    ])
      expect(await rejection(change)).toBe(deleted());
    expect(await listWorkEntries(ws.id)).toEqual([]);
    expect(await raw(ws)).toBe(bytes([pinned]));
    expect(listChanged).toEqual([]);

    await activateWorkEntryWorkspace(ws.id);
    await createWorkEntry(ws.id, { id: 'b' });
    expect(await raw(ws)).toBe(
      bytes([{ id: 'b', createdAt: T0, lastTouchedAt: T0 }, pinned]),
    );
  });

  test("keeps each entry's chat summary current, and fills in missing ones", async () => {
    await seed(ws, bytes([{ ...a, title: 'Kept' }]));
    expect(await listWorkEntries(ws.id)).toEqual([
      { ...a, title: 'Kept', hasUserChanges: true, chatCount: 0 },
    ]);
    expect(await raw(ws)).toBe(
      bytes([{ ...a, title: 'Kept', summary: MISSING_SUMMARY }]),
    );
    expect(await listWorkEntryChatSummaries(ws.id, { strict: true })).toEqual([
      { entryId: 'a', title: 'Kept', order: 0, createdAt: T0, chats: [] },
    ]);

    const tabs = chatTabs('chat-1', 'Hello', { providerType: 'claude' });
    const spaced = `${bytes([a])}\n`;
    await seed(ws, spaced);
    await syncWorkEntrySummaryFromWrite(ws.id, 'missing', tabs);
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs, () => false);
    let checks = 0;
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs, () => ++checks < 4);
    expect(await raw(ws)).toBe(spaced);
    await syncWorkEntrySummaryFromWrite(ws.id, 'a', tabs);
    const synced = await raw(ws);
    expect(JSON.parse(synced)).toMatchObject({
      entries: [
        {
          summary: {
            title: 'Hello',
            providerType: 'claude',
            chatCount: 1,
            chats: [{ id: 'chat-1', title: 'Hello', lastMessageAt: T0 }],
            sourceMtimeNs: 'missing',
          },
        },
      ],
    });
    for (const [previousMtimeNs, stamp] of [
      ['1', 'missing'],
      ['missing', '42'],
    ]) {
      await refreshWorkEntrySummaryStamp(ws.id, 'a', {
        previousMtimeNs,
        mtimeNs: '42',
      });
      expect(await raw(ws)).toBe(
        synced.replace(
          '"sourceMtimeNs": "missing"',
          () => `"sourceMtimeNs": "${stamp}"`,
        ),
      );
    }
  });

  test('fills in the summary of chats only the background service has written', async () => {
    await seed(ws, bytes([a]));
    const chats = createChatStateServiceFixture({
      canonicalPaths: true,
      daemonStorage: true,
      stubDaemonScope: true,
    });
    try {
      await chats.createChat({ projectId: ws.id, worktreeId: 'a' });
      expect(await listWorkEntries(ws.id)).toEqual([
        { ...a, title: 'Durable chat', providerType: 'claude', chatCount: 1 },
      ]);
      const stored: unknown = JSON.parse(await raw(ws));
      expect(stored).toMatchObject({
        entries: [{ summary: { chatCount: 1, chats: [{ id: 'chat-1' }] } }],
      });
      expect(JSON.stringify(stored)).not.toContain('"sourceMtimeNs":"missing"');
    } finally {
      await chats.dispose();
    }
  });

  test('undoes a change that could not be saved, and reports both failures if undoing fails', async () => {
    await seed(ws, bytes([a]));
    let checks = 0;
    const assertCanCommit = (): void => {
      checks += 1;
      if (checks === 3) throw new Error('retired after install');
    };
    expect(
      await rejection(createWorkEntry(ws.id, { id: 'b', assertCanCommit })),
    ).toBe('retired after install');
    expect(await raw(ws)).toBe(bytes([a]));

    const install = AtomicFile.renameWithRetry;
    jest
      .spyOn(AtomicFile, 'renameWithRetry')
      .mockImplementation((...args) =>
        args[1].endsWith('/work-entries.json')
          ? Promise.reject(new Error('registry EACCES'))
          : install(...args),
      );
    const rollback = jest.fn(() => Promise.resolve());
    reconciler.plan = { rollback };
    const change = (): Promise<unknown> =>
      updateWorkEntry(ws.id, 'a', { pinned: true });
    expect(await rejection(change())).toBe('registry EACCES');
    expect(rollback).toHaveBeenCalledTimes(1);
    rollback.mockRejectedValue(new Error('group rollback'));
    await expect(change()).rejects.toMatchObject({
      message: 'Registry write and group rollback failed',
      errors: [{ message: 'registry EACCES' }, { message: 'group rollback' }],
    });
    expect(await raw(ws)).toBe(bytes([a]));
    expect(await strays(ws)).toEqual([]);
    expect(listChanged).toEqual([]);
  });
});

test("moving the App Advisor's entries to their new home never overwrites a registry", async () => {
  const registry = `${bytes([{ id: 'moved', createdAt: T0 }])}\n`;
  const stray = '.work-entries-00000000-0000-4000-8000-000000000000.tmp';
  const legacy = join(dataRoot, 'workspaces', 'app-advisor');
  const root = join(dataRoot, 'app-workspaces', 'app-advisor');
  await writeFiles(legacy, {
    'work-entries.json': registry,
    [stray]: 'partial',
    'notes.md': 'user file',
  });
  const both = ['workspaces', 'app-workspaces'].map((home) => ({
    home: join(dataRoot, home, PLAN_EXPLORE_CHAT_PROJECT_ID),
    text: bytes([{ id: home, createdAt: T0 }]),
  }));
  for (const { home, text } of both)
    await writeFiles(home, { 'work-entries.json': text });
  registerWorkspaceTypes(new Map());
  await migrateAppManagedChatWorkspaces();
  for (const { home, text } of both)
    expect(await readFile(join(home, 'work-entries.json'), 'utf8')).toBe(text);
  expect(await readFile(join(root, 'work-entries.json'), 'utf8')).toBe(
    registry,
  );
  expect((await readdir(root)).sort()).toEqual(
    [stray, 'home', 'work-entries.json'].sort(),
  );
  expect(await readdir(join(root, 'home'))).toEqual(['notes.md']);
  expect(await exists(legacy)).toBe(false);
  expect(await listWorkEntryIds('app-advisor')).toEqual(['moved']);
});

describe('exporting and importing a project', () => {
  const service = chatService();
  const url = 'https://accounts.google.com/v3/signin/continue?plt=fixture';
  const workspaces = join(dataRoot, 'workspaces');
  const project = JSON.stringify({ version: 1, type: 'cowork', repos: [] });
  const staging = join(dataRoot, 'chat-bundle-staging');
  const staged = (): Promise<string[]> =>
    readdir(staging).catch((error: unknown): string[] => {
      missing(error);
      return [];
    });
  const outside = async (name: string): Promise<string> => {
    const path = join(dataRoot, '..', name);
    await mkdir(path, { recursive: true });
    return path;
  };
  const exported = async (ws: Workspace, to: string): Promise<string> =>
    z.object({ exportedPath: z.string() }).parse(
      await exportProject(undefined, {
        projectId: ws.id,
        destinationPath: await outside(to),
      }),
    ).exportedPath;
  const imported = async (sourcePath: string): Promise<string> =>
    z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await importProject(undefined, { sourcePath })).project.id;

  test('keeps chat history but never account verification links, from this version or an older one', async () => {
    const ws = workspace('cowork');
    const scope = 'entry-one';
    const chatId = 'chat-one';
    const historyId = 'archived-one';
    const brief = { type: 'text' as const, text: 'Here is the project brief.' };
    const guidance = { type: 'text' as const, text: 'Verify your account.' };
    const tab: PersistedChatTab = {
      id: chatId,
      title: 'Project brief',
      createdAt: T0,
      messages: [
        { id: 'brief', role: 'user', timestamp: 1, blocks: [brief] },
        {
          id: 'verify',
          role: 'system',
          timestamp: 2,
          blocks: [{ ...guidance, antigravityVerification: { url } }],
        },
      ],
    };
    const portable = [[brief], [{ ...guidance, antigravityVerification: {} }]];
    const evidence = '{"note":"Archived project brief."}';
    await seed(ws, bytes([{ id: scope, createdAt: T0 }]));
    await writeFiles(ws.root, {
      'workspace.json': project,
      [`chats/${scope}.json`]: JSON.stringify({
        version: 1,
        activeTabId: chatId,
        tabs: [tab],
      }),
      [`chats/${scope}.json.previous`]: evidence,
      [`chats/${scope}.json.interrupted`]: JSON.stringify(tab),
      [`chat-history/${historyId}/summary.md`]: 'Our brief.',
      [`chat-history/${historyId}/conversation.json`]: JSON.stringify({
        version: 1,
        projectId: ws.id,
        chatId: historyId,
        archivedAt: T1,
        tab: { ...tab, id: historyId },
      }),
    });
    const expectPortable = async (root: string): Promise<void> => {
      const texts: string[] = [];
      for (const relative of await readdir(root, { recursive: true })) {
        const path = join(root, relative);
        if ((await stat(path)).isFile())
          texts.push(await readFile(path, 'utf8'));
      }
      expect(texts.filter((text) => text.includes(url))).toEqual([]);
      expect(texts).toContain(evidence);
    };
    const transcripts = async (projectId: string): Promise<unknown[]> => {
      const archived = await collected(historyMessages(projectId, historyId));
      const { tabsFile: stored } = await service.repository.getState(
        { projectId, worktreeId: scope },
        { chatIds: [chatId], fullTranscript: true },
        { initializeIfMissing: false },
      );
      const live = stored.tabs.find(({ id }) => id === chatId)?.messages;
      return [live, archived].map((messages) =>
        messages?.map((message) => message.blocks),
      );
    };
    const bundle = await exported(ws, 'transfers');
    await expectPortable(bundle);

    const older = await outside('older-export');
    await cp(
      join(bundle, 'cowork-workspace.json'),
      join(older, 'cowork-workspace.json'),
    );
    for (const family of [
      'work-entries.json',
      'chat-storage-v2',
      'chat-storage-manifests',
      'chat-history',
    ])
      await cp(join(ws.root, family), join(older, family), { recursive: true });
    for (const source of [bundle, older]) {
      const id = await imported(source);
      expect(await transcripts(id)).toEqual([portable, portable]);
      const root = join(workspaces, id);
      await expectPortable(root);
      expect(
        await readFile(
          join(root, `chat-history/${historyId}/summary.md`),
          'utf8',
        ),
      ).toBe('Our brief.');
    }
    const own = tab.messages.map((message) => message.blocks);
    expect(await transcripts(ws.id)).toEqual([own, own]);
  }, 30_000);

  test('removes window bindings, verification links and shared pages from every exported record', async () => {
    const root = await outside('filter');
    for (const [name, text, removed] of [
      ['link.json', { antigravityVerification: { url } }, true],
      ['binding.json', { request: { agentWindowBinding: 'window-1' } }, true],
      ['empty.json', { agentWindowBinding: '' }, false],
      ['prose.json', { text: 'The agentWindowBinding field.' }, false],
      ['torn.jsonl', '{"ok":true}\n{"agentWindowBinding": "w', true],
      ['torn-link.jsonl', `{"antigravityVerification": {"url": "${url}`, true],
      ['clean.json', { note: 'Archived brief.' }, false],
    ] as const) {
      const path = join(root, name);
      await writeFile(
        path,
        typeof text === 'string' ? text : JSON.stringify(text),
      );
      expect([name, await keepPortableEvidence(path)]).toEqual([
        name,
        !removed,
      ]);
    }
    const tab = {
      ...chatTabs('chat', 'Chat').tabs[0],
      sharedRun: { externalId: 'page' },
      agentContextWindowChatId: 'window-chat',
      remoteTurnLatch: 'remote-input',
      remoteTurnPendingBind: { turnId: 'turn', inputId: 'input' },
      inputDelivery: {
        rows: [{ id: 'bound', agentWindowBinding: 'w' }, { id: 'free' }],
      },
    };
    const queued = [
      { id: 'bound', request: { agentWindowBinding: 'w' } },
      { id: 'free', request: {} },
    ];
    const indexes = {
      live: {
        tabs: [tab],
        runtimeByChatId: { chat: { queuedMessages: queued } },
      },
      archive: { archived: [{ archivedAt: T1, tab: { ...tab, id: 'old' } }] },
      recovery: {},
    };
    projectPortableChatIndexes(partial(indexes), true);
    expect(JSON.stringify(indexes)).not.toMatch(
      /agentWindowBinding|agentContextWindowChatId|remoteTurnPendingBind|sharedRun|"bound"/,
    );
    expect(JSON.stringify(indexes).match(/"remote-input"/g)).toHaveLength(2);
    expect(JSON.stringify(indexes).match(/"free"/g)).toHaveLength(3);
  });

  test('a chat resumed from the archive is not marked as shared', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry', createdAt: T0 }]));
    const sharedRun = { externalId: 'page', shareScope: 'team', sharedAt: T0 };
    await writeFiles(ws.root, {
      'workspace.json': project,
      'chat-history/old/conversation.json': JSON.stringify({
        version: 1,
        projectId: ws.id,
        chatId: 'old',
        archivedAt: T1,
        tab: { ...chatTab('old'), sharedRun },
      }),
    });
    jest
      .spyOn(DaemonChatPorts, 'resolveDaemonChatTabsFilePath')
      .mockImplementation(getWorkspaceChatTabsFilePath);
    await service.instruction(
      'core.chat.history.archive.resume',
      {
        projectId: ws.id,
        chatId: 'old',
        mode: 'resume',
        destinationEntryId: 'entry',
      },
      { metadata: { idempotencyKey: 'resume' } },
    );
    const { tabsFile: stored } = await service.repository.getState({
      projectId: ws.id,
      worktreeId: 'entry',
    });
    const resumed = stored.tabs.find(({ title }) => title === 'Chat old');
    expect(resumed).toBeDefined();
    expect(resumed?.sharedRun).toBeUndefined();
  });

  test('a bundle it cannot import adds no project', async () => {
    const ws = workspace('cowork');
    const registry = `${bytes([{ id: 'a', createdAt: T0, pinned: false }])}\n`;
    await seed(ws, registry);
    await writeFiles(ws.root, { 'workspace.json': project });
    const bundle = await exported(ws, 'exports');
    const id = await imported(bundle);
    expect(id).not.toBe(ws.id);
    for (const root of [bundle, ws.root, join(workspaces, id)])
      expect(await readFile(join(root, 'work-entries.json'), 'utf8')).toBe(
        registry,
      );
    expect(await listWorkEntryIds(id)).toEqual(['a']);

    const archives = (folder: string): Record<string, string> => ({
      [`${folder}/a-valid/conversation.json`]: JSON.stringify({
        version: 1,
        projectId: 'source',
        chatId: 'a-valid',
        archivedAt: T1,
        tab: chatTabs('a-valid', 'First archive').tabs[0],
      }),
      [`${folder}/z-invalid/conversation.json`]: '{}',
    });
    const current = await outside('bad-archive');
    await writeFiles(current, {
      ...archives('chat-history'),
      'cowork-workspace.json': JSON.stringify({ version: 2, name: 'Imported' }),
      'chat-storage-manifests/.keep': '',
      'chat-storage-v2/.keep': '',
    });
    const legacy = await outside('bad-legacy-archive');
    await writeFiles(legacy, archives('history'));
    const linked = await outside('linked');
    await cp(bundle, linked, { recursive: true });
    await rm(join(linked, 'work-entries.json'));
    await symlink(registryPath(ws), join(linked, 'work-entries.json'));
    await writeFiles(bundle, { 'work-entries.json': '{"version":2}' });

    const state = async (): Promise<unknown> => [
      await staged(),
      (await readdir(workspaces)).sort(),
      await readFile(join(workspaces, 'index.json'), 'utf8').catch(
        (error: unknown): null => {
          missing(error);
          return null;
        },
      ),
    ];
    const before = await state();
    expect(await staged()).toEqual([]);
    const badArchive = /Invalid standalone archive snapshot: .*z-invalid/;
    for (const [source, reason] of [
      [current, badArchive],
      [legacy, badArchive],
      [linked, /^Imported project bundles cannot contain symlinks$/],
      [bundle, /^Invalid work-entry registry$/],
    ] as const) {
      expect(await rejection(imported(source))).toMatch(reason);
      expect(await state()).toEqual(before);
    }
    await writeFiles(join(staging, randomUUID()), { 'bundle.json': '{}' });
    await chatClient().instruction('core.chat.bundle.discard', {
      stagingId: randomUUID(),
    });
    expect(await staged()).toEqual([]);
  });

  const ENTRY_FAILED = 'core.chat.bundle.installFailed';
  const oldBundle = async (
    ids: string[],
    extra: Partial<ChatTabsFile> = {},
  ): Promise<string> => {
    const folder = await mkdtemp(join(await outside('old'), 'bundle-'));
    const file = tabsFile(
      ids.map((id) => chatTab(id)),
      extra,
    );
    await writeFiles(folder, { 'chat-tabs.json': file });
    return folder;
  };
  const stageBundle = async (
    sourcePath: string,
    layout: 'legacy' | 'bundle' = 'bundle',
    storageClosure = false,
  ): Promise<{ stagingId: string; workspaceId: string }> => {
    const { stagingId } = z.object({ stagingId: z.string() }).parse(
      await service.instruction('core.chat.bundle.prepare', {
        sourcePath,
        layout,
        storageClosure,
      }),
    );
    const { id: workspaceId } = await createCoworkWorkspace('Imported', T0);
    return { stagingId, workspaceId };
  };
  const install = (target: object): Promise<unknown> =>
    service.instruction('core.chat.bundle.install', target);
  const chatsBundle = async (
    chats: Record<string, string>,
    more: Record<string, string> = {},
  ): Promise<string> => {
    const folder = await mkdtemp(join(await outside('mixed'), 'bundle-'));
    for (const [id, file] of Object.entries(chats))
      await writeFiles(join(folder, 'chats'), { [`${id}.json`]: file });
    await writeFiles(folder, more);
    return folder;
  };

  test('each chat of an older project becomes an entry of its own, with only its own questions', async () => {
    const question = {
      requestId: 'question-first',
      chatId: 'first',
      questions: [{ question: 'Which?', options: ['A', 'B'] }],
    };
    const projectId = await imported(
      await oldBundle(['first', 'second'], {
        activeTabId: 'second',
        lastActiveEditableChatId: 'second',
        pendingQuestions: [question],
      }),
    );
    expect((await listWorkEntryIds(projectId)).sort()).toEqual([
      'first',
      'second',
    ]);
    for (const id of ['first', 'second']) {
      const scope = { projectId, worktreeId: id };
      const { tabsFile: stored } = await service.repository.getState(
        scope,
        { chatIds: [id], fullTranscript: true },
        { initializeIfMissing: false },
      );
      expect(stored).toMatchObject({
        activeTabId: id,
        tabs: [{ id, messages: [{ id: `${id}-message` }] }],
      });
      expect(stored.lastActiveEditableChatId ?? id).toBe(id);
      expect(stored.pendingQuestions ?? []).toMatchObject(
        id === 'first' ? [{ chatId: 'first' }] : [],
      );
      const [message] = chatTab(`${id}-later`).messages;
      await service.repository.transact(
        scope,
        [{ type: 'message.upserted', chatId: id, message }],
        { source: 'migration' },
      );
    }
    const home = await service.repository.getState({
      projectId,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    });
    expect(home.tabsFile.tabs).toEqual([]);
  });

  test.each<
    [
      what: string,
      meanwhile: object | undefined,
      published: boolean,
      saved: string[],
      entries: string[],
    ]
  >([
    ['nobody touched', undefined, false, ['first'], ['first']],
    [
      'whose chat may still be recovered',
      undefined,
      true,
      ['first', 'second'],
      ['first', 'second'],
    ],
    [
      'renamed meanwhile',
      { title: 'Renamed', hasUserChanges: true },
      false,
      ['first'],
      ['first', 'second'],
    ],
    [
      'opened by another window meanwhile',
      { lastTouchedAt: '2099-01-01T00:00:00.000Z' },
      false,
      ['first'],
      ['first', 'second'],
    ],
    [
      'taken by a Bot meanwhile',
      { createdBy: { kind: 'bot', botId: 'bot_01hzx5k9m2n3p4q5r6s7t8v9wx' } },
      false,
      ['first'],
      ['first', 'second'],
    ],
  ])(
    'an import that fails partway keeps every saved chat, and decides on an entry %s before anything else runs',
    async (_what, meanwhile, published, saved, entries) => {
      const source = await oldBundle(['first', 'second']);
      const { repository } = service;
      const importScope = repository.importScope.bind(repository);
      let projectId = '';
      const reached = signal();
      const queued = signal();
      const full = (): never => {
        throw new Error('disk full');
      };
      jest
        .spyOn(repository, 'importScope')
        .mockImplementation(async (scope, from, metadata, options, guard) => {
          projectId = scope.projectId;
          if (scope.worktreeId !== 'second')
            return importScope(scope, from, metadata, options, guard);
          reached.fire();
          await queued.fired;
          if (meanwhile)
            await updateWorkEntryRegistry(projectId, (rows) =>
              Promise.resolve(
                rows.map((row) =>
                  row.id === 'second' ? { ...row, ...meanwhile } : row,
                ),
              ),
            );
          if (!published) return full();
          const onPublished = (): void => {
            options?.onPublished?.();
            full();
          };
          return importScope(
            scope,
            from,
            metadata,
            { ...options, onPublished },
            guard,
          );
        });
      const failed = payload(imported(source));
      await reached.fired;
      const next = serializeChatProjectOperation(() =>
        listWorkEntryIds(projectId),
      );
      queued.fire();
      expect(await failed).toMatchObject({
        code: ENTRY_FAILED,
        details: { committedWorkEntryIds: saved },
      });
      expect((await next).sort()).toEqual(entries);
      expect((await listWorkEntryIds(projectId)).sort()).toEqual(entries);
      const stored = await repository.getState({
        projectId,
        worktreeId: 'first',
      });
      expect(chatIds(stored.tabsFile)).toEqual(['first']);
    },
  );

  test.each<[string, string[]]>([
    ['its answer is lost', ['first', 'second']],
    ['a later step fails', ['first', 'second']],
    ['the background service is not ready to install it', []],
  ])(
    'an import has entries only for chats that were saved when %s',
    async (what, entries) => {
      const source = await oldBundle(['first', 'second']);
      const sent: string[] = [];
      let workspaceId = '';
      const lost = what === 'its answer is lost';
      const notReady = chatClient();
      serviceIs({
        query: (operation, params) => service.query(operation, params),
        instruction: async (operation, params, options) => {
          sent.push(operation);
          if (operation !== 'core.chat.bundle.install')
            return service.instruction(operation, params, options);
          ({ workspaceId } = z
            .object({ workspaceId: z.string() })
            .parse(params));
          const client = entries.length ? service : notReady;
          const answer = await client.instruction(operation, params, options);
          if (lost) throw new CanopyOutcomeUnknownError();
          return answer;
        },
      });
      if (what === 'a later step fails')
        jest
          .spyOn(HistoryIndex, 'rebuildHistoryIndex')
          .mockRejectedValueOnce(new Error('history index unwritable'));
      const failed = imported(source);
      if (lost)
        await expect(failed).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
      else if (entries.length)
        await expect(failed).rejects.toThrow('history index unwritable');
      else
        expect(await typed(failed)).toMatchObject({
          kind: 'failed_precondition',
          code: 'core.chat.bundle.hostNotReady',
        });
      expect((await listWorkEntryIds(workspaceId)).sort()).toEqual(entries);
      if (lost)
        expect(sent).toEqual([
          'core.chat.bundle.prepare',
          'core.chat.history.scaffold',
          'core.chat.bundle.install',
        ]);
      else expect(await staged()).toEqual([]);
    },
  );

  test('installs a staged import once, and throws it away only after that install', async () => {
    const target = await stageBundle(await oldBundle(['only']), 'legacy');
    const { stagingId } = target;
    const { repository } = service;
    const release = signal();
    const importScope = repository.importScope.bind(repository);
    const imports = jest
      .spyOn(repository, 'importScope')
      .mockImplementation(async (...args) => {
        await release.fired;
        return importScope(...args);
      });
    const first = install(target);
    const second = typed(install(target));
    const discarded = service.instruction('core.chat.bundle.discard', {
      stagingId,
    });
    await delay(50);
    expect(await staged()).toContain(stagingId);
    release.fire();
    await expect(first).resolves.toMatchObject({
      workEntries: [{ id: 'only', createdAt: T0 }],
    });
    expect(await second).toMatchObject({
      code: 'core.chat.bundle.stagingNotFound',
    });
    await expect(discarded).resolves.toEqual({ discarded: true });
    expect(imports).toHaveBeenCalledTimes(1);
    expect(await staged()).not.toContain(stagingId);
  });

  test('a home chat joins the entry it started, with the approvals of both, and its backup stays with home', async () => {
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
    const home = tabsFile([chatTab('alpha'), chatTab('gamma')], {
      pendingApprovals: [approval('alpha')],
    });
    const target = await stageBundle(
      await chatsBundle(
        {
          home,
          alpha: tabsFile([chatTab('beta')], {
            pendingApprovals: [approval('beta')],
          }),
          gamma: tabsFile([]),
        },
        { 'chats/home.json.previous': home },
      ),
    );
    await install(target);
    const stored = async (worktreeId: string): Promise<ChatTabsFile> =>
      (
        await service.repository.getState({
          projectId: target.workspaceId,
          worktreeId,
        })
      ).tabsFile;
    const alpha = await stored('alpha');
    expect(chatIds(alpha)).toEqual(['alpha', 'beta']);
    expect(
      alpha.pendingApprovals?.map(({ requestId }) => requestId).sort(),
    ).toEqual(['approval-alpha', 'approval-beta']);
    expect(chatIds(await stored('gamma'))).toEqual(['gamma']);
    const found = await readdir(join(workspaces, target.workspaceId), {
      recursive: true,
    });
    const evidence = found.filter(
      (path) => basename(path) === 'recovery-evidence',
    );
    expect(evidence.map((path) => basename(dirname(path)))).toEqual([
      COWORK_HOME_WORKTREE_ID,
    ]);
  });

  test('refuses a bundle in which a file tab has the id of a home chat, before writing anything', async () => {
    const target = await stageBundle(
      await chatsBundle({
        home: tabsFile([chatTab('alpha')]),
        alpha: tabsFile([
          chatTab('alpha', { kind: 'file', messages: [] }),
          chatTab('beta'),
        ]),
      }),
    );
    const imports = jest.spyOn(service.repository, 'importScope');
    await expect(install(target)).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.chat.bundle.invalidBundle',
        details: { committedWorkEntryIds: [] },
      },
    });
    expect(imports).not.toHaveBeenCalled();
  });

  test('an archived chat leaves and arrives without its unfinished paired-device turn, still marked as from there', async () => {
    const remoteTurnLatch = 'remote-input';
    const archive = {
      'chat-history/archived/conversation.json': JSON.stringify({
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
    };
    const { id: workspaceId } = await createCoworkWorkspace('Exported', T0);
    await writeFiles(join(workspaces, workspaceId), archive);
    const destinationPath = await mkdtemp(join(await outside('out'), 'to-'));
    await service.instruction('core.chat.bundle.export', {
      workspaceId,
      destinationPath,
      scopeIds: [],
    });
    const target = await stageBundle(
      await chatsBundle({ home: tabsFile([chatTab('alpha')]) }, archive),
    );
    await install(target);
    for (const root of [
      destinationPath,
      join(workspaces, target.workspaceId),
    ]) {
      const storage = new ChatStorageV2(
        join(root, 'chat-history', 'archived'),
        'archived',
      );
      const [archived] = (await storage.indexes()).archive.archived;
      expect(archived?.tab).toMatchObject({ id: 'archived', remoteTurnLatch });
      expect(archived?.tab).not.toHaveProperty('remoteTurnPendingBind');
    }
  });

  const HOME = COWORK_HOME_WORKTREE_ID;
  test.each<
    [
      what: string,
      scopes: [id: string, chatId: string, format4: boolean][],
      holds: Record<string, string[]>,
    ]
  >([
    ['an entry', [['delta', 'delta', true]], { delta: ['delta'] }],
    [
      'a home chat that becomes an entry',
      [[HOME, 'alpha', true]],
      { alpha: ['alpha'] },
    ],
    [
      'a home chat that joins an older entry',
      [
        ['alpha', 'beta', false],
        [HOME, 'alpha', true],
      ],
      { alpha: ['alpha', 'beta'] },
    ],
    [
      'only older chats, which stay in the older format',
      [
        ['alpha', 'beta', false],
        ['delta', 'delta', false],
        [HOME, 'alpha', false],
      ],
      { alpha: ['alpha', 'beta'], delta: ['delta'] },
    ],
  ])(
    'a transfer keeps the agent work and long messages of %s',
    async (_what, scopes, holds) => {
      const directory = (projectId: string, id: string): string =>
        join(workspaces, projectId, 'chat-storage-v2', id);
      const { id: projectId } = await createCoworkWorkspace('Exported', T0);
      const newer = chatRepository({ format4Promotion: () => true });
      for (const [id, chatId, format4] of scopes) {
        const repository = format4 ? newer : service.repository;
        const scope = { projectId, worktreeId: id };
        await repository.transact(
          scope,
          [{ type: 'tab.created', tab: chatTab(chatId) }],
          { source: 'migration' },
        );
        for (const content of format4 ? FORMAT_4_ONLY_CONTENT : [])
          await addFormat4OnlyContent(content, {
            repository,
            scope,
            chatId,
            directory: directory(projectId, id),
          });
      }
      await newer.drainAll();
      const destinationPath = await mkdtemp(join(await outside('out'), 'to-'));
      await service.instruction('core.chat.bundle.export', {
        workspaceId: projectId,
        destinationPath,
        scopeIds: scopes.map(([id]) => id),
      });
      const target = await stageBundle(destinationPath, 'bundle', true);
      await install(target);
      await service.repository.drainAll();
      const restarted = chatRepository();
      const newerChat = scopes.find(([, , format4]) => format4)?.[1];
      try {
        for (const [worktreeId, chats] of Object.entries(holds)) {
          const scope = { projectId: target.workspaceId, worktreeId };
          const stored = await restarted.getState(scope);
          expect(chatIds(stored.tabsFile)).toEqual(chats);
          if (newerChat === undefined)
            expect(
              await restarted.generationStoreReadiness(scope),
            ).toMatchObject({ formatVersion: 3 });
          else
            for (const content of FORMAT_4_ONLY_CONTENT)
              expect(
                await readFormat4OnlyContent(content, {
                  repository: restarted,
                  scope,
                  chatId: newerChat,
                  directory: directory(target.workspaceId, worktreeId),
                }),
              ).toEqual(FORMAT_4_ONLY_TEXT[content]);
        }
      } finally {
        await restarted.drainAll();
      }
    },
  );
});

async function collected<T>(records: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const record of records) found.push(record);
  return found;
}

describe('archived chats of an older version', () => {
  chatService();

  test('are copied once, listed, cleaned of removed plugins and deleted when their time is up', async () => {
    const everywhere = { darwin: true, linux: true, win32: true };
    expect(DAEMON_CHAT_HISTORY_READ_PLATFORMS).toEqual(everywhere);
    expect(DAEMON_CHAT_HISTORY_WRITE_PLATFORMS).toEqual(everywhere);
    const { id: workspaceId, root } = workspace('cowork');
    const chatId = 'history-chat';
    const history = join(root, 'chat-history');
    const chat = { workspaceId, chatId, legacyId: workspaceId };
    const source = join(
      dataRoot,
      ...['standalone-chat', 'projects', workspaceId, 'history', chatId],
    );
    await scaffoldChatHistoryOnDaemon({ workspaceId });
    await scaffoldChatHistoryOnDaemon({ workspaceId });
    expect(await readdir(history)).toEqual([]);
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(false);

    const shown = {
      version: 1,
      id: chatId,
      title: 'Archive',
      customTitle: 'Kept title',
      description: 'Summary',
      createdAt: T0,
      archived: true,
    };
    const conversation = JSON.stringify({
      version: 1,
      projectId: workspaceId,
      chatId,
      archivedAt: '2000-01-02T00:00:00Z',
      tab: chatTab(chatId),
    });
    await writeFiles(source, {
      'meta.json': JSON.stringify({
        ...shown,
        settings: {
          pluginRefs: [{ marketplaceId: 'old', pluginName: 'removed' }],
          collectionIds: ['remove', 'keep'],
        },
      }),
      'conversation.json': conversation,
    });
    expect(await migrateChatHistoryOnDaemon(chat)).toEqual({ complete: true });
    await writeFiles(source, { 'meta.json': 'different' });
    expect(await migrateChatHistoryOnDaemon(chat)).toEqual({ complete: false });
    expect(await readFile(join(source, 'meta.json'), 'utf8')).toBe('different');
    for (const removal of [
      { kind: 'marketplace', marketplaceId: 'old' },
      { kind: 'item', ref: { kind: 'collection', collectionId: 'remove' } },
    ] as const)
      await pruneChatHistorySelectionsOnDaemon({
        workspaceId,
        chatId,
        removal,
      });
    const kept = join(history, chatId);
    expect(JSON.parse(await readFile(join(kept, 'meta.json'), 'utf8'))).toEqual(
      { ...shown, settings: { pluginRefs: [], collectionIds: ['keep'] } },
    );
    expect(await readFile(join(kept, 'conversation.json'), 'utf8')).toBe(
      conversation,
    );
    const files = await Promise.all(
      ['', 'meta.json', 'conversation.json'].map((name) =>
        stat(join(kept, name)),
      ),
    );
    expect(await collected(historyRecords(workspaceId, 'fingerprint'))).toEqual(
      [
        {
          chatId,
          fingerprint: {
            mtimeMs: Math.max(...files.map((file) => Math.trunc(file.mtimeMs))),
            sizeBytes: files.reduce((total, file) => total + file.size, 0),
          },
        },
      ],
    );
    expect(await collected(historyRecords(workspaceId, 'metadata'))).toEqual([
      { chatId, metadata: shown },
    ]);
    expect(await collected(historyRecords(workspaceId, 'index'))).toMatchObject(
      [
        {
          chatId,
          index: {
            title: `Chat ${chatId}`,
            messageCount: 1,
            hasConversationSnapshot: true,
          },
        },
      ],
    );
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(true);
    expect(await collected(historyMessages(workspaceId, chatId))).toMatchObject(
      [{ id: `${chatId}-message`, role: 'user' }],
    );
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(false);

    await writeFiles(join(history, 'broken'), { 'conversation.json': '{' });
    expect(await pruneChatHistoryOnDaemon({ workspaceId })).toEqual({
      removed: 0,
    });
    await writeFiles(root, {
      'workspace.json': JSON.stringify({
        version: 1,
        type: 'cowork',
        cowork: { archiveRetentionDays: 1 },
      }),
    });
    expect(await pruneChatHistoryOnDaemon({ workspaceId })).toEqual({
      removed: 1,
    });
    expect(await readdir(history)).toEqual(['broken']);
  });

  test('are all listed when they fill a page, and one that cannot be read says so', async () => {
    const { id, root } = workspace('cowork');
    const ids = Array.from(
      { length: 65 },
      (_, index) => `id-${String(index).padStart(2, '0')}`,
    );
    for (const chatId of ids)
      await mkdir(join(root, 'chat-history', chatId), { recursive: true });
    await writeFiles(root, { 'chat-history/id-64/meta.json': '{' });
    expect(await HistoryIndex.listHistoryChatIds(id)).toEqual(ids);
    expect(await collected(historyRecords(id, 'metadata', 'id-64'))).toEqual([
      { chatId: 'id-64', unreadable: true },
    ]);
    expect(await collected(historyRecords(id, 'metadata', 'id-63'))).toEqual([
      { chatId: 'id-63' },
    ]);
  });

  test('are not shown to an unproven reader or for another scope, nor read through a link', async () => {
    const { id: workspaceId, root } = workspace('cowork');
    const daemon = historyDaemonForGolden(dataRoot);
    const page = 'core.chat.history.records.page';
    const asking = (worktreeId: string): object => ({
      scope: { workspaceId, worktreeId },
      view: 'ids',
    });
    for (const refused of [
      daemon.untrustedQuery(page, asking('home')),
      daemon.query(page, asking('wrong')),
    ])
      expect(await typed(refused)).toMatchObject({ kind: 'permission_denied' });
    const unrelated = join(root, 'unrelated');
    await mkdir(unrelated, { recursive: true });
    await symlink(unrelated, join(root, 'chat-history'), 'junction');
    await expect(
      scaffoldChatHistoryOnDaemon({ workspaceId }),
    ).rejects.toThrow();
    expect(await historyMayHoldSharedRun(workspaceId)).toBe(true);
    await expect(
      HistoryIndex.listHistoryChatIds(workspaceId),
    ).rejects.toThrow();
    expect(await readdir(unrelated)).toEqual([]);
  });

  test('hold up a new home only when they fail, not when the service may not write chats', async () => {
    const ws = workspace('cowork');
    const code = 'core.chat.history.writeFailed';
    serviceRefuses({
      kind: 'failed_precondition',
      code,
      message: 'Archived chat history could not be updated.',
      retry: { kind: 'never' },
    });
    await expect(ensureCoworkHomeScaffold(ws.id)).rejects.toMatchObject({
      payload: { code },
    });
    serviceRefuses(NOT_THE_WRITER);
    await ensureCoworkHomeScaffold(ws.id);
    expect(await readdir(join(ws.root, 'home'))).toContain('CLAUDE.md');
  });
});

describe('moving a project of an older version', () => {
  const CHAT = 'retire-chat';
  const OLD = '{"old":true}';
  const NEWER = '{"newer":"yes"}';
  const root = join(dataRoot, 'standalone-chat');
  const project = join(root, 'default');
  const history = join(project, 'history');
  const place = join(history, CHAT);
  const elsewhere = join(dataRoot, 'outside');
  const folder = { historyDir: history, parents: [root, project] };
  let ws: Workspace;
  const undo: (() => void)[] = [];

  const text = (path: string): Promise<string> => readFile(path, 'utf8');
  const meta = (dir: string): Promise<string> => text(join(dir, 'meta.json'));
  const put = (path: string, content: string): Promise<void> =>
    writeFiles(dirname(path), { [basename(path)]: content });
  const archive = (dir: string, content = OLD): Promise<void> =>
    writeFiles(dir, { 'meta.json': content });
  const link = async (target: string, at: string): Promise<void> => {
    await mkdir(dirname(at), { recursive: true });
    await symlink(target, at, 'junction');
  };
  const isLink = async (path: string): Promise<boolean> =>
    (await lstat(path)).isSymbolicLink();
  const copyOf = (chatId = CHAT): string =>
    join(ws.root, 'chat-history', chatId);
  const aside = (digit: number): string =>
    join(
      history,
      `.retired-${String(digit)}b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11`,
    );
  const moveArchive = (chatId = CHAT): Promise<void> =>
    moveHistoryChatToDaemon(
      { workspaceId: ws.id, legacyId: 'default', chatId },
      folder,
    );
  const moveArchives = (): Promise<number> =>
    moveHistoryDirs('default', ws.id, project, join(ws.root, 'home'));
  function onDisk(
    call: string,
    act: (run: () => Promise<unknown>, ...args: unknown[]) => Promise<unknown>,
  ): () => void {
    const disk = jest.requireActual<object>('node:fs/promises');
    const original: unknown = Reflect.get(disk, call);
    if (typeof original !== 'function') throw new Error(`No ${call}`);
    const restore = (): void => {
      Reflect.set(disk, call, original);
    };
    Reflect.set(disk, call, (...args: unknown[]) =>
      act(
        () => Promise.resolve<unknown>(Reflect.apply(original, disk, args)),
        ...args,
      ),
    );
    undo.push(restore);
    return restore;
  }
  const refuse = (
    call: string,
    refused: (...args: unknown[]) => boolean,
    code = 'EACCES',
  ): (() => void) =>
    onDisk(call, (run, ...args) =>
      refused(...args)
        ? Promise.reject(Object.assign(new Error(code), { code }))
        : run(),
    );
  const once = (act: () => Promise<void>): (() => Promise<void>) => {
    let acted = false;
    return async () => {
      if (acted) return;
      acted = true;
      await act();
    };
  };
  const restoreDisk = (): void => {
    for (const restore of undo.splice(0).reverse()) restore();
  };
  const clear = async (): Promise<void> => {
    restoreDisk();
    for (const path of [root, elsewhere, join(dataRoot, 'moved-history')])
      await rm(path, { recursive: true, force: true });
  };

  chatService();
  beforeEach(async () => {
    await clear();
    ws = workspace('cowork');
  });
  afterEach(clear);

  test.each([
    ['a file changes', 'meta.json', NEWER, false],
    ['a file is added', 'late.json', NEWER, false],
    [
      'an edit leaves its size and times the same',
      'meta.json',
      '{"new":true}',
      true,
    ],
  ])(
    'an archive stays where it was when %s while it is copied',
    async (_what, name, content, coarse) => {
      await archive(place);
      const change = once(() => writeFile(join(place, name), content));
      if (coarse)
        onDisk('lstat', async (run) => {
          const info = await run();
          return info && typeof info === 'object' && 'mtimeNs' in info
            ? Object.assign(info, { mtimeNs: 0n, ctimeNs: 0n })
            : info;
        });
      onDisk('rename', async (run, from) => {
        if (from === place) await change();
        return run();
      });
      await expect(moveArchive()).rejects.toThrow(
        'changed while it was copied',
      );
      expect(await readdir(history)).toEqual([CHAT]);
      expect(await text(join(place, name))).toBe(content);
    },
  );

  test('an archive with a very long name is moved whole', async () => {
    for (const length of [209, 210]) {
      const chatId = 'a'.repeat(length);
      await archive(join(history, chatId));
      await moveArchive(chatId);
      expect(await readdir(history)).toEqual([]);
      expect(await meta(copyOf(chatId))).toBe(OLD);
    }
  });

  test('an archive set aside by an interrupted move is put back, then moved', async () => {
    const set = join(aside(0), CHAT);
    await archive(set);
    const restore = refuse('rename', () => true, 'EIO');
    expect(await restoreRetiredHistory(folder)).toEqual([CHAT]);
    restore();
    expect(await meta(set)).toBe(OLD);
    await mkdir(aside(1));
    expect(await restoreRetiredHistory(folder)).toEqual([]);
    expect(await readdir(history)).toEqual([CHAT]);
    await moveArchive();
    expect(await readdir(history)).toEqual([]);
    expect(await meta(copyOf())).toBe(OLD);
  });

  test('an archive set aside never replaces one written again meanwhile', async () => {
    const set = join(aside(0), CHAT);
    await archive(set);
    const write = once(() => archive(place, NEWER));
    onDisk('lstat', async (run, path) => {
      try {
        return await run();
      } finally {
        if (path === place) await write();
      }
    });
    expect(await restoreRetiredHistory(folder)).toEqual([CHAT]);
    expect(await moveArchives()).toBe(1);
    expect(await meta(place)).toBe(NEWER);
    expect(await meta(set)).toBe(OLD);
  });

  test('leaves folders that are no archive alone, and never follows a link', async () => {
    const odd = [
      join(aside(2), 'Not A Chat'),
      join(aside(3), 'aux'),
      join(history, '.retired-unrelated', 'nested'),
      join(
        history,
        '.retired-retire-chat.0b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
        'blobs',
      ),
    ];
    for (const dir of odd) await archive(dir);
    expect(await restoreRetiredHistory(folder)).toEqual([]);
    for (const dir of odd) expect(await meta(dir)).toBe(OLD);

    await mkdir(elsewhere);
    await archive(join(aside(4), CHAT));
    await link(elsewhere, place);
    expect(await restoreRetiredHistory(folder)).toEqual([CHAT]);
    expect(await meta(join(aside(4), CHAT))).toBe(OLD);
    expect(await readdir(elsewhere)).toEqual([]);

    const moved = join(dataRoot, 'moved-history');
    await rename(history, moved);
    await link(moved, history);
    await expect(restoreRetiredHistory(folder)).rejects.toThrow('Unsafe');
  });

  test('an archive changed since it was read is not written over', async () => {
    await archive(place);
    const change = once(() => archive(place, NEWER));
    let changed = false;
    onDisk('writeFile', async (run, path) => {
      await run();
      if (String(path).endsWith('.migrate-tmp')) {
        changed = true;
        await change();
      }
    });
    expect(await moveArchives()).toBe(1);
    expect(changed).toBe(true);
    expect(await readdir(place)).toEqual(['meta.json']);
    expect(await meta(place)).toBe(NEWER);
  });

  describe('when the app starts', () => {
    const tabs = join(project, 'chat-tabs.json');
    const oldIndex = join(project, 'artifacts-index.json');
    const listed = join(root, 'projects', 'p1');
    const home = (): string => join(ws.root, 'home');
    const homeTabs = (): string =>
      getWorkspaceChatTabsFilePath(ws.id, COWORK_HOME_WORKTREE_ID);
    const homeIndex = (): string => getCoworkArtifactsIndexFilePath(home());
    const note = (): string =>
      join(getCoworkManagedSubdir(home(), 'notes'), 'note.md');
    const attachment = (): string =>
      join(getCoworkManagedSubdir(home(), 'attachments'), 'a.txt');
    const start = (): Promise<void> => migrateStandaloneChatToCowork();
    const finished = (): Promise<boolean> =>
      hasMigrationRun(COWORK_WORKSPACES_MIGRATION_KEY);
    const mapped = (id = 'default'): string | null =>
      getCoworkWorkspaceIdForLegacyChatProject(id);
    let recorded: jest.SpyInstance;
    let warned: jest.SpyInstance;
    const expectWarning = (legacyId: string, why: object): void => {
      expect(warned).toHaveBeenCalledWith(expect.any(String), {
        legacyId,
        ...why,
      });
    };
    const listProject = async (): Promise<void> => {
      await mkdir(dirname(listed), { recursive: true });
      await rename(project, listed);
      await writeFiles(root, {
        'projects.json': JSON.stringify({
          version: 1,
          projects: [{ id: 'p1', name: 'p1' }],
        }),
      });
    };

    beforeEach(async () => {
      const migrations = getMigrationsFilePath();
      for (const path of [migrations, createMigrationsLastGoodPath(migrations)])
        await rm(path, { force: true });
      await writeCoworkMigrationMap({});
      recorded = jest
        .spyOn(CoworkRecords, 'recordMigratedCoworkWorkspace')
        .mockResolvedValue(ws.id);
      jest
        .spyOn(ChatPluginRoute, 'relocateChatPluginDir')
        .mockResolvedValue('absent');
      warned = jest
        .spyOn(MainLogging, 'logMainProcessWarn')
        .mockImplementation(() => undefined);
      await writeFiles(project, {
        'workspace/notes/note.md': 'a note',
        'workspace/attachments/a.txt': 'file',
        '.git/HEAD': 'old repository',
        'project.json': '{"version":1}',
        'top.txt': 'a file',
        'chat-tabs.json': JSON.stringify({
          version: 1,
          activeTabId: 't',
          tabs: [{ id: 't' }],
        }),
      });
    });
    afterEach(async () => {
      restoreDisk();
      setAwaitedCoworkTabs();
      await writeCoworkMigrationMap({});
    });

    test('an archive with a different copy waits alone, and later starts touch nothing else', async () => {
      await archive(place);
      await archive(copyOf(), NEWER);
      await archive(join(history, 'other-chat'));
      await start();
      expect(await text(note())).toBe('a note');
      expect(await text(attachment())).toBe('file');
      expect(mapped()).toBe(ws.id);
      expect(await readdir(history)).toEqual([CHAT]);
      expect(JSON.parse(await meta(place))).toEqual({ old: true });
      expect(await meta(copyOf())).toBe(NEWER);
      expect(JSON.parse(await meta(copyOf('other-chat')))).toEqual({
        old: true,
      });
      const made = await readdir(home());
      expect(made).not.toContain('history');
      expect(made).not.toContain('.git');
      expect(await finished()).toBe(false);
      expectWarning('default', { archives: 1 });

      const own = {
        '.git/HEAD': 'my repository',
        'project.json': 'my file',
        'derived/x': 'my folder',
        'workspace/notes/n.md': 'my own workspace',
        'new.txt': 'new',
      };
      const expectOwn = async (): Promise<void> => {
        for (const [name, content] of Object.entries(own))
          expect(await text(join(home(), name))).toBe(content);
        expect(await text(homeTabs())).toBe('tabs as they are now');
      };
      await writeFiles(home(), own);
      await put(homeTabs(), 'tabs as they are now');
      recorded.mockClear();
      await start();
      await expectOwn();
      expect(recorded).not.toHaveBeenCalled();
      expect(await finished()).toBe(false);

      await rm(copyOf(), { recursive: true });
      await start();
      expect(await finished()).toBe(true);
      expect(await exists(history)).toBe(false);
      await expectOwn();
    });

    test.each<[string, call: string, stops: (path: unknown) => boolean]>([
      ['on a disk without hard links', 'link', (): boolean => true],
      [
        'at a file',
        'rename',
        (path): boolean => path === join(project, 'workspace', 'attachments'),
      ],
    ])(
      'a move that stops %s is finished later, beside a home already in use',
      async (_where, call, stops) => {
        await archive(place);
        await writeFiles(home(), { '.git/HEAD': 'my repository' });
        const restore = refuse(call, stops, 'ENOTSUP');
        await start();
        restore();
        expect(await text(note())).toBe('a note');
        expect(await finished()).toBe(false);
        await start();
        expect(await finished()).toBe(true);
        expect(await text(attachment())).toBe('file');
        expect(await text(join(home(), '.git', 'HEAD'))).toBe('my repository');
        expect(JSON.parse(await meta(copyOf()))).toEqual({ old: true });
      },
    );

    const LINK =
      'The old project folder is a link. Put the real folder in its place.';
    const LINKED =
      'A folder above the old project is a link. Put the real folder in its place.';
    test.each<
      [
        what: string,
        holds: 'an archive' | 'a link' | 'a dead link' | 'a file',
        id: 'default' | 'p1',
        linked: string[] | undefined,
        reason: string,
      ]
    >([
      ['a linked project', 'an archive', 'default', ['default'], LINK],
      [
        'a linked, listed project',
        'an archive',
        'p1',
        ['projects', 'p1'],
        LINK,
      ],
      ['a linked projects folder', 'an archive', 'p1', ['projects'], LINKED],
      ['a linked projects folder', 'a link', 'p1', ['projects'], LINKED],
      ['a linked projects folder', 'a dead link', 'p1', ['projects'], LINKED],
      ['a linked projects folder', 'a file', 'p1', ['projects'], LINKED],
      [
        'a folder that allows no changes',
        'an archive',
        'p1',
        undefined,
        'The folder above the old project does not allow changes.',
      ],
    ])(
      'nothing moves out of %s while its history holds %s',
      async (_what, holds, id, linked, reason) => {
        if (id === 'p1') await listProject();
        const from = id === 'p1' ? listed : project;
        const entry = join(from, 'history', CHAT);
        const moved = join(dataRoot, 'moved-history');
        await archive(join(moved, 'archive'));
        if (holds === 'an archive') await archive(entry);
        else if (holds === 'a file') await put(entry, 'mine');
        else
          await link(
            join(moved, holds === 'a link' ? 'archive' : 'gone'),
            entry,
          );
        if (linked) {
          await rename(join(root, ...linked), elsewhere);
          await link(elsewhere, join(root, ...linked));
        } else {
          refuse(
            'access',
            (path, mode) =>
              path === dirname(from) &&
              mode === (fsConstants.W_OK | fsConstants.X_OK),
          );
          for (const call of ['rename', 'rmdir'])
            refuse(call, (path) => path === from);
        }
        const kept = [
          '.git/HEAD',
          'project.json',
          'chat-tabs.json',
          'top.txt',
          'workspace/notes/note.md',
        ];
        const now = (): Promise<string[]> =>
          Promise.all(kept.map((name) => text(join(from, name))));
        const before = await now();
        await start();
        await start();
        expect(await now()).toEqual(before);
        expect(await exists(home())).toBe(false);
        expect(mapped(id)).toBeNull();
        expect(await finished()).toBe(false);
        expect(await isLink(entry)).toBe(holds.endsWith('link'));
        expect(await meta(join(moved, 'archive'))).toBe(OLD);
        expectWarning(id, { reason });
        if (holds !== 'an archive') return;

        expect(await meta(entry)).toBe(OLD);
        restoreDisk();
        if (linked) {
          await rm(join(root, ...linked));
          await rename(elsewhere, join(root, ...linked));
        }
        await start();
        expect(await finished()).toBe(true);
        expect(await text(join(home(), 'top.txt'))).toBe('a file');
      },
    );

    test.each<[string, call: string, path: string]>([
      ['its last file cannot move', 'unlink', join(listed, 'top.txt')],
      ['it cannot be listed', 'readdir', listed],
    ])(
      'a project keeps its repository when %s, and a later start finishes it',
      async (_what, call, path) => {
        await listProject();
        const restore = refuse(call, (asked) => asked === path);
        await start();
        await start();
        restore();
        expect(await text(join(listed, '.git', 'HEAD'))).toBe('old repository');
        expect(await text(join(listed, 'project.json'))).toBe('{"version":1}');
        expect(await text(join(listed, 'top.txt'))).toBe('a file');
        expect(await finished()).toBe(false);
        await start();
        expect(await finished()).toBe(true);
        expect(await text(join(home(), 'top.txt'))).toBe('a file');
        expect(await text(note())).toBe('a note');
        expect(await readdir(home())).not.toContain('.git');
        expect((await readdir(listed)).sort()).toEqual([
          '.git',
          'project.json',
        ]);
      },
    );

    test('an empty old folder that cannot be removed holds nothing up', async () => {
      await listProject();
      for (const name of ['.git', 'project.json'])
        await rm(join(listed, name), { recursive: true });
      refuse('rmdir', (path) => path === listed);
      await start();
      expect(await readdir(listed)).toEqual([]);
      expect(await text(join(home(), 'top.txt'))).toBe('a file');
      expect(await finished()).toBe(true);
    });

    test.each([
      ['the history', history],
      ['an archive', place],
    ])('%s that is a link is left there and waits', async (_what, path) => {
      await link(elsewhere, path);
      await start();
      expect(await isLink(path)).toBe(true);
      expect(await finished()).toBe(false);
      expectWarning('default', { archives: 1 });
    });

    test.each([
      ['came with the artifacts', 'derived', false],
      ['was in the home before', 'derived', true],
      ['was in the home before, to the repository', '.git', true],
    ])(
      'nothing is moved through a link that %s',
      async (_what, target, inHome) => {
        await writeFiles(project, {
          'derived/x': 'x',
          'personal/record': 'the only copy',
        });
        await link(
          join(project, target),
          inHome
            ? join(home(), 'personal')
            : join(project, 'workspace', 'artifacts', 'personal'),
        );
        await start();
        await start();
        expect(
          await text(join(project, 'personal', 'record')).catch(
            (error: unknown): Promise<string> => {
              missing(error);
              return text(join(home(), 'personal', 'record'));
            },
          ),
        ).toBe('the only copy');
        expect(await readdir(join(project, target))).not.toContain('record');
      },
    );

    const reply = (id: string, ...ids: string[]): object => ({
      id,
      title: id,
      messages: ids.map((message) => ({ id: message, blocks: [message] })),
    });
    const tabsOf = (...of: object[]): string =>
      JSON.stringify({ version: 1, activeTabId: 't', tabs: of });

    const NOT_REAL = 'A folder in the workspace is a link or no folder.';
    test.each<
      [string, prepare: () => Promise<() => Promise<unknown>>, reason: string]
    >([
      [
        'a file stands in place of the old project',
        async (): Promise<() => Promise<unknown>> => {
          await rm(project, { recursive: true });
          await writeFile(project, 'mine');
          return () => text(project);
        },
        'The old project folder is not a folder. Put the real folder in its place.',
      ],
      ...(
        [
          ['home', (): string => home()],
          ['chats folder', (): string => dirname(homeTabs())],
        ] as const
      ).map(
        ([name, at]): [
          string,
          () => Promise<() => Promise<unknown>>,
          string,
        ] => [
          `the new ${name} is a link`,
          async (): Promise<() => Promise<unknown>> => {
            await mkdir(elsewhere);
            await rm(at(), { recursive: true, force: true });
            await link(elsewhere, at());
            return () => readdir(elsewhere);
          },
          NOT_REAL,
        ],
      ),
      [
        'the workspace has another version of a chat',
        async (): Promise<() => Promise<unknown>> => {
          await put(homeTabs(), tabsOf(reply('t', 'm1')));
          await put(tabs, tabsOf(reply('t', 'm1', 'the only reply')));
          return () =>
            Promise.all([
              text(tabs),
              text(homeTabs()),
              text(join(project, '.git', 'HEAD')),
            ]);
        },
        'The workspace has another version of an old chat.',
      ],
    ])(
      'waits, says why and loses nothing when %s',
      async (_what, prepare, reason) => {
        const state = await prepare();
        const before = await state();
        await start();
        await start();
        expect(await state()).toEqual(before);
        expect(await finished()).toBe(false);
        expectWarning('default', { reason });
      },
    );

    test.each<[string, arrange: () => Promise<void>, kept: string | null]>([
      [
        'the chats file of the workspace is damaged',
        (): Promise<void> => put(homeTabs(), '{"tabs":['),
        '{"tabs":[',
      ],
      [
        'the workspace saves chats of its own meanwhile',
        (): Promise<void> => {
          const write = once(() => writeFile(homeTabs(), 'written meanwhile'));
          onDisk('writeFile', async (run, path) => {
            await run();
            if (path !== homeTabs() && String(path).startsWith(homeTabs()))
              await write();
          });
          return Promise.resolve();
        },
        'written meanwhile',
      ],
      [
        'the workspace moves to newer storage meanwhile',
        (): Promise<void> => {
          const write = once(() =>
            writeFiles(ws.root, {
              'chat-storage-manifests/home.json': JSON.stringify({
                version: 2,
                scopeId: 'home',
                migrationId: '4b0f6a52-3d0c-4d53-9a35-6f0a3a1c7e11',
                sourceRevision: 0,
                sourceDigest: 'a'.repeat(64),
                cleanupComplete: true,
              }),
            }),
          );
          onDisk('rename', async (run, _from, to) => {
            if (to === homeTabs()) await write();
            return run();
          });
          return Promise.resolve();
        },
        null,
      ],
    ])('old chats stay when %s', async (_what, arrange, kept) => {
      await arrange();
      await start();
      expect(await text(tabs)).toContain('"t"');
      if (kept) expect(await text(homeTabs())).toBe(kept);
      expect(await finished()).toBe(false);
    });

    test('a chat the workspace already has in full is not doubled, and its new home is as private as the old folder', async () => {
      const [longer, own, added] = [
        reply('t', 'm1', 'm2'),
        reply('own', 'x'),
        reply('new', 'y'),
      ];
      await put(homeTabs(), tabsOf(longer, own));
      await put(tabs, tabsOf(reply('t', 'm1'), added));
      await chmod(project, 0o700);
      await start();
      expect(await finished()).toBe(true);
      expect(JSON.parse(await text(homeTabs()))).toEqual(
        JSON.parse(tabsOf(longer, own, added)),
      );
      if (process.platform !== 'win32')
        expect((await stat(home())).mode & 0o777).toBe(0o700);
    });

    test('where a project went is saved before its old folder goes', async () => {
      for (const name of ['.git', 'project.json'])
        await rm(join(project, name), { recursive: true });
      const map = jest
        .spyOn(CoworkMigrationMap, 'writeCoworkMigrationMap')
        .mockRejectedValue(new Error('EIO'));
      await expect(start()).rejects.toThrow('EIO');
      expect(await readdir(project)).toEqual([]);
      map.mockRestore();
      await start();
      expect(mapped()).toBe(ws.id);
      expect(await exists(project)).toBe(false);
      expect(await finished()).toBe(true);
    });

    const index = (byte: number): Buffer =>
      Buffer.concat([
        Buffer.from('{"version":1,"x":"'),
        Buffer.from([byte]),
        Buffer.from('"}'),
      ]);
    test.each<[string, old: Buffer, now: Buffer, unreadable: boolean]>([
      ['differ', index(0x61), index(0x62), false],
      ['differ in one unreadable letter', index(0x80), index(0x81), false],
      ['cannot be read', index(0x61), index(0x62), true],
    ])(
      'keeps both lists of artifacts when they %s',
      async (_what, old, now, unreadable) => {
        await writeFile(oldIndex, old);
        await writeFiles(home(), { 'artifacts-index.json': 'my own file' });
        await mkdir(dirname(homeIndex()), { recursive: true });
        await writeFile(homeIndex(), now);
        const restore = refuse(
          'readFile',
          (path) => unreadable && (path === oldIndex || path === homeIndex()),
        );
        await start();
        restore();
        expect(await finished()).toBe(true);
        expect(await text(note())).toBe('a note');
        expect(await readFile(oldIndex)).toEqual(old);
        expect(await readFile(homeIndex())).toEqual(now);
        expect(await text(join(home(), 'artifacts-index.json'))).toBe(
          'my own file',
        );
      },
    );

    test("keeps the home's own list of artifacts once the old folder is gone, or when it is a link to the old one", async () => {
      await writeFile(oldIndex, OLD);
      if (process.platform !== 'win32') {
        await mkdir(dirname(homeIndex()), { recursive: true });
        await symlink(oldIndex, homeIndex());
        await start();
        expect(await text(homeIndex())).toBe(OLD);
        expect(await text(oldIndex)).toBe(OLD);
        await rm(homeIndex());
      }
      await listProject();
      await rm(listed, { recursive: true });
      await put(homeIndex(), '{"version":1}');
      await writeFiles(home(), { 'artifacts-index.json': 'my own file' });
      await rm(getMigrationsFilePath(), { force: true });
      await start();
      expect(await text(join(home(), 'artifacts-index.json'))).toBe(
        'my own file',
      );
    });

    test('nothing moves while the background service may not write chats', async () => {
      await archive(place);
      const before = await text(tabs);
      serviceRefuses(NOT_THE_WRITER);
      await start();
      expect(await text(tabs)).toBe(before);
      expect(await meta(place)).toBe(OLD);
      expect(await text(join(project, '.git', 'HEAD'))).toBe('old repository');
      expect(await exists(home())).toBe(false);
      expect(mapped()).toBeNull();
      expect(await finished()).toBe(false);
    });
  });
});

test('creates and deletes through the background service, once its version supports both', async () => {
  const ws = workspace('cowork');
  const revisions = new Map<string, number>();
  const row = { id: 'created', createdAt: T0, title: 'Requested' };
  let lost = false;
  const instruction = jest.fn(async (operation: string) => {
    if (operation === 'core.workEntry.create') {
      await seed(ws, bytes([{ ...row, summary: MISSING_SUMMARY }]));
      return {
        entryId: 'created',
        createdAt: T0,
        reusedExistingEmpty: false,
        revision: 'wer1-test',
      };
    }
    await seed(ws, bytes([]));
    if (lost) throw new Error('Reply lost after install');
    return { browserCleanupPending: true };
  });
  const unregister = registerDaemonWorktreeSettingsRoute(
    createDaemonWorktreeSettingsRoute({
      platform: 'darwin',
      session: () =>
        Promise.resolve(
          partial<DaemonWorktreeSettingsClient>({
            instruction,
            signal: new AbortController().signal,
            manifest: { has: () => true, schemaRevisions: revisions },
          }),
        ),
      unreachableReason: daemonUnreachableReason,
      readWorktreeRevision: () => Promise.resolve(null),
    }),
  );
  const prepare = (): ReturnType<
    typeof WorkEntryRoute.prepareWorkEntryRemovalOnDaemon
  > => WorkEntryRoute.prepareWorkEntryRemovalOnDaemon(ws.id, 'created', true);
  try {
    expect(await typed(prepare())).toHaveProperty(
      'kind',
      'capability_unavailable',
    );
    expect(instruction).not.toHaveBeenCalled();
    revisions.set('core.workEntry.create', 2).set('core.workEntry.delete', 2);
    for (lost of [false, true]) {
      instruction.mockClear();
      expect(
        await WorkEntryRoute.createWorkEntryOnDaemon(ws.id, {
          projectId: ws.id,
          title: 'Requested',
        }),
      ).toMatchObject({ entry: { id: 'created', title: 'Requested' } });
      const commit = await prepare();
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
        expect.anything(),
      );
    }
  } finally {
    unregister();
  }
});

describe('deleting, renaming and reordering entries', () => {
  const changes = [
    ['delete', IPC_CHANNELS.workEntriesDelete, { entryId: 'a' }],
    ['update', IPC_CHANNELS.workEntriesUpdate, { entryId: 'a', title: 'X' }],
    ['reorder', IPC_CHANNELS.workEntriesReorder, { entryIds: ['b', 'a'] }],
  ] as const;
  const rows = ['a', 'b'].map((id) => ({ id, createdAt: T0 }));
  const never = { kind: 'never' };
  desktopRuntime(registerWorkEntryHandlers);
  beforeEach(() => {
    legacyW5StorageControls().setAgentHostInProcessForTest(true);
    jest.spyOn(BridgeWindow, 'isRemoteBridgeSender').mockReturnValue(true);
  });

  test('refuse other projects, and callers without permission', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes(rows));
    const code = codeWorkspace();
    const missing = `cowork-unregistered-${String(serial)}`;
    for (const [name, channel, params] of changes) {
      const dispatch = (
        workspaceId: string,
        caller?: CanopyCallerDescriptor,
      ): Promise<unknown> =>
        instruct(
          `core.workEntry.${name}`,
          { workspaceId, ...params },
          { caller },
        );
      expect(
        await rejection(send(channel, { projectId: 'Bad Id', ...params })),
      ).toContain('Invalid projectId');
      for (const [projectId, refusal] of [
        [
          missing,
          {
            kind: 'unavailable',
            code: 'core.workEntry.workspaceUnavailable',
            retry: { kind: 'same_idempotency_key' },
          },
        ],
        [
          code,
          {
            kind: 'failed_precondition',
            code: 'core.workEntry.notWorkEntryWorkspace',
            retry: never,
          },
        ],
      ] as const) {
        expect(await rejection(send(channel, { projectId, ...params }))).toBe(
          `Project ${projectId} is not a cowork project`,
        );
        expect(await typed(dispatch(projectId))).toEqual(refusal);
      }
      for (const caller of UNTRUSTED_CALLERS)
        expect(await typed(dispatch(ws.id, caller))).toMatchObject({
          kind: 'permission_denied',
        });
    }
    expect(await raw(ws)).toBe(bytes(rows));
  });

  test('refuse a request key already used for something else', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes(rows));
    const key = randomUUID();
    const reorder = (...entryIds: string[]): Promise<unknown> =>
      instruct(
        'core.workEntry.reorder',
        { workspaceId: ws.id, entryIds },
        { key },
      );
    await reorder('b', 'a');
    expect(await typed(reorder('a', 'b'))).toEqual({
      kind: 'conflict',
      code: 'core.workEntry.idempotencyKeyReused',
      retry: never,
    });
    expect(await raw(ws)).toBe(bytes([...rows].reverse()));
  });
});

describe('deleting an entry', () => {
  const rows = ['a', 'b'].map((id) => ({
    id,
    title: id,
    createdAt: T0,
    summary: MISSING_SUMMARY,
  }));
  const done = { browserCleanupPending: false };
  const queue = { commit: jest.fn(), rollback: jest.fn() };
  const stopWatchers = jest.fn(() => Promise.resolve());
  const resumeWatchers = jest.fn(() => Promise.resolve());
  let steps: string[] = [];
  let failing: string | undefined;
  let captureOpen: Promise<void> | undefined;

  const step = (name: string): Promise<void> => {
    steps.push(name);
    return failing === name.split(':')[0]
      ? Promise.reject(new Error(`${name.split(':')[0]} failed`))
      : Promise.resolve();
  };
  const remove = (
    projectId: string,
    entryId: string,
    more = {},
  ): Promise<unknown> =>
    send(IPC_CHANNELS.workEntriesDelete, { projectId, entryId, ...more });
  const dispatch = (
    workspaceId: string,
    entryId: string,
    options?: Parameters<typeof instruct>[2],
  ): Promise<unknown> =>
    instruct('core.workEntry.delete', { workspaceId, entryId }, options);
  const archived = async (ws: Workspace): Promise<string[]> =>
    (await listArchivedContainerManifests(ws.id)).map(({ id }) => id);
  async function seeded(kind: Kind = 'cowork'): Promise<Workspace> {
    const ws = workspace(kind);
    await seed(ws, `${bytes(rows)}\n`);
    return ws;
  }

  desktopRuntime(registerWorkEntryHandlers);
  beforeEach(() => {
    legacyW5StorageControls().setAgentHostInProcessForTest(true);
    installFixtureRemoval();
    queue.commit.mockClear();
    queue.rollback.mockClear();
    stopWatchers.mockClear();
    resumeWatchers.mockClear();
    steps = [];
    failing = undefined;
    captureOpen = undefined;
    jest
      .spyOn(SessionManager, 'destroyWorktreeSessions')
      .mockImplementation(() => step('sessions'));
    jest
      .spyOn(BackgroundWork, 'assertWorktreeCanBeRemoved')
      .mockImplementation(() => undefined);
    jest
      .spyOn(TelemetrySync, 'getTelemetrySyncService')
      .mockReturnValue(
        partial({ drainWorktreeForDeletion: () => Promise.resolve() }),
      );
    jest
      .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
      .mockImplementation(() => step('cleanup').then(() => []));
    jest
      .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
      .mockImplementation(async (options) => {
        await captureOpen;
        await step(options.lockAfterArchive ? 'capture:locked' : 'capture');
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
    jest
      .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
      .mockResolvedValue(7);
    jest
      .spyOn(ScopeQueue, 'beginChatQueueScopeDeletion')
      .mockReturnValue(queue);
    const during = <T>(_scope: unknown, work: () => Promise<T>): Promise<T> =>
      work();
    jest.spyOn(ChatState, 'getChatStateService').mockReturnValue(
      partial({
        runWithScopeDeletionLifecycle: during,
        runWithScopeDeletion: during,
        ingestProviderEvent: () => undefined,
      }),
    );
    jest
      .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
      .mockResolvedValue('retirement-a');
    jest
      .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
      .mockResolvedValue(false);
    jest
      .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
      .mockResolvedValue(undefined);
    jest.spyOn(Watchers, 'getAppAdvisorWatcherService').mockReturnValue(
      partial({
        cancelLocalScope: () => Promise.resolve(),
        commitLocalScopeCancellation: stopWatchers,
        releaseLocalScopeFence: resumeWatchers,
      }),
    );
    jest
      .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
      .mockImplementation(() => undefined);
    jest
      .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
      .mockImplementation(() => undefined);
    const removeRow = CoworkWorkEntries.removeWorkEntryRow;
    jest
      .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
      .mockImplementation((workspaceId, entryId) =>
        step('remove').then(() => removeRow(workspaceId, entryId)),
      );
  });

  test.each(['cowork', 'app-advisor', 'bot'] as const)(
    "deletes a %s entry's data only after its archive is saved",
    async (kind) => {
      const ws = await seeded(kind);
      expect(await remove(ws.id, 'a')).toEqual(done);
      expect(await remove(ws.id, 'b', { lockAfterArchive: true })).toEqual(
        done,
      );
      expect(steps).toEqual([
        ...['sessions', 'capture', 'cleanup', 'remove'],
        ...['sessions', 'capture:locked', 'cleanup', 'remove'],
      ]);
      expect(await raw(ws)).toBe(bytes([]));
      expect((await archived(ws)).sort()).toEqual(['a', 'b']);
      expect(queue.commit).toHaveBeenCalledTimes(2);
      expect(queue.rollback).not.toHaveBeenCalled();
      expect(stopWatchers.mock.calls).toEqual([
        [ws.id, 'a'],
        [ws.id, 'b'],
      ]);
      expect(resumeWatchers).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['another project', 'chosen', 'other', 'another project'],
    ['the default project', 'default', 'cowork-default', '“Chats”'],
  ])(
    'never deletes from %s for a project whose id it once had, and says where the entry belongs',
    async (_what, chosen, id, where) => {
      const other = { id, root: join(dataRoot, 'workspaces', id) };
      register(id, 'cowork');
      if (chosen === 'chosen') register(chosen, 'cowork');
      await seed(other, `${bytes(rows)}\n`);
      const untouched = await raw(other);
      const said = `Couldn't change this because it belongs to ${where}. Change it there.`;
      await whileKnownAs(chosen, id, async () => {
        expect(await rejection(remove(chosen, 'a'))).toBe(said);
        expect(await rejection(dispatch(chosen, 'a'))).toBe(said);
        expect(await raw(other)).toBe(untouched);
        expect(steps).toEqual([]);
        await expect(remove(id, 'a')).resolves.toEqual(done);
        expect(await raw(other)).toBe(bytes([rows[1]]));
      });
    },
  );

  test('refuses what may not be deleted, changing nothing', async () => {
    const ws = await seeded();
    const untouched = await raw(ws);
    const never = { kind: 'never' };
    const protectedEntry = {
      kind: 'failed_precondition',
      code: 'core.workEntry.protected',
      retry: never,
    };
    const live = (): void => {
      jest
        .spyOn(BackgroundWork, 'assertWorktreeCanBeRemoved')
        .mockImplementationOnce(() => {
          throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
        });
    };
    const replaced = (): void => {
      const list = CoworkWorkEntries.listWorkEntries;
      jest
        .spyOn(CoworkWorkEntries, 'listWorkEntries')
        .mockImplementationOnce(list)
        .mockImplementationOnce(async (...args) =>
          (await list(...args)).map((entry) => ({ ...entry, createdAt: T1 })),
        );
    };
    expect(await rejection(remove(ws.id, 'Bad Id'))).toContain(
      'Invalid entryId',
    );
    for (const [scope, entryId, said, refusal, arrange] of [
      [
        SHARED_CONTAINER_VIEWER_PROJECT_ID,
        'a',
        READ_ONLY_SCOPE_ERROR,
        {
          kind: 'failed_precondition',
          code: 'core.workEntry.readOnlyScope',
          retry: never,
        },
      ],
      [
        ws.id,
        'missing',
        'Unknown work entry missing',
        {
          kind: 'not_found',
          code: 'core.workEntry.notFound',
          retry: never,
        },
      ],
      [
        ws.id,
        'a',
        BACKGROUND_WORK_REMOVAL_REFUSAL,
        {
          kind: 'failed_precondition',
          code: 'core.workEntry.activeWork',
          retry: never,
        },
        live,
      ],
      [
        ws.id,
        'a',
        undefined,
        {
          kind: 'conflict',
          code: 'core.workEntry.incarnationChanged',
          retry: { kind: 'after_refresh', resource: 'core.workEntry' },
        },
        replaced,
      ],
    ] as const) {
      arrange?.();
      expect(await typed(dispatch(scope, entryId))).toEqual(refusal);
      if (said === undefined) continue;
      arrange?.();
      expect(await rejection(remove(scope, entryId))).toBe(said);
    }
    for (const [kind, id, said] of [
      [
        'bot',
        BOT_PRIMARY_SCOPE_ID,
        new PrimaryChatProtectedError('delete').message,
      ],
      [
        'app-advisor',
        APP_ADVISOR_WORKTREE_ID,
        'The legacy App Advisor global slot cannot be deleted',
      ],
    ] as const) {
      const owner = workspace(kind);
      const kept = bytes([{ id, createdAt: T0 }]);
      await seed(owner, kept);
      expect(await rejection(remove(owner.id, id))).toBe(said);
      expect(await typed(dispatch(owner.id, id))).toEqual(protectedEntry);
      expect(await raw(owner)).toBe(kept);
    }
    expect(await raw(ws)).toBe(untouched);
    expect(steps).toEqual([]);
    expect(queue.commit).not.toHaveBeenCalled();
  });

  test.each([
    ['capture', [], true],
    ['cleanup', ['a'], false],
    ['remove', ['a'], false],
  ] as const)(
    'a deletion that fails at %s keeps the entry, and trying again finishes with one archive',
    async (at, kept, sameRequest) => {
      const ws = await seeded();
      const untouched = await raw(ws);
      const key = randomUUID();
      const attempt = (): Promise<unknown> =>
        preserveRuntimeCauseError(dispatch(ws.id, 'a', { key }));
      failing = at;
      expect(await rejection(attempt())).toBe(`${at} failed`);
      expect(await raw(ws)).toBe(untouched);
      expect(await archived(ws)).toEqual(kept);
      expect(queue.rollback).toHaveBeenCalledTimes(1);
      expect(queue.commit).not.toHaveBeenCalled();
      expect(stopWatchers).not.toHaveBeenCalled();
      expect(resumeWatchers.mock.calls).toEqual([[ws.id, 'a']]);
      failing = undefined;
      if (!sameRequest) {
        expect(await rejection(attempt())).toBe(`${at} failed`);
        expect(await raw(ws)).toBe(untouched);
      }
      expect(await (sameRequest ? attempt() : dispatch(ws.id, 'a'))).toEqual(
        done,
      );
      expect(await raw(ws)).toBe(bytes([rows[1]]));
      expect(await archived(ws)).toEqual(['a']);
    },
  );

  test.each([false, true])(
    'the archive hook runs before cleanup and can stop deletion (throws: %s)',
    async (fails): Promise<void> => {
      const ws = await seeded();
      const untouched = await raw(ws);
      const key = randomUUID();
      const served = DESKTOP_WORK_ENTRY_HOST.delete.bind(
        DESKTOP_WORK_ENTRY_HOST,
      );
      jest
        .spyOn(DESKTOP_WORK_ENTRY_HOST, 'delete')
        .mockImplementation((workspaceId, entryId, options) =>
          served(workspaceId, entryId, {
            ...options,
            onArchiveCommitted: (): void => {
              steps.push('committed');
              options.onArchiveCommitted();
              if (fails) throw new Error('archive hook failed');
            },
          }),
        );
      const attempt = (): Promise<unknown> =>
        preserveRuntimeCauseError(dispatch(ws.id, 'a', { key }));
      if (fails) {
        expect(await rejection(attempt())).toBe('archive hook failed');
        expect(await rejection(attempt())).toBe('archive hook failed');
        expect(steps).toEqual(['sessions', 'capture', 'committed']);
        expect(await raw(ws)).toBe(untouched);
        expect(queue.rollback).toHaveBeenCalledTimes(1);
        expect(queue.commit).not.toHaveBeenCalled();
      } else {
        expect(await attempt()).toEqual(done);
        expect(steps).toEqual([
          'sessions',
          'capture',
          'committed',
          'cleanup',
          'remove',
        ]);
      }
      expect(await archived(ws)).toEqual(['a']);
    },
  );

  test('answers a repeated request once', async () => {
    const ws = await seeded();
    const key = randomUUID();
    let open = (): void => undefined;
    captureOpen = new Promise((resolve) => {
      open = resolve;
    });
    const first = dispatch(ws.id, 'a', { key });
    expect(await typed(dispatch(ws.id, 'a', { key }))).toEqual({
      kind: 'unavailable',
      code: 'core.workEntry.requestInProgress',
      retry: { kind: 'same_idempotency_key' },
    });
    open();
    expect(await first).toEqual(done);
    expect(await dispatch(ws.id, 'a', { key })).toEqual(done);
    expect(await typed(dispatch(ws.id, 'b', { key }))).toHaveProperty(
      'code',
      'core.workEntry.idempotencyKeyReused',
    );
    expect(await raw(ws)).toBe(bytes([rows[1]]));

    jest.spyOn(DESKTOP_WORK_ENTRY_HOST, 'isRetired').mockResolvedValue(true);
    expect(await typed(dispatch(ws.id, 'missing'))).toEqual({
      kind: 'not_found',
      code: 'core.workEntry.workspaceNotFound',
      retry: { kind: 'never' },
    });
  });

  test.each(['check 1', 'check 2', 'check 3', 'check 4', 'confirmation'])(
    'a paired device whose access ends at its %s deletes nothing',
    async (refusedAt) => {
      jest
        .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
        .mockImplementation((_project, _worktree, _created, beforeDispose) => {
          beforeDispose?.();
          beforeDispose?.();
          return Promise.resolve('retirement-a');
        });
      const ws = await seeded();
      const untouched = await raw(ws);
      let checks = 0;
      const attempt = (refuse: boolean): Promise<unknown> => {
        checks = 0;
        return deleteWorkEntry({
          workspaceId: ws.id,
          entryId: 'a',
          beforeTeardown: () => {
            checks += 1;
            if (refuse && refusedAt === `check ${String(checks)}`)
              throw new Error('Access ended.');
          },
          confirmBeforeCommit: () =>
            refuse && refusedAt === 'confirmation'
              ? Promise.reject(new Error('Access ended.'))
              : Promise.resolve(),
        });
      };
      expect(await rejection(attempt(true))).toBe('Access ended.');
      expect(await raw(ws)).toBe(untouched);
      expect(await archived(ws)).toEqual([]);
      expect(steps).not.toContain('capture');
      expect(await attempt(false)).toEqual(done);
      expect(checks).toBe(4);
    },
  );

  test.each([
    ['replaced', [{ ...rows[0], createdAt: T1 }, rows[1]]],
    ['removed', [rows[1]]],
    ['gone with its registry', undefined],
  ])(
    'an entry %s while its browser closes is left as it is',
    async (_change, next) => {
      const ws = await seeded();
      jest
        .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
        .mockImplementation(async () => {
          if (next) await seed(ws, bytes(next));
          else await rm(registryPath(ws));
          return 'retirement-a';
        });
      expect(await typed(dispatch(ws.id, 'a'))).toMatchObject({
        kind: 'conflict',
        code: 'core.workEntry.incarnationChanged',
      });
      expect(steps).toEqual([]);
      if (next) expect(await raw(ws)).toBe(bytes(next));
      else expect(await exists(registryPath(ws))).toBe(false);
      expect(
        BrowserLifecycle.commitTaskBrowserRetirement,
      ).toHaveBeenCalledTimes(next ? 1 : 0);
      expect(
        BrowserLifecycle.abortTaskBrowserRetirement,
      ).not.toHaveBeenCalled();
    },
  );

  const pairedWhile = (paired: () => boolean): unknown =>
    jest.spyOn(BridgeWindow, 'remoteBridgeCommitGuard').mockReturnValue(paired);

  test('says why the archive failed even when letting go of the browser fails too, and that failure on its own', async () => {
    const ws = await seeded();
    const abort = jest.mocked(BrowserLifecycle.abortTaskBrowserRetirement);
    failing = 'capture';
    const attempt = (): Promise<string> =>
      rejection(preserveRuntimeCauseError(dispatch(ws.id, 'a')));
    abort.mockRejectedValueOnce(new Error('abort failed'));
    expect(await attempt()).toBe('capture failed');
    jest
      .spyOn(CoworkWorkEntries, 'workEntryRegistryExists')
      .mockRejectedValueOnce(new Error('registry unreadable'));
    expect(await attempt()).toBe('capture failed');
    abort.mockRejectedValueOnce(new Error('abort failed'));
    expect(
      await rejection(
        withWorkEntryDeletionRetirement(
          { workspaceId: ws.id, entryId: 'a' },
          () => Promise.resolve('kept'),
        ),
      ),
    ).toBe('abort failed');
    expect(await archived(ws)).toEqual([]);
    expect(await listWorkEntryIds(ws.id)).toEqual(['a', 'b']);
  });

  test.each<[string, () => unknown, ran: string[] | undefined]>([
    [
      'before it runs',
      (): unknown =>
        jest
          .spyOn(BridgeWindow, 'listGoneRemoteBridgeIds')
          .mockReturnValue([1]),
      [],
    ],
    [
      'while its settings are read',
      (): unknown => {
        let paired = true;
        jest
          .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
          .mockImplementation(() => {
            paired = false;
            return Promise.resolve(7);
          });
        return pairedWhile(() => paired);
      },
      [],
    ],
    [
      'once its chats have stopped',
      (): unknown => pairedWhile(() => !steps.includes('sessions')),
      ['sessions'],
    ],
    [
      'once the archive is saved',
      (): unknown => pairedWhile(() => !steps.includes('capture:locked')),
      undefined,
    ],
  ])(
    'a device unpaired %s archives nothing unless the archive was already saved',
    async (_when, unpair, ran) => {
      const ws = await seeded();
      const untouched = await raw(ws);
      unpair();
      const archiving = remove(ws.id, 'a', { lockAfterArchive: true });
      if (ran) {
        expect(await rejection(archiving)).toBe(
          SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
        );
        expect(steps).toEqual(ran);
        expect(await raw(ws)).toBe(untouched);
        expect(queue.commit).not.toHaveBeenCalled();
      } else {
        expect(await archiving).toEqual(done);
        expect(await raw(ws)).toBe(bytes([rows[1]]));
      }
    },
  );

  test('once the entry is gone, a later step that fails never reports the deletion as failed', async () => {
    const logged = jest
      .spyOn(MainLogging, 'logMainProcessError')
      .mockImplementation(() => undefined);
    const error = new Error('later step failed');
    const fails = (): never => {
      throw error;
    };
    const later: [string, string, () => unknown][] = [
      [
        'queue',
        'Could not settle the removed Work Entry queue',
        () => queue.commit.mockImplementationOnce(fails),
      ],
      [
        'ledger',
        'Could not notify Ledger of Work Entry removal',
        () =>
          jest
            .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
            .mockImplementationOnce(fails),
      ],
      [
        'chats',
        'Could not publish standalone chat removal',
        () =>
          jest
            .spyOn(StandaloneChatService, 'emitStandaloneChatRemovals')
            .mockImplementationOnce(fails),
      ],
      [
        'watchers',
        'Could not finish Work Entry watcher cancellation',
        () => stopWatchers.mockRejectedValueOnce(error),
      ],
      [
        'browser',
        'Work Entry browser retirement remains pending',
        () =>
          jest
            .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
            .mockRejectedValueOnce(error),
      ],
    ];
    expect(later).toHaveLength(5);
    for (const [name, message, breakIt] of later) {
      const ws = await seeded();
      logged.mockClear();
      stopWatchers.mockClear();
      jest.mocked(BrowserLifecycle.commitTaskBrowserRetirement).mockClear();
      breakIt();
      expect({ name, answer: await dispatch(ws.id, 'a') }).toEqual({
        name,
        answer: { browserCleanupPending: name === 'browser' },
      });
      expect(await raw(ws)).toBe(bytes([rows[1]]));
      expect(logged).toHaveBeenCalledWith(message, error);
      expect(
        BrowserLifecycle.commitTaskBrowserRetirement,
      ).toHaveBeenCalledTimes(1);
      expect(stopWatchers).toHaveBeenCalledTimes(1);
    }
  });

  test('one permission to delete covers one entry, once', async () => {
    const ws = await seeded();
    const invalid = 'Invalid or already consumed Work Entry retirement.';
    const [entry] = await listWorkEntries(ws.id, { strictRead: true });
    const target = { workspaceId: ws.id, entryId: 'a' };
    expect(
      await rejection(
        deleteWorkEntry({
          ...target,
          retirement: { ...target, entry, retentionDays: 7 },
        }),
      ),
    ).toBe(invalid);
    await withWorkEntryDeletionRetirement(target, async (retirement) => {
      if (!retirement) throw new Error('Expected a retirement');
      expect(
        await rejection(
          deleteWorkEntry({ ...target, entryId: 'b', retirement }),
        ),
      ).toBe(invalid);
      expect(await deleteWorkEntry({ ...target, retirement })).toEqual(done);
      expect(await rejection(deleteWorkEntry({ ...target, retirement }))).toBe(
        invalid,
      );
    });
    expect(await raw(ws)).toBe(bytes([rows[1]]));
  });

  test("removing a worktree holds this app's own chats until it is done", async () => {
    const removal = runWithWorktreeArchiveDeletionLifecycle(
      'repo',
      'wt-1',
      () => {
        expect(queue.commit).not.toHaveBeenCalled();
        return Promise.resolve('removed');
      },
    );
    expect(await removal).toBe('removed');
    expect(queue.commit).toHaveBeenCalledTimes(1);
    expect(queue.rollback).not.toHaveBeenCalled();
    await expect(
      runWithWorktreeArchiveDeletionLifecycle('repo', 'wt-1', () =>
        Promise.reject(new Error('removal failed')),
      ),
    ).rejects.toThrow('removal failed');
    expect(queue.commit).toHaveBeenCalledTimes(1);
    expect(queue.rollback).toHaveBeenCalledTimes(1);
  });

  test('while the background service holds chats, removes only what it can hold still', async () => {
    jest.mocked(ScopeQueue.beginChatQueueScopeDeletion).mockRestore();
    jest.spyOn(ChatQueue, 'getChatQueueService').mockImplementation(() => {
      throw new Error('Main has no chat queue.');
    });
    jest.spyOn(ChatState, 'getAdmittedChatStateService').mockReturnValue(null);
    const unserved = {
      payload: {
        kind: 'capability_unavailable',
        message:
          'Removing these chats is not available from the background service yet.',
        details: { reason: 'scope_queue_unserved' },
        retry: { kind: 'never' },
      },
    };
    const ws = await seeded('unregistered');
    const untouched = await raw(ws);
    const target = { workspaceId: ws.id, entryId: 'a' };
    for (const refused of [deleteWorkEntry(target), archiveWorkEntry(target)])
      await expect(refused).rejects.toMatchObject(unserved);
    await expect(
      deleteWorkEntry({
        workspaceId: projectIdForBotId('bot_01m8s1g2qf0nex3ns0tne8ac24'),
        entryId: BOT_PRIMARY_SCOPE_ID,
      }),
    ).rejects.toBeInstanceOf(PrimaryChatProtectedError);
    expect(
      BrowserLifecycle.prepareTaskBrowserRetirement,
    ).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    expect(await raw(ws)).toBe(untouched);

    const workspaceType = (id: string): 'single-repo' | null =>
      id === 'served' ? 'single-repo' : null;
    jest
      .spyOn(WorkspaceRegistry, 'getWorkspaceType')
      .mockImplementation(workspaceType);
    const order: string[] = [];
    const daemon = jest.fn(
      (
        operation: string,
        _params: unknown,
        attempt: { markReached(): void; markDispatched(): void },
      ): Promise<unknown> => {
        order.push(operation);
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve(
          operation.endsWith('.begin')
            ? { fenceId: 'fence-1', expiresAt: '2026-12-18T12:00:00.000Z' }
            : { outcome: 'applied', removedChatIds: [], released: true },
        );
      },
    );
    const { createChatScopeDeletion, setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const route = createChatScopeRoute(
      partial({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon,
        workspaceType,
        registryComplete: () => true,
      }),
    );
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () => route,
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    const removal = (workspaceId: string): Promise<string> =>
      runWithWorktreeArchiveDeletionLifecycle(workspaceId, 'wt-1', () => {
        order.push('remove');
        return Promise.resolve('removed');
      });
    try {
      expect(await removal('served')).toBe('removed');
      expect(order).toEqual([
        'core.chat.scope.deletion.begin',
        'remove',
        'core.chat.scope.deletion.complete',
      ]);
      await expect(removal('unserved')).rejects.toMatchObject(unserved);
      expect(order).toHaveLength(3);
    } finally {
      setChatScopeDeletionForTests();
    }
  });
});

describe('removing an entry automatically or with a Bot', () => {
  const LEGACY_BOT = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
  const WARNING = 'Failed to remove attachments for this worktree';
  type Run = (ws: Workspace, entryId: string) => Promise<unknown>;
  type State = 'untouched' | 'archived' | 'removed' | 'removed and locked';
  interface Row {
    name: string;
    run: Run;
    route?: RemovalRoute;
    kind?: Kind;
    entryId?: string;
    lastTouchedAt?: string;
    faults?: RemovalFaults;
    attempts: [answer: string | object | undefined, state: State][];
  }
  const kept = { retained: true, warnings: [] };
  const direct =
    (options: Partial<Parameters<typeof archiveWorkEntry>[0]> = {}): Run =>
    (ws, entryId) =>
      archiveWorkEntry({ workspaceId: ws.id, entryId, ...options });
  const autoDelete =
    (mode: 'delete' | 'archive', trigger: 'auto-delete' | 'agent'): Run =>
    (ws, entryId) =>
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
        trigger === 'auto-delete' ? () => Promise.resolve({}) : undefined,
      );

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
  afterAll(resetDaemonBotsRouteForTesting);
  const migrate: Run = (_ws, taskId) => {
    jest
      .spyOn(
        jest.requireMock<typeof BotRegistryStore>('../../bots/store-runtime'),
        'readBotRegistryLoadState',
      )
      .mockResolvedValue(
        partial({
          status: 'ready',
          record: { botId: LEGACY_BOT, deletedAt: null },
        }),
      );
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
  const migrationFailed = {
    result: { value: { outcome: { kind: 'failed' } } },
  };
  const changed = 'Auto Delete eligibility changed before deletion';
  const protectedMessage = new PrimaryChatProtectedError('archive').message;

  const table: Row[] = [
    {
      name: 'Auto Delete removes it, and passes on what cleanup left behind',
      run: autoDelete('delete', 'auto-delete'),
      lastTouchedAt: T0,
      faults: { cleanupWarnings: [WARNING] },
      attempts: [[{ warnings: [WARNING] }, 'removed']],
    },
    {
      name: 'Auto Delete set to archive locks the archive',
      run: autoDelete('archive', 'auto-delete'),
      lastTouchedAt: T0,
      attempts: [[{}, 'removed and locked']],
    },
    {
      name: 'an agent may remove an entry used since',
      run: autoDelete('delete', 'agent'),
      lastTouchedAt: T1,
      attempts: [[{}, 'removed']],
    },
    {
      name: 'an entry used since a chosen time stays',
      run: direct({ expectedLastTouchedAt: T1 }),
      lastTouchedAt: T0,
      attempts: [[changed, 'untouched']],
    },
    {
      name: 'an entry used since stays, with no time given',
      run: direct({ revalidateAutoArchivePolicy: () => Promise.resolve({}) }),
      lastTouchedAt: T0,
      attempts: [[changed, 'untouched']],
    },
    {
      name: 'Auto Delete turned off meanwhile',
      run: direct({
        expectedLastTouchedAt: T0,
        revalidateAutoArchivePolicy: () =>
          Promise.reject(new Error('Auto Delete is off')),
      }),
      lastTouchedAt: T0,
      attempts: [['Auto Delete is off', 'untouched']],
    },
    {
      name: "a deleted Bot's Tasks are archived",
      run: (ws, entryId) => MAIN_BOT_DELETION_HOST.archiveTask(ws.id, entryId),
      kind: 'bot',
      attempts: [[undefined, 'removed']],
    },
    {
      name: 'an older Bot is not migrated past active work',
      run: migrate,
      kind: 'app-advisor',
      faults: { activeWorkOnCall: 2 },
      attempts: [[migrationFailed, 'untouched']],
    },
    {
      name: 'an older Bot is not migrated past work started meanwhile',
      run: migrate,
      kind: 'app-advisor',
      faults: { activeWorkOnCall: 3 },
      attempts: [[migrationFailed, 'untouched']],
    },
    {
      name: "a Bot's main chat",
      run: direct(),
      kind: 'bot',
      entryId: BOT_PRIMARY_SCOPE_ID,
      attempts: [[protectedMessage, 'untouched']],
    },
    {
      name: "the App Advisor's old main chat",
      run: direct(),
      kind: 'app-advisor',
      entryId: APP_ADVISOR_WORKTREE_ID,
      attempts: [
        ['The legacy App Advisor global slot cannot be deleted', 'untouched'],
      ],
    },
    {
      name: 'an unknown entry',
      run: (ws) => archiveWorkEntry({ workspaceId: ws.id, entryId: 'missing' }),
      attempts: [['Unknown work entry missing', 'untouched']],
    },
    {
      name: 'another entry under the same id',
      run: direct({ expectedCreatedAt: T1 }),
      attempts: [
        ['The work entry identity changed before deletion', 'untouched'],
      ],
    },
    {
      name: 'an entry still working',
      run: direct(),
      faults: { activeWorkOnCall: 1 },
      attempts: [[BACKGROUND_WORK_REMOVAL_REFUSAL, 'untouched']],
    },
    {
      name: 'unreadable archive settings',
      run: direct(),
      faults: { retention: new Error('Retention unreadable') },
      attempts: [['Retention unreadable', 'untouched']],
    },
    {
      name: 'chats that will not stop',
      run: direct(),
      faults: { sessionDestroy: new Error('Session teardown failed') },
      attempts: [['Session teardown failed', 'untouched']],
    },
    {
      name: 'an archive that cannot be saved',
      run: direct(),
      faults: { capture: new Error('Capture failed') },
      attempts: [['Capture failed', 'untouched']],
    },
    {
      name: 'a watcher commit failure after row removal',
      run: direct(),
      route: 'in_process',
      faults: { watcherCommit: new Error('Watcher commit failed') },
      attempts: [['Watcher commit failed', 'removed']],
    },
    {
      name: 'a cleanup that fails, then a retry',
      run: direct(),
      faults: { cleanupOnce: new Error('Cleanup failed') },
      attempts: [
        ['Cleanup failed', 'archived'],
        [kept, 'removed'],
      ],
    },
    {
      name: 'chats whose stop reason cannot be noted',
      run: direct(),
      faults: {
        causeMark: new Error('Cause mark failed'),
        sessionList: new Error('Sessions unreadable'),
      },
      attempts: [[kept, 'removed']],
    },
    {
      name: 'the service holds the chats',
      run: direct({ lockAfterArchive: true }),
      route: 'daemon',
      attempts: [[kept, 'removed and locked']],
    },
    {
      name: 'the service will not remove the chats',
      run: direct(),
      route: 'daemon',
      faults: { daemonWipe: 'rejected' },
      attempts: [[protectedMessage, 'archived']],
    },
    {
      name: 'a refused archive, when letting go of the chats fails too',
      run: direct(),
      route: 'daemon',
      faults: {
        daemonCapture: 'refused',
        daemonAbort: new Error('Abort failed'),
        watcherRelease: new Error('Release failed'),
      },
      attempts: [['The capture was refused', 'untouched']],
    },
    {
      name: 'the service stops answering once the entry is gone',
      run: direct(),
      route: 'daemon',
      faults: { daemonServiceComplete: new Error('Service fence lost') },
      attempts: [[kept, 'removed']],
    },
  ];

  test.each(table.map((row) => [row.name, row] as const))(
    '%s',
    async (_name, row) => {
      const { kind = 'cowork', route = 'in_process', entryId = 'a' } = row;
      const ws = workspace(kind);
      await seed(
        ws,
        bytes(
          [entryId, 'b'].map((id) => ({
            id,
            title: id,
            createdAt: T0,
            ...(id === entryId &&
              row.lastTouchedAt && { lastTouchedAt: row.lastTouchedAt }),
            summary: MISSING_SUMMARY,
          })),
        ),
      );
      const recorder = await traceWorkEntryRemoval({
        route,
        workspace: ws,
        entryId,
        faults: row.faults,
      });
      try {
        expect(row.attempts.length).toBeGreaterThan(0);
        for (const [answer, state] of row.attempts) {
          const { result, error } = await recorder.outcome(() =>
            row.run(ws, entryId),
          );
          if (typeof answer === 'string') expect(error?.message).toBe(answer);
          else {
            expect(error).toBeUndefined();
            if (answer) expect(result).toMatchObject(answer);
          }
          const gone = state.startsWith('removed');
          expect(await recorder.disk()).toEqual({
            rows: gone ? ['b'] : [entryId, 'b'],
            archive:
              state === 'untouched'
                ? 'none'
                : {
                    locked: state === 'removed and locked',
                    chatCount: 1,
                    archivedChatCount: 0,
                  },
            entryData: !gone,
            liveChats: !gone,
          });
          const effects = recorder.effects.splice(0);
          if (row.faults?.sessionDestroy || row.faults?.capture) {
            expect(effects).toEqual([
              row.faults.sessionDestroy
                ? 'queue.rollback(sessionsDestroyed=false)'
                : 'queue.rollback(sessionsDestroyed=true)',
            ]);
          }
          if (row.faults?.watcherCommit) {
            expect(error).toEqual({
              class: 'Error',
              message: 'Watcher commit failed',
            });
            expect(effects).toEqual([
              'capture.committed',
              'mode.discard',
              'data.hold',
              'row.remove',
              'queue.rollback(sessionsDestroyed=true)',
            ]);
            continue;
          }
          if (!gone) {
            expect(effects).not.toContain('row.remove');
            expect(effects).not.toContain('archived.broadcast');
            continue;
          }
          const order = [
            'capture.committed',
            ...(route === 'daemon'
              ? ['daemon.complete(wipe=true)', 'secrets.revoke']
              : []),
            'mode.discard',
            'data.hold',
            'row.remove',
            'queue.commit',
            'archived.broadcast',
          ];
          expect(effects.filter((effect) => order.includes(effect))).toEqual(
            order,
          );
        }
      } finally {
        await recorder.dispose();
      }
    },
  );
});

describe('sidebar groups', () => {
  const CHANNELS = {
    create: IPC_CHANNELS.sidebarItemGroupsCreate,
    update: IPC_CHANNELS.sidebarItemGroupsUpdate,
    ungroup: IPC_CHANNELS.sidebarItemGroupsUngroup,
    'item.move': IPC_CHANNELS.sidebarItemGroupsMoveItem,
    move: IPC_CHANNELS.sidebarItemGroupsMoveGroup,
  };
  type Change = keyof typeof CHANNELS;
  const rows = ['a', 'b', 'c'].map((id) => ({
    id,
    title: id,
    createdAt: T0,
    summary: MISSING_SUMMARY,
  }));
  const [a, b, c] = rows;
  const never = { kind: 'never' };

  const change = (name: Change, id: string, params: object): Promise<unknown> =>
    send(CHANNELS[name], {
      scope:
        id === APP_ADVISOR_PROJECT_ID
          ? { appAdvisor: true }
          : { workspaceLocalId: id },
      ...params,
    });
  const dispatch = (
    name: Change,
    workspaceId: string,
    params: object,
    key?: string,
  ): Promise<unknown> =>
    instruct(
      `core.sidebar.group.${name}`,
      { scope: { workspaceId }, ...params },
      { key },
    );
  const groupsPath = (ws: Workspace): string =>
    join(ws.root, 'sidebar-item-groups.json');
  const saved = async (
    ws: Workspace,
  ): Promise<{ groups: string | null; rows: string }> => ({
    groups: (await exists(groupsPath(ws)))
      ? await readFile(groupsPath(ws), 'utf8')
      : null,
    rows: await raw(ws),
  });
  async function makeReadable(ws: Workspace): Promise<void> {
    await writeFiles(ws.root, {
      'work-entries.json': bytes(rows),
      'workspace.json': JSON.stringify({
        version: 1,
        type: 'cowork',
        repos: [],
        cowork: { createdAt: T0, archiveRetentionDays: 7 },
      }),
    });
  }
  async function project(kind: Kind = 'cowork'): Promise<Workspace> {
    const ws = workspace(kind);
    await makeReadable(ws);
    return ws;
  }
  const groupOf = async (ws: Workspace, itemId: string): Promise<string> =>
    z
      .object({ id: z.string() })
      .parse(await change('create', ws.id, { itemId })).id;

  desktopRuntime(registerSidebarItemGroupHandlers);
  const service = backgroundService();
  beforeAll(() => {
    initializeSidebarItemGroups();
  });
  afterAll(recordReconciliations);

  test.each(['cowork', 'app-advisor'] as const)(
    'groups %s entries, moves them, and keeps an empty group where it was',
    async (kind) => {
      const ws = await project(kind);
      const created = await change('create', ws.id, { itemId: 'c' });
      const id = z.object({ id: z.string() }).parse(created).id;
      expect(id).toMatch(/^grp-[0-9a-f-]{36}$/);
      const first = {
        id,
        name: 'Group 1',
        color: 'neutral',
        collapsed: false,
        labelHidden: true,
        memberIds: ['c'],
      };
      expect(created).toEqual(first);
      const review = {
        id,
        name: 'Review',
        color: SIDEBAR_ITEM_GROUP_COLORS[2],
        collapsed: true,
        keepWhenEmpty: true,
      };
      const state = (groups: object[], order: object[]): object => ({
        groups: JSON.stringify({ version: 1, groups }, null, 2),
        rows: bytes(order),
      });
      expect(await saved(ws)).toEqual(state([first], [a, b, c]));

      for (const [name, params, groups, order] of [
        [
          'update',
          { name: '  Review  ', color: review.color, keepWhenEmpty: true },
          [{ ...review, collapsed: false, memberIds: ['c'] }],
          [a, b, c],
        ],
        [
          'update',
          { collapsed: true },
          [{ ...review, memberIds: ['c'] }],
          [a, b, c],
        ],
        [
          'item.move',
          { itemId: 'a', after: 'c' },
          [{ ...review, memberIds: ['c', 'a'] }],
          [b, c, a],
        ],
        [
          'move',
          { before: 'b' },
          [{ ...review, emptyAnchorId: 'b', memberIds: ['c', 'a'] }],
          [c, a, b],
        ],
        [
          'move',
          {},
          [{ ...review, emptyAnchorId: 'b', memberIds: ['c', 'a'] }],
          [c, a, b],
        ],
        [
          'item.move',
          { itemId: 'c', groupId: null },
          [{ ...review, emptyAnchorId: 'b', memberIds: ['a'] }],
          [c, a, b],
        ],
        [
          'item.move',
          { itemId: 'a', groupId: null },
          [{ ...review, emptyAnchorId: 'b', memberIds: [] }],
          [c, a, b],
        ],
        ['move', { after: 'b' }, [{ ...review, memberIds: [] }], [c, a, b]],
        ['ungroup', {}, [], [c, a, b]],
      ] as const) {
        await change(name, ws.id, { groupId: id, ...params });
        expect({ name, params, ...(await saved(ws)) }).toEqual({
          name,
          params,
          ...state([...groups], [...order]),
        });
      }
    },
  );

  test('refuses what it cannot do, with a reason, and changes nothing', async () => {
    const ws = await project();
    const groupId = await groupOf(ws, 'a');
    const emptied = await project();
    const empty = await groupOf(emptied, 'a');
    await change('update', emptied.id, { groupId: empty, keepWhenEmpty: true });
    await change('item.move', emptied.id, { itemId: 'a', groupId: null });
    const before = [await saved(ws), await saved(emptied)];
    const missing = `cowork-missing-${String(serial)}`;
    const viewer = SHARED_CONTAINER_VIEWER_PROJECT_ID;
    const anchor = {
      said: 'Invalid sidebar group move anchor',
      refusal: {
        kind: 'conflict',
        code: 'core.sidebar.invalidAnchor',
        retry: { kind: 'after_refresh', resource: 'core.sidebar' },
      },
    };
    const readOnly = {
      said: READ_ONLY_SCOPE_ERROR,
      refusal: {
        kind: 'failed_precondition',
        code: 'core.sidebar.readOnlyScope',
        retry: never,
      },
    };
    const unavailable = {
      said: 'Sidebar group project is unavailable',
      refusal: {
        kind: 'unavailable',
        code: 'core.sidebar.workspaceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    };
    const gone = {
      said: 'Sidebar item group no longer exists',
      code: 'group_not_found',
      refusal: {
        kind: 'not_found',
        code: 'core.sidebar.groupNotFound',
        retry: never,
      },
    };
    const notGroupable = {
      said: 'Sidebar item cannot be grouped',
      code: 'item_not_groupable',
      refusal: {
        kind: 'failed_precondition',
        code: 'core.sidebar.itemNotGroupable',
        retry: never,
      },
    };
    const refusals: [
      Change,
      string,
      object,
      { said: string; code?: string; refusal: object },
    ][] = [
      ['create', viewer, { itemId: 'a' }, readOnly],
      ['move', viewer, { groupId, after: 'b' }, readOnly],
      ['create', missing, { itemId: 'a' }, unavailable],
      ['move', missing, { groupId, after: 'b' }, unavailable],
      ['create', ws.id, { itemId: 'zz' }, notGroupable],
      ['update', ws.id, { groupId: 'grp-missing', name: 'R' }, gone],
      ['ungroup', ws.id, { groupId: 'grp-missing' }, gone],
      ['move', ws.id, { groupId: 'grp-missing', after: 'b' }, gone],
      ['item.move', ws.id, { itemId: 'b', groupId, before: 'nope' }, anchor],
      ['move', ws.id, { groupId, before: 'nope' }, anchor],
      ['move', ws.id, { groupId, after: 'a' }, anchor],
      ['move', emptied.id, { groupId: empty, before: 'nope' }, anchor],
    ];
    for (const [name, id, params, { said, code, refusal }] of refusals) {
      const shown = await change(name, id, params).catch(
        (error: unknown) => error,
      );
      const refused: unknown = expect.objectContaining({
        message: said,
        ...(code && { code }),
      });
      expect({ name, params, shown }).toEqual({ name, params, shown: refused });
      expect(await typed(dispatch(name, id, params))).toEqual(refusal);
    }
    expect(await rejection(change('create', 'Bad Id', { itemId: 'a' }))).toBe(
      'Invalid sidebar id: must be lowercase alphanumeric with hyphens',
    );
    expect(
      await typed(change('move', ws.id, { groupId, before: 'b', after: 'c' })),
    ).toMatchObject({ kind: 'invalid_argument' });
    expect([await saved(ws), await saved(emptied)]).toEqual(before);

    const newer = '{"version":2,"groups":[]}\n';
    await writeFile(groupsPath(ws), newer, 'utf8');
    expect(await typed(dispatch('ungroup', ws.id, { groupId }))).toEqual({
      kind: 'failed_precondition',
      code: 'core.sidebar.unsupportedVersion',
      retry: never,
    });
    expect((await saved(ws)).groups).toBe(newer);
  });

  const everyChange = (groupId: string): [Change, object][] => [
    ['create', { itemId: 'c' }],
    ['update', { groupId, name: 'R' }],
    ['item.move', { itemId: 'b', groupId }],
    ['move', { groupId, after: 'c' }],
    ['ungroup', { groupId }],
  ];

  test('a paired device whose access ends before the save changes nothing', async () => {
    const ws = await project();
    const groupId = await groupOf(ws, 'a');
    const before = await saved(ws);
    for (const [name, params] of everyChange(groupId)) {
      let allowed = true;
      jest
        .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(() => {
          const now = allowed;
          allowed = false;
          return now;
        });
      expect({
        name,
        said: await rejection(change(name, ws.id, params)),
      }).toEqual({ name, said: SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE });
      expect(
        await typed(
          runWithSidebarGroupCommitOptions({ canCommit: () => false }, () =>
            dispatch(name, ws.id, params),
          ),
        ),
      ).toEqual({
        kind: 'permission_denied',
        code: 'core.sidebar.callerRefused',
        retry: never,
      });
    }
    expect(await saved(ws)).toEqual(before);
  });

  test('no window, paired device or agent can change groups directly', async () => {
    const ws = await project();
    const groupId = await groupOf(ws, 'a');
    const before = await saved(ws);
    for (const [name, params] of everyChange(groupId)) {
      const operation = `core.sidebar.group.${name}`;
      for (const caller of UNTRUSTED_CALLERS)
        expect(
          await typed(
            instruct(
              operation,
              { scope: { workspaceId: ws.id }, ...params },
              { caller },
            ),
          ),
        ).toMatchObject({ kind: 'permission_denied' });
      expect(isAdminMethod(operation)).toBe(true);
      for (const surface of ['main', 'app-advisor'] as const)
        expect(relayAllows(surface, 'instruction', operation)).toBe(false);
    }
    expect(await saved(ws)).toEqual(before);
  });

  test('a repeated request keeps its answer, unless nothing had been saved', async () => {
    const reused = {
      kind: 'conflict',
      code: 'core.sidebar.idempotencyKeyReused',
      retry: never,
    };
    const ws = workspace('cowork');
    const key = randomUUID();
    const create = (): Promise<unknown> =>
      dispatch('create', ws.id, { itemId: 'c' }, key);
    expect(await typed(create())).toMatchObject({
      code: 'core.sidebar.workspaceUnavailable',
    });
    await makeReadable(ws);
    const { group } = z
      .object({ group: z.object({ id: z.string() }) })
      .parse(await create());
    expect(await create()).toMatchObject({ group: { id: group.id } });
    expect(
      await typed(dispatch('create', ws.id, { itemId: 'a' }, key)),
    ).toEqual(reused);
    const moveKey = randomUUID();
    const move = (params: object): Promise<unknown> =>
      dispatch('move', ws.id, { groupId: group.id, ...params }, moveKey);
    expect(await typed(move({ before: 'nope' }))).toMatchObject({
      code: 'core.sidebar.invalidAnchor',
    });
    expect(await move({ before: 'a' })).toEqual({});
    expect(await raw(ws)).toBe(bytes([c, a, b]));
    await seed(ws, bytes(rows));
    expect(await move({ before: 'a' })).toEqual({});
    expect(await raw(ws)).toBe(bytes(rows));

    const renameKey = randomUUID();
    const rename = (): Promise<unknown> =>
      dispatch('update', ws.id, { groupId: group.id, name: 'R' }, renameKey);
    const unapplied = new W5CommitRefusedError('unapplied-change', 'Not yet.');
    const edits = jest
      .spyOn(SidebarItemGroupsService.sidebarItemGroupsService, 'update')
      .mockRejectedValueOnce(
        new W5CommitRefusedError(
          'unapplied-change',
          'An earlier change to the worktree list has not finished saving.',
        ),
      );
    expect(await typed(rename())).toEqual({
      kind: 'unavailable',
      code: 'core.sidebar.unappliedChange',
      retry: { kind: 'same_idempotency_key' },
    });
    expect(await rename()).toEqual({});

    const failures: [Error, object][] = [
      [new Error('disk full'), { kind: 'internal' }],
      [
        new SidebarItemGroups.SidebarItemGroupsVersionError(2),
        { code: 'core.sidebar.unsupportedVersion' },
      ],
      [unapplied, { kind: 'internal' }],
    ];
    for (const [failure, refusal] of failures) {
      const half = await project();
      const half1 = randomUUID();
      jest
        .spyOn(SidebarItemGroups, 'writeSidebarItemGroups')
        .mockRejectedValueOnce(failure);
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await typed(dispatch('create', half.id, { itemId: 'a' }, half1)),
        ).toMatchObject(refusal);
      expect((await saved(half)).groups).toBeNull();
      expect(await dispatch('create', half.id, { itemId: 'a' })).toMatchObject({
        group: { memberIds: ['a'] },
      });
    }
    edits.mockRestore();
  });

  test("an agent may list another project's groups its own id once named, but not change them", async () => {
    const chosen = await project();
    const other = await project();
    const groupId = await groupOf(other, 'a');
    const before = await saved(other);
    const agent = { projectId: chosen.id, worktreeId: 'b' };
    const refused = {
      ok: false,
      error: {
        message:
          "Couldn't change this because it belongs to another project. Change it there.",
      },
    };
    await whileKnownAs(chosen.id, other.id, async () => {
      for (const action of [
        { type: 'sidebar.item_groups.update', groupId, name: 'Renamed' },
        { type: 'sidebar.item_groups.set_item', groupId },
      ] as const)
        expect(
          await dispatchSidebarItemGroupAction(action, agent),
        ).toMatchObject(refused);
      expect(
        await dispatchSidebarItemGroupAction(
          { type: 'sidebar.item_groups.list' },
          agent,
        ),
      ).toMatchObject({ ok: true, result: { groups: [{ id: groupId }] } });
    });
    expect(await saved(other)).toEqual(before);
  });

  test('a pipeline step moves a task into a group, takes it out, and says when it could not', async () => {
    const ws = await project();
    const groupId = await groupOf(ws, 'c');
    const olderId = 'older-tasks';
    const actions = createDesktopPipelineHostActions({
      assertTargetOwner: () => Promise.resolve(),
    });
    const into = { kind: 'id', groupId } as const;
    for (const [projectId, target, id, name, reason, members] of [
      [ws.id, into, groupId, 'Group 1', '', ['c', 'a']],
      [ws.id, { kind: 'remove' }, '', '', 'removed', ['c']],
      [
        ws.id,
        { kind: 'id', groupId: 'grp-gone' },
        '',
        '',
        'group_not_found',
        ['c'],
      ],
      [olderId, into, groupId, 'Group 1', '', ['c', 'a']],
    ] as const) {
      expect(
        await whileKnownAs(olderId, ws.id, () =>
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
          ),
        ),
      ).toEqual({
        status: 'success',
        outputs: {
          group_id: id,
          group_name: name,
          group_created: 'false',
          grouped: String(reason === ''),
          not_grouped_reason: reason,
        },
      });
      expect(JSON.parse((await saved(ws)).groups ?? '')).toMatchObject({
        groups: [{ memberIds: members }],
      });
    }
  });

  test("a code project's groups are saved by the background service, everything else here", async () => {
    const code = 'grouped-code';
    const readConfig = WorkspacePersistence.readWorkspaceConfigDetailed;
    jest
      .spyOn(WorkspacePersistence, 'readWorkspaceConfigDetailed')
      .mockImplementation((id) =>
        id === code
          ? Promise.resolve(
              partial({ authority: 'ok', config: { type: 'single-repo' } }),
            )
          : readConfig(id),
      );
    const groupId = 'grp-first';
    const group = {
      id: groupId,
      name: 'Review',
      color: 'neutral',
      collapsed: false,
      memberIds: ['c'],
    };
    const { assignToNamedGroup } =
      await import('../../pipelines/host-group-assignment');
    const assign = (): Promise<unknown> =>
      assignToNamedGroup(
        { workspaceLocalId: code },
        'a',
        'Review',
        'create-project-entry',
      );
    const changed: string[] = [];
    const stop = SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
      changed.push(id),
    );
    try {
      const requests = everyChange(groupId);
      for (const [name, params] of requests) {
        service.answers.push(() =>
          Promise.resolve(name === 'create' ? { group } : {}),
        );
        expect(await change(name, code, params)).toEqual(
          name === 'create' ? group : undefined,
        );
      }
      service.answers.push(() => Promise.resolve({ group, created: false }));
      expect(await assign()).toMatchObject({
        group_id: groupId,
        grouped: 'true',
        group_created: 'false',
      });
      const scope = { workspaceId: code };
      expect(service.sent.map(({ name, params }) => [name, params])).toEqual([
        ...requests.map(([name, params]) => [
          `core.sidebar.group.${name}`,
          { scope, ...params },
        ]),
        ['core.sidebar.group.assign', { scope, itemId: 'a', name: 'Review' }],
      ]);
      expect(changed).toContain(code);
    } finally {
      stop();
    }
    service.answers.push(() =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.sidebar.itemNotGroupable',
          message: 'Sidebar item cannot be grouped',
          retry: { kind: 'never' },
        }),
      ),
    );
    expect(await assign()).toMatchObject({
      grouped: 'false',
      not_grouped_reason: 'item_not_groupable',
    });

    service.sent.length = 0;
    service.offers = false;
    for (const refused of [
      change('create', code, { itemId: 'a' }),
      SidebarItemGroupsService.sidebarItemGroupsService.assignItemToNamedGroup({
        scope: { workspaceLocalId: code },
        itemId: 'a',
        name: 'Review',
      }),
    ])
      expect(await typed(refused)).toMatchObject({ kind: 'unavailable' });
    expect(await exists(join(getWorkspacesRootDir(), code))).toBe(false);
    service.offers = true;

    for (const kind of ['cowork', 'app-advisor'] as const) {
      const ws = await project(kind);
      await groupOf(ws, 'c');
      expect((await saved(ws)).groups).toContain('"c"');
    }
    jest
      .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(() => true);
    const refused = 'Sidebar group project is unavailable';
    const local = jest
      .spyOn(SidebarItemGroupsService.sidebarItemGroupsService, 'create')
      .mockRejectedValueOnce(new Error(refused));
    await expect(change('create', code, { itemId: 'a' })).rejects.toThrow(
      refused,
    );
    expect(local).toHaveBeenCalledTimes(1);
    expect(service.sent).toEqual([]);
  });
});

describe('renaming, finishing and pinning an entry', () => {
  const rows = [
    { id: 'a', createdAt: T0, lastTouchedAt: T0 },
    { id: 'b', createdAt: T0 },
  ];
  const [a, b] = rows;
  const signals: string[] = [];
  let telemetry: () => Promise<void>;

  const update = (
    ws: Workspace,
    entryId: string,
    patch: object,
  ): Promise<unknown> =>
    send(IPC_CHANNELS.workEntriesUpdate, {
      projectId: ws.id,
      entryId,
      ...patch,
    });
  const dispatch = (
    workspaceId: string,
    entryId: string,
    patch: object,
    options?: Parameters<typeof instruct>[2],
  ): Promise<unknown> =>
    instruct(
      'core.workEntry.update',
      { workspaceId, entryId, ...patch },
      options,
    );
  async function seeded(kind: Kind = 'cowork'): Promise<Workspace> {
    const ws = workspace(kind);
    await seed(ws, `${bytes(rows)}\n`);
    return ws;
  }
  const untouched = `${bytes(rows)}\n`;
  const pinned = { ...a, hasUserChanges: true, pinned: true };
  async function whileRemoved(
    ws: Workspace,
    work: (said: string) => Promise<void>,
  ): Promise<void> {
    await WorkspaceTargetExclusion.withWorkspaceTargetArchiveDrain(
      ws.id,
      'a',
      () =>
        work(
          'This worktree is being archived. Retry after archiving finishes.',
        ),
    );
    await WorkspaceTargetExclusion.withWorkspaceTargetAutoArchiveLease(
      ws.id,
      'a',
      () =>
        work(
          'This workspace target is being automatically deleted. Retry after deletion finishes.',
        ),
    );
  }

  desktopRuntime(registerWorkEntryHandlers);
  const service = backgroundService();
  let paired: jest.SpyInstance<boolean, [{ id: number }]>;
  beforeEach(() => {
    signals.length = 0;
    telemetry = (): Promise<void> => Promise.resolve();
    jest
      .spyOn(StandaloneChatService, 'emitStandaloneWorkEntrySummary')
      .mockImplementation(() => {
        signals.push('summary');
      });
    jest.spyOn(TelemetrySync, 'getTelemetrySyncService').mockReturnValue(
      partial({
        refreshWorktreeMetadata: (_workspaceId: string, entryId: string) => {
          signals.push(`telemetry:${entryId}`);
          return telemetry();
        },
      }),
    );
    paired = jest.spyOn(BridgeWindow, 'isRemoteBridgeSender');
  });

  describe('from a paired device, saved here', () => {
    beforeEach(() => {
      paired.mockReturnValue(true);
    });

    test.each(['cowork', 'app-advisor', 'bot'] as const)(
      'changes a %s entry and refreshes what shows it',
      async (kind) => {
        const ws = await seeded(kind);
        const renamed = {
          ...a,
          lastTouchedAt: T1,
          hasUserChanges: true,
          title: 'Renamed',
          status: 'done',
        };
        const cleared = { ...a, lastTouchedAt: T2, hasUserChanges: true };
        for (const [now, entryId, patch, saved] of [
          [T1, 'a', { title: ' Renamed ', status: 'done' }, [renamed, b]],
          [T2, 'a', { pinned: true }, [{ ...renamed, pinned: true }, b]],
          [
            T2,
            'a',
            { title: '', status: 'active', pinned: false },
            [cleared, b],
          ],
          [
            T2,
            'b',
            { title: null },
            [cleared, { ...b, hasUserChanges: true, lastTouchedAt: T2 }],
          ],
        ] as const) {
          setClock(now);
          signals.length = 0;
          expect(await update(ws, entryId, patch)).toBeUndefined();
          expect(await raw(ws)).toBe(bytes([...saved]));
          expect(signals).toEqual([
            ...(kind === 'cowork' ? ['summary'] : []),
            `telemetry:${entryId}`,
          ]);
        }
        expect(service.sent).toEqual([]);
      },
    );

    test('refuses what it cannot save, changing nothing', async () => {
      const ws = await seeded();
      const invalid = { kind: 'invalid_argument' };
      const badId = 'must be lowercase alphanumeric with hyphens';
      for (const [id, entryId, patch, said, refusal] of [
        [ws.id, 'Bad Id', {}, `Invalid entryId: ${badId}`, invalid],
        [
          ws.id,
          'a',
          { status: 'archived' },
          'Invalid work entry status archived',
          invalid,
        ],
        [
          ws.id,
          'a',
          { pinned: 'yes' },
          'Invalid work entry pinned state',
          invalid,
        ],
        [ws.id, 'a', { title: 5 }, undefined, invalid],
        [ws.id, 'a', { hasUserChanges: true }, undefined, invalid],
      ] as const) {
        if (said !== undefined)
          expect(await rejection(update(ws, entryId, patch))).toBe(said);
        expect(await typed(dispatch(id, entryId, patch))).toMatchObject(
          refusal,
        );
      }
      expect(signals).toEqual([]);
      expect(await dispatch(ws.id, 'missing', { pinned: true })).toEqual({
        updated: false,
      });
      expect(await dispatch(ws.id, 'a', {})).toEqual({ updated: false });
      expect(await raw(ws)).toBe(untouched);
    });

    test('an entry being removed takes a pin but no rename, which works once the removal ends', async () => {
      const ws = await seeded();
      const key = randomUUID();
      const finish = (): Promise<unknown> =>
        dispatch(ws.id, 'a', { status: 'done' }, { key });
      await whileRemoved(ws, async (said) => {
        expect(await rejection(update(ws, 'a', { title: 'Late' }))).toBe(said);
        expect(await typed(finish())).toEqual({
          kind: 'unavailable',
          code: 'core.workEntry.removalInProgress',
          retry: { kind: 'same_idempotency_key' },
        });
        await update(ws, 'a', { pinned: true });
        expect(await raw(ws)).toBe(bytes([pinned, b]));
      });
      expect(await finish()).toEqual({ updated: true });
    });

    test('a failed save is the answer to that request; a failed refresh is not', async () => {
      const ws = await seeded();
      const retired = jest
        .spyOn(DESKTOP_WORK_ENTRY_HOST, 'isRetired')
        .mockResolvedValue(false);
      const breakSave = (): unknown =>
        jest
          .spyOn(CoworkWorkEntries, 'updateWorkEntry')
          .mockRejectedValueOnce(new Error('disk full'));
      breakSave();
      const key = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(
          await rejection(
            preserveRuntimeCauseError(
              dispatch(ws.id, 'a', { pinned: true }, { key }),
            ),
          ),
        ).toBe('disk full');
      expect(signals).toEqual([]);
      retired.mockResolvedValue(true);
      breakSave();
      expect(await typed(dispatch(ws.id, 'a', { pinned: true }))).toEqual({
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
        retry: { kind: 'never' },
      });
      expect(await raw(ws)).toBe(untouched);
      telemetry = (): Promise<void> => Promise.reject(new Error('offline'));
      expect(await update(ws, 'a', { pinned: true })).toBeUndefined();
      expect(await raw(ws)).toBe(bytes([pinned, b]));
    });
  });

  describe('from this computer, saved by the background service', () => {
    const wrote = (updated: boolean) => (): Promise<unknown> =>
      Promise.resolve({ updated });
    const groupsChanged: string[] = [];
    let stop: () => void;
    beforeEach(() => {
      paired.mockReturnValue(false);
      service.revisions.set('core.workEntry.update', 2);
      groupsChanged.length = 0;
      stop = SidebarItemGroups.onSidebarItemGroupsChanged((id) =>
        groupsChanged.push(id),
      );
    });
    afterEach(() => {
      stop();
    });

    test('sends each change once, holding off a removal, and refreshes after the answer', async () => {
      const ws = await seeded();
      const { isArchivedWorkspaceOperationLockHeld } =
        await import('../archived-containers');
      const held = (): boolean =>
        WorkspaceTargetExclusion.isWorkspaceTargetRuntimeStartReserved(
          ws.id,
          'a',
        ) && isArchivedWorkspaceOperationLockHeld(ws.id);
      const patches = [
        { pinned: true },
        { title: 'T', pinned: true },
        { status: 'done' },
        { title: null, status: 'active', pinned: false },
      ];
      for (const patch of patches) {
        signals.length = 0;
        service.answers.push(() => {
          expect(signals).toEqual([]);
          expect({ patch, held: held() }).toEqual({
            patch,
            held: Object.keys(patch).join() !== 'pinned',
          });
          return Promise.resolve({ updated: true });
        });
        expect(await update(ws, 'a', patch)).toBeUndefined();
        expect(held()).toBe(false);
        expect(signals).toEqual(['summary', 'telemetry:a']);
      }
      expect(service.sent.map(({ name, params }) => [name, params])).toEqual(
        patches.map((patch) => [
          'core.workEntry.update',
          { workspaceId: ws.id, entryId: 'a', ...patch },
        ]),
      );
      expect(new Set(service.sent.map(({ key }) => key)).size).toBe(4);
      expect(groupsChanged).toEqual(patches.map(() => ws.id));
      service.answers.push(wrote(false));
      await update(ws, 'missing', { pinned: true });
      expect(groupsChanged).toHaveLength(4);
      expect(await raw(ws)).toBe(untouched);
    });

    test('refuses a rename while the entry is removed, but still pins it', async () => {
      const ws = await seeded();
      await whileRemoved(ws, async (said) => {
        for (const patch of [
          { title: 'Late', pinned: true },
          { status: 'done' },
        ])
          expect(await rejection(update(ws, 'a', patch))).toBe(said);
        service.answers.push(wrote(true));
        await update(ws, 'a', { pinned: true });
      });
      expect(service.sent.map(({ params }) => params)).toEqual([
        { workspaceId: ws.id, entryId: 'a', pinned: true },
        { workspaceId: ws.id, entryId: 'a', pinned: true },
      ]);
    });

    test('never saves here what the service refused or could not take', async () => {
      const ws = await seeded();
      const refused = {
        kind: 'failed_precondition',
        code: 'core.workEntry.notWorkEntryWorkspace',
        message: 'Project is not a cowork project',
        retry: { kind: 'never' },
      } as const;
      const tooOld = { kind: 'capability_unavailable' };
      service.answers.push(() =>
        Promise.reject(new CanopyOperationError(refused)),
      );
      expect(await payload(update(ws, 'a', { pinned: true }))).toMatchObject(
        refused,
      );
      service.sent.length = 0;
      service.offers = false;
      for (const patch of [
        { pinned: true },
        { title: 'T' },
        { status: 'done' },
      ])
        expect(await payload(update(ws, 'a', patch))).toMatchObject(tooOld);
      service.offers = true;
      service.revisions.clear();
      for (const patch of [{ title: 'T', pinned: true }, { status: 'done' }])
        expect(await payload(update(ws, 'a', patch))).toMatchObject(tooOld);
      expect(service.sent).toEqual([]);
      service.answers.push(wrote(true));
      await update(ws, 'a', { pinned: true });
      expect(service.sent).toHaveLength(1);
      service.down = true;
      signals.length = 0;
      expect(await payload(update(ws, 'a', { pinned: true }))).toEqual(
        DAEMON_OUTAGE,
      );
      expect(signals).toEqual([]);
      expect(await raw(ws)).toBe(untouched);
    });

    test('a lost answer is reported, not sent again, and shown once the change lands', async () => {
      const ws = await seeded();
      const { pollsMs } = WORK_ENTRY_UPDATE_SETTLE;
      WORK_ENTRY_UPDATE_SETTLE.pollsMs = [200, 300, 400];
      const shown = jest.fn();
      jest.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([
        partial({
          isDestroyed: () => false,
          webContents: { id: 7, send: shown },
        }),
      ]);
      try {
        service.answers.push(() => Promise.reject(new Error('lost')));
        expect(await payload(update(ws, 'a', { pinned: true }))).toMatchObject({
          kind: 'unavailable',
        });
        const [{ deadlineAt }] = service.sent;
        expect(Date.parse(deadlineAt ?? '')).toBeGreaterThan(Date.now());
        expect(signals).toEqual([]);
        const before = listChanged.length;
        await new Promise((resolve) => setTimeout(resolve, 100));
        await seed(ws, bytes([pinned, b]));
        await until(() => listChanged.length >= before + 2);
        expect(new Set(listChanged)).toEqual(new Set([ws.id]));
        expect(shown).toHaveBeenLastCalledWith(
          IPC_CHANNELS.standaloneChatMetaUpdated,
          { projectId: ws.id },
        );
        expect(service.sent).toHaveLength(1);
      } finally {
        WORK_ENTRY_UPDATE_SETTLE.pollsMs = pollsMs;
      }
    });

    test('a request from a device that disconnected is never treated as this computer', async () => {
      const ws = await seeded();
      jest.spyOn(BridgeWindow, 'listGoneRemoteBridgeIds').mockReturnValue([1]);
      await update(ws, 'a', { pinned: true });
      expect(service.sent).toEqual([]);
      expect(await raw(ws)).toBe(bytes([pinned, b]));
    });
  });

  test('the background service stops a save that is past its deadline', () => {
    const at = Date.parse(T1);
    const live = new AbortController().signal;
    const save = (call: object, now: number): unknown => {
      try {
        assertWorkEntryUpdateInTime(partial(call), now);
      } catch (error) {
        return error instanceof CanopyOperationError && error.payload.kind;
      }
      return 'allowed';
    };
    expect([
      save({ signal: live }, at + 1),
      save({ signal: live, deadlineAt: T1 }, at - 1),
      save({ signal: live, deadlineAt: T1 }, at),
      save({ signal: AbortSignal.abort('deadline'), deadlineAt: T1 }, at - 1),
    ]).toEqual([
      'allowed',
      'allowed',
      'deadline_exceeded',
      'deadline_exceeded',
    ]);
  });
});

describe('reordering entries', () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id, createdAt: T0 }));
  const inOrder = (order: string): string =>
    bytes([...order].flatMap((id) => rows.filter((row) => row.id === id)));
  const untouched = `${bytes(rows)}\n`;
  const revisionOf = (order: string): string =>
    workEntryRegistryRevision([...order].map((id) => ({ id, createdAt: T0 })));
  const reorder = (projectId: string, entryIds: unknown): Promise<unknown> =>
    send(IPC_CHANNELS.workEntriesReorder, { projectId, entryIds });
  async function seeded(): Promise<Workspace> {
    const ws = workspace('cowork');
    await seed(ws, untouched);
    return ws;
  }

  desktopRuntime(registerWorkEntryHandlers);
  const service = backgroundService();
  beforeAll(recordReconciliations);

  test('refuses a list too costly to check, wherever it would be saved', async () => {
    const ws = await seeded();
    const sparse: string[] = [];
    sparse[999_999] = 'b';
    for (const isPaired of [true, false]) {
      jest
        .spyOn(BridgeWindow, 'isRemoteBridgeSender')
        .mockReturnValue(isPaired);
      for (const entryIds of [
        sparse,
        Array.from(
          { length: CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS + 1 },
          (_value, index) => `e${String(index)}`,
        ),
        'a',
      ])
        expect(await typed(reorder(ws.id, entryIds))).toMatchObject({
          kind: 'invalid_argument',
          retry: { kind: 'never' },
        });
    }
    expect(service.sent).toEqual([]);
    expect(await raw(ws)).toBe(untouched);
  });

  describe('from a paired device, saved here', () => {
    beforeEach(() => {
      jest.spyOn(BridgeWindow, 'isRemoteBridgeSender').mockReturnValue(true);
    });
    const dispatch = (
      workspaceId: string,
      order: string,
      more: object = {},
      options?: Parameters<typeof instruct>[2],
    ): Promise<unknown> =>
      instruct(
        'core.workEntry.reorder',
        { workspaceId, entryIds: [...order], ...more },
        options,
      );

    test('saves the new order, also for a project known by its older id', async () => {
      const ws = await seeded();
      expect(await reorder(ws.id, ['c', 'a', 'b'])).toBeUndefined();
      expect(await raw(ws)).toBe(inOrder('cab'));
      const olderId = `legacy-chat-project-${String(serial)}`;
      await writeCoworkMigrationMap({ [olderId]: ws.id });
      try {
        await reorder(olderId, ['b', 'c', 'a']);
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
      expect(await raw(ws)).toBe(inOrder('bca'));
      expect(listChanged).toEqual([ws.id, ws.id]);
      await Promise.all([
        reorder(ws.id, ['b', 'a', 'c']),
        reorder(ws.id, ['c', 'b', 'a']),
      ]);
      expect(await raw(ws)).toBe(inOrder('cba'));
      reconciler.plan = { rows };
      expect(await dispatch(ws.id, 'bca')).toEqual({
        written: true,
        revision: revisionOf('abc'),
      });
      expect(await raw(ws)).toBe(inOrder('abc'));
      reconciler.plan = undefined;
      const bot = workspace('bot');
      expect(await reorder(bot.id, [])).toBeUndefined();
      expect(await dispatch(bot.id, '')).toEqual({
        written: false,
        revision: null,
      });
      expect(await exists(registryPath(bot))).toBe(false);
      expect(service.sent).toEqual([]);
    });

    test('refuses an order that would lose an entry', async () => {
      const ws = await seeded();
      const later = `${bytes([...rows, { id: 'd', createdAt: T1 }])}\n`;
      const mismatch = {
        said: 'Work entry reorder does not match entries',
        refusal: {
          kind: 'conflict',
          code: 'core.workEntry.reorderMismatch',
          retry: { kind: 'after_refresh', resource: 'core.workEntry' },
        },
      };
      const badId = 'must be lowercase alphanumeric with hyphens';
      const invalid = { kind: 'invalid_argument' };
      const refusals: [string, string, { said: string; refusal: object }][] = [
        [ws.id, 'ab', mismatch],
        [ws.id, 'abb', mismatch],
        [ws.id, 'abx', mismatch],
        [ws.id, 'aBc', { said: `Invalid entryId: ${badId}`, refusal: invalid }],
      ];
      for (const [id, order, { said, refusal }] of refusals) {
        expect(await rejection(reorder(id, [...order]))).toBe(said);
        expect(await typed(dispatch(id, order))).toMatchObject(refusal);
      }
      expect(await raw(ws)).toBe(untouched);
      await seed(ws, later);
      const key = randomUUID();
      const stale = (): Promise<unknown> => dispatch(ws.id, 'cba', {}, { key });
      expect(await typed(stale())).toEqual(mismatch.refusal);
      expect(await raw(ws)).toBe(later);
      await seed(ws, bytes(rows));
      expect(await stale()).toEqual({
        written: true,
        revision: revisionOf('cba'),
      });
    });

    test('of two changes to the same order, only the first is saved', async () => {
      const ws = await seeded();
      const expectedRevision = revisionOf('abc');
      const [first, second] = await Promise.all([
        dispatch(ws.id, 'bac', { expectedRevision }),
        payload(dispatch(ws.id, 'cba', { expectedRevision })),
      ]);
      expect(first).toEqual({ written: true, revision: revisionOf('bac') });
      expect(second).toMatchObject({
        kind: 'conflict',
        code: 'core.workEntry.revisionConflict',
        retry: { kind: 'after_refresh', resource: 'core.workEntry' },
        details: { currentRevision: revisionOf('bac') },
      });
      listChanged.length = 0;
      const run = jest.fn(() => Promise.resolve());
      const stale = workEntryRepository.transact(ws.id, run, {
        expectedRevision,
      });
      await expect(stale).rejects.toBeInstanceOf(
        WorkEntryRegistryRevisionConflictError,
      );
      await expect(stale).rejects.toMatchObject({
        expected: expectedRevision,
        current: revisionOf('bac'),
      });
      expect(run).not.toHaveBeenCalled();
      expect(listChanged).toEqual([]);
      expect(await raw(ws)).toBe(inOrder('bac'));
      await updateWorkEntry(ws.id, 'a', { pinned: true });
      expect(
        await dispatch(ws.id, 'abc', { expectedRevision: revisionOf('bac') }),
      ).toEqual({ written: true, revision: expectedRevision });
      expect(expectedRevision).toMatch(/^wer1-[0-9a-f]{32}$/);
      expect(
        workEntryRegistryRevision([
          { id: 'a', createdAt: T1 },
          ...rows.slice(1),
        ]),
      ).not.toBe(expectedRevision);
      await seed(ws, bytes(rows.slice(1)));
      expect(
        await typed(dispatch(ws.id, 'cb', { expectedRevision })),
      ).toMatchObject({ code: 'core.workEntry.revisionConflict' });
      await clearWorkEntrySummariesForWorkspace(ws.id);
      expect(
        await typed(dispatch(ws.id, 'cb', { expectedRevision })),
      ).toMatchObject({
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
      });
    });

    test('a repeated request answers as it did, even when a later step failed', async () => {
      const ws = await seeded();
      const key = randomUUID();
      const first = await dispatch(ws.id, 'cab', {}, { key });
      await seed(ws, bytes(rows));
      expect(await dispatch(ws.id, 'cab', {}, { key })).toEqual(first);
      expect(await raw(ws)).toBe(bytes(rows));

      const failed = randomUUID();
      const failing = (): Promise<unknown> =>
        typed(dispatch(ws.id, 'cab', {}, { key: failed }));
      reconciler.plan = {
        afterWrite: (): Promise<void> =>
          Promise.reject(new Error('later step')),
      };
      const refusal = await failing();
      expect(await raw(ws)).toBe(inOrder('cab'));
      reconciler.plan = undefined;
      await seed(ws, bytes(rows));
      expect(await failing()).toEqual(refusal);
      expect(await raw(ws)).toBe(bytes(rows));
    });
  });

  describe('from this computer, saved by the background service', () => {
    const { ms } = WORK_ENTRY_REORDER_SETTLE;
    const wrote =
      (written = true) =>
      (): Promise<unknown> =>
        Promise.resolve({ written, revision: written ? 'r1' : null });
    const lost = (): Promise<unknown> =>
      Promise.reject(new Error('connection closed'));
    const refuse =
      (kind: 'conflict' | 'unavailable', code: string) =>
      (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind,
            code: `core.workEntry.${code}`,
            message: code,
            retry:
              kind === 'conflict'
                ? { kind: 'after_refresh', resource: 'core.workEntry' }
                : { kind: 'same_idempotency_key' },
          }),
        );
    beforeEach(() => {
      WORK_ENTRY_REORDER_SETTLE.ms = 1;
    });
    afterEach(() => {
      WORK_ENTRY_REORDER_SETTLE.ms = ms;
    });

    test('sends the order it was shown once, and saves nothing here', async () => {
      const ws = await seeded();
      service.answers.push(wrote());
      expect(await reorder(ws.id, ['c', 'a', 'b'])).toBeUndefined();
      expect(service.sent).toMatchObject([
        {
          name: 'core.workEntry.reorder',
          params: {
            workspaceId: ws.id,
            entryIds: ['c', 'a', 'b'],
            expectedRevision: revisionOf('abc'),
          },
        },
      ]);
      expect(listChanged).toEqual([ws.id]);
      service.answers.push(wrote(false));
      await reorder(workspace('bot').id, []);
      service.answers.push(refuse('unavailable', 'workspaceUnavailable'));
      expect(await typed(reorder(ws.id, ['c', 'a', 'b']))).toEqual({
        kind: 'unavailable',
        code: 'core.workEntry.workspaceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(service.sent).toHaveLength(3);
      service.down = true;
      expect(await payload(reorder(ws.id, ['c', 'a', 'b']))).toEqual(
        DAEMON_OUTAGE,
      );
      expect(listChanged).toEqual([ws.id]);
      expect(await raw(ws)).toBe(untouched);
    });

    test.each([
      ['it was saved', wrote()],
      ['it was refused', refuse('conflict', 'revisionConflict')],
      [
        'the service gave up',
        (): Promise<unknown> =>
          Promise.reject(
            markCanopyAnswer(
              new CanopyClientError({
                kind: 'internal',
                message: 'The registry lock timed out.',
                retry: { kind: 'never' },
              }),
            ),
          ),
      ],
    ])(
      'after a lost answer, asks again until it knows %s, and the next change waits',
      async (_outcome, outcome) => {
        const ws = await seeded();
        let settle = (): void => undefined;
        const settled = new Promise<void>((resolve) => {
          settle = resolve;
        });
        service.answers.push(
          lost,
          refuse('unavailable', 'requestInProgress'),
          () => settled.then(outcome),
          wrote(),
        );
        expect(await payload(reorder(ws.id, ['c', 'a', 'b']))).toMatchObject({
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
        const next = reorder(ws.id, ['b', 'a', 'c']);
        await until(() => service.sent.length >= 3);
        expect(service.sent).toHaveLength(3);
        expect(listChanged).toEqual([]);
        settle();
        await next;
        expect(listChanged).toEqual([ws.id, ws.id]);
        const [first, again, third, last] = service.sent;
        expect(service.sent).toHaveLength(4);
        expect([again, third]).toMatchObject([
          { key: first.key, params: first.params },
          { key: first.key, params: first.params },
        ]);
        expect(last.key).not.toBe(first.key);
        expect(last.params).toMatchObject({ entryIds: ['b', 'a', 'c'] });
        expect(await raw(ws)).toBe(untouched);
      },
    );
  });
});

describe('listing entries', () => {
  const shown = (id: string): object => ({
    id,
    createdAt: T0,
    title: `Entry ${id}`,
    summary: MISSING_SUMMARY,
  });
  const ids = async (ws: Workspace): Promise<string[]> =>
    z
      .object({ entries: z.array(z.object({ id: z.string() })) })
      .parse(await send(IPC_CHANNELS.workEntriesList, { projectId: ws.id }))
      .entries.map(({ id }) => id);
  const { ms } = WORK_ENTRY_LIST_DEADLINE;
  let paired: jest.SpyInstance<boolean, [{ id: number }]>;
  const answer = (
    query: (
      name: string,
      params: unknown,
      call: { signal: AbortSignal; metadata: { deadlineAt: string } },
    ) => Promise<unknown>,
  ): jest.SpyInstance =>
    jest
      .spyOn(WorktreeAccess, 'onDaemonShared')
      .mockImplementation((_operation, read) =>
        Promise.resolve<unknown>(Reflect.apply(read, undefined, [{ query }])),
      );
  const rowsOf =
    (...entries: object[]): (() => Promise<unknown>) =>
    () =>
      Promise.resolve({ entries, revision: 'r1' });

  beforeEach(() => {
    registerWorkEntryHandlers();
    paired = jest
      .spyOn(BridgeWindow, 'isRemoteBridgeSender')
      .mockReturnValue(false);
  });
  afterEach(() => {
    WORK_ENTRY_LIST_DEADLINE.ms = ms;
  });

  test("shows the background service's entries in its order", async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([shown('a'), shown('b')]));
    answer((name, params, { signal, metadata }) => {
      expect([name, params]).toEqual([
        'core.workEntry.list',
        { workspaceId: ws.id },
      ]);
      expect(signal.aborted).toBe(false);
      expect(Date.parse(metadata.deadlineAt)).toBeGreaterThan(Date.now());
      return rowsOf(shown('b'), shown('a'))();
    });
    expect(await ids(ws)).toEqual(['b', 'a']);
    const plain = { id: 'a', title: 'Kept', createdAt: T0 };
    await seed(ws, bytes([plain]));
    answer(rowsOf(plain, { id: 'ghost', createdAt: T0 }));
    expect(await ids(ws)).toEqual(['a']);
    expect(await raw(ws)).toBe(bytes([{ ...plain, summary: MISSING_SUMMARY }]));
  });

  test('shows the saved entries when the background service cannot answer', async () => {
    const ws = workspace('cowork');
    const saved = bytes([shown('a'), shown('b')]);
    await seed(ws, saved);
    for (const [name, query] of Object.entries({
      silent: () => Promise.resolve(null),
      refused: () => Promise.reject(new Error('permission_denied')),
      unreadable: rowsOf(shown('b'), { id: 'c', createdAt: T0, title: 42 }),
    })) {
      answer(query);
      expect({ name, ids: await ids(ws) }).toEqual({ name, ids: ['a', 'b'] });
    }
    WORK_ENTRY_LIST_DEADLINE.ms = 5;
    let stalled: AbortSignal | undefined;
    answer((_name, _params, { signal }) => {
      stalled = signal;
      return new Promise(() => undefined);
    });
    expect(await ids(ws)).toEqual(['a', 'b']);
    expect(stalled?.aborted).toBe(true);
    paired.mockReturnValue(true);
    const asked = answer(rowsOf(shown('b')));
    asked.mockClear();
    expect(await ids(ws)).toEqual(['a', 'b']);
    expect(asked).not.toHaveBeenCalled();
    expect(await raw(ws)).toBe(saved);
  });
});

describe('one registry, several writers', () => {
  const a = { id: 'a', createdAt: T0 };
  const LOCK = '.work-entries.json.lock';
  const RETIRED = '.work-entries.retired';
  const files = async (ws: Workspace): Promise<string[]> =>
    (await readdir(ws.root)).sort();
  const retire = async (ws: Workspace): Promise<void> => {
    await retireWorkEntryWorkspaceDurably(ws.id);
    await clearWorkEntrySummariesForWorkspace(ws.id);
  };
  async function seeded(kind: Kind = 'cowork'): Promise<Workspace> {
    const ws = workspace(kind);
    await seed(ws, bytes([a]));
    return ws;
  }
  beforeAll(recordReconciliations);

  test('refuses an entry id too long to name a folder', async () => {
    const ws = workspace('cowork');
    const long = 'w'.repeat(129);
    const refused = await rejection(createWorkEntry(ws.id, { id: long }));
    expect(refused).toMatch(/work entry id/);
    expect(refused).not.toContain(long);
    expect(await exists(registryPath(ws))).toBe(false);
    const id = long.slice(1);
    expect((await createWorkEntry(ws.id, { id })).entry.id).toBe(id);
  });

  test("a Bot's limit applies to new entries, not to ones it already made", async () => {
    mockBotAdmission.refuse = false;
    const ws = workspace('cowork');
    const createdBy = {
      kind: 'bot',
      botId: 'bot_01jabcdefghjkmnpqrstvwxyc3',
    } as const;
    const create = (): ReturnType<typeof createWorkEntry> =>
      createWorkEntry(ws.id, { id: 'planned', createdBy });
    await create();
    mockBotAdmission.refuse = true;
    expect((await create()).entry.id).toBe('planned');

    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removal = updateWorkEntryRegistry(ws.id, async () => {
      await gate;
      return [];
    });
    const racing = rejection(create());
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await removal;
    expect(await racing).toBe('This Bot is at its limit.');
    expect(await listWorkEntryIds(ws.id)).toEqual([]);
    mockBotAdmission.refuse = false;
  });

  test('waits for another process to finish saving', async () => {
    const ws = workspace('cowork');
    const b = { id: 'b', createdAt: T0 };
    await seed(ws, bytes([a, b]));
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reorder: Promise<void> | undefined;
    const other = withWorkEntryRegistryLock(registryPath(ws), async (held) => {
      expect(held).toBe(true);
      reorder = reorderWorkEntries(ws.id, ['b', 'a']);
      await gate;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reorder).toBeDefined();
    expect(await raw(ws)).toBe(bytes([a, b]));
    release();
    await other;
    await reorder;
    expect(await raw(ws)).toBe(bytes([b, a]));
    expect(await files(ws)).toEqual(['work-entries.json']);
  });

  test("a Bot's storage that may not be written still answers a change that changes nothing", async () => {
    const ws = await seeded();
    jest
      .spyOn(BotEntryGuard, 'guardBotStorageFile')
      .mockRejectedValue(new Error('Bot storage refused'));
    await appendWorkEntryRows(ws.id, [a]);
    expect(
      await rejection(appendWorkEntryRows(ws.id, [{ id: 'b', createdAt: T1 }])),
    ).toBe('Bot storage refused');
    expect(await raw(ws)).toBe(bytes([a]));
    expect(await files(ws)).toEqual(['work-entries.json']);
  });

  test('deleting a project keeps other processes out until its record is gone, then removes it all', async () => {
    const deadOwner = JSON.stringify({
      pid: 2 ** 22 + 7,
      token: 'x',
      createdAt: 0,
    });
    const locked = await seeded();
    await writeFiles(locked.root, { [LOCK]: deadOwner, 'notes.txt': 'x' });
    const retired = await seeded();
    await retire(retired);
    for (const [ws, kept] of [
      [locked, LOCK],
      [retired, RETIRED],
    ] as const) {
      await removeWorkspaceNonW5Children(ws.id);
      expect(await files(ws)).toEqual([kept]);
      await removeWorkspaceDirectoryAfterRecordRemoval(ws.id);
      expect(await exists(ws.root)).toBe(false);
    }
    await activateWorkEntryWorkspace(retired.id);
  });

  test('an undone deletion lets others write again, and stops only the project named', async () => {
    const ws = await seeded();
    const other = await seeded();
    await writeCoworkMigrationMap({ [ws.id]: other.id });
    try {
      await retire(ws);
      expect(await files(ws)).toEqual([RETIRED, 'work-entries.json']);
      expect(await files(other)).toEqual(['work-entries.json']);
      await activateWorkEntryWorkspace(ws.id);
      expect(await files(ws)).toEqual(['work-entries.json']);
      await retire(ws);
      const undo = activateWorkEntryWorkspace(ws.id);
      await retire(ws);
      await undo;
      expect(await files(ws)).toContain(RETIRED);
    } finally {
      coworkMigrationMapTestExports.resetCache();
    }
  });

  test('the background service marks entries as used just as this app does', async () => {
    const service = (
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
    const rows = [
      { ...a, lastTouchedAt: T0, pinned: true },
      { id: 'two', createdAt: T1, extra: { kept: 1 } },
    ];
    const here = workspace('cowork');
    const there = workspace('cowork');
    await seed(here, bytes(rows));
    await seed(there, bytes(rows));
    await touchAllWorkEntries(here.id, '2026-11-21T00:00:00Z');
    await service(true).touchAll(there.id, '2026-11-21T00:00:00Z');
    const saved = await raw(here);
    expect(saved).toContain('2026-11-21T00:00:00.000Z');
    expect(await raw(there)).toBe(saved);
    expect(await strays(there)).toEqual([]);

    expect(
      await rejection(service(true).touchAll(there.id, 'not-a-date')),
    ).toBe('Invalid work entry lastTouchedAt');
    for (const indexed of [false, null])
      await expect(service(indexed).touchAll(there.id, T2)).rejects.toThrow();
    expect(await raw(there)).toBe(saved);
    const gone = workspace('cowork');
    await expect(service(true).touchAll(gone.id, T2)).rejects.toThrow();
    expect(await exists(gone.root)).toBe(false);
  });
});

registerDaemonSidebarGroupListRouteSuite();

describe('opening and resuming chats through the background service', () => {
  const service = chatService();
  const ask = jest.fn<
    Promise<unknown>,
    [string, unknown, { metadata: { idempotencyKey: string } }?]
  >();
  let importMemory: jest.SpyInstance;
  const open = (id: string): Promise<unknown> =>
    send(IPC_CHANNELS.standaloneChatInit, id);
  const resume = (projectId: string): Promise<unknown> =>
    send(IPC_CHANNELS.standaloneChatResumeArchive, {
      projectId,
      chatId: 'archived-chat',
      mode: 'resume',
      destinationEntryId: 'entry',
    });
  const settled = (): Promise<unknown> =>
    new Promise((resolve) => setImmediate(resolve));
  const unavailable = {
    kind: 'unavailable',
    message: 'Daemon unavailable',
    retry: { kind: 'same_request' },
  } as const;
  const installed = {
    id: 'resumed',
    title: 'Resumed archive',
    createdAt: T1,
    messages: [
      {
        id: 'image',
        role: 'user',
        timestamp: Date.parse(T1),
        blocks: [{ type: 'image', mediaType: 'image/png' }],
      },
    ],
  };

  beforeEach(() => {
    jest
      .spyOn(AgentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('daemon');
    jest
      .spyOn(DaemonHealth.getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
    jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('Chats belong to the background service.');
    });
    importMemory = jest
      .spyOn(MemoryImportJob, 'enqueueWorkspaceLocalMemoryImportBatch')
      .mockResolvedValue(partial({}));
    ask.mockReset();
    registerStandaloneChatHandlers();
  });
  const answering = (): void =>
    serviceIs({
      instruction: ask,
      query: () => Promise.resolve({ records: [] }),
    });

  test('opens an archived chat with its summary, leaving its files to the service', async () => {
    const ws = workspace('cowork');
    const chatId = 'archived';
    const folder = join(ws.root, 'chat-history', chatId);
    const conversation = {
      version: 1,
      projectId: ws.id,
      chatId,
      archivedAt: T1,
      tab: chatTab(chatId),
    };
    await writeFiles(folder, {
      'summary.md': 'Our summary',
      'conversation.json': JSON.stringify(conversation),
    });
    const files = async (): Promise<Record<string, string>> => {
      const found: Record<string, string> = {};
      for (const name of await readdir(folder, { recursive: true }))
        if ((await stat(join(folder, name))).isFile())
          found[name] = (await readFile(join(folder, name))).toString('base64');
      return found;
    };
    const before = await files();
    const seen: [string, object, object][] = [];
    serviceIs({
      ...service,
      query: async (operation, params) => {
        const start = await files();
        const answer = await service.query(operation, params);
        seen.push([operation, start, await files()]);
        return answer;
      },
    });
    expect(
      await send(IPC_CHANNELS.standaloneChatReadArchive, {
        projectId: ws.id,
        chatId,
      }),
    ).toMatchObject({
      snapshot: { ...conversation, tab: { id: chatId } },
      transcriptScope: {
        projectId: ws.id,
        worktreeId: COWORK_HOME_WORKTREE_ID,
        chatId,
        standaloneHistory: true,
      },
      summary: 'Our summary',
      legacySummaryOnly: false,
    });
    expect(seen.map(([operation]) => operation)).toEqual([
      'core.chat.history.archive.get',
      'core.chat.storedAttachments.get',
    ]);
    expect(seen[0]?.[1]).toEqual(before);
    expect(await files()).toEqual(seen[1]?.[2]);
    expect(seen[1]?.[1]).toEqual(seen[0]?.[2]);
  });

  test('opening a project makes its home once the service takes it, and imports memory only for one it knows', async () => {
    const known = workspace('cowork');
    const stranger = workspace('unregistered');
    await mkdir(stranger.root, { recursive: true });
    ask.mockImplementation((operation, params) =>
      Promise.resolve(
        operation === 'core.chat.history.scaffold'
          ? { ready: true }
          : {
              workspaceId: z.object({ projectId: z.string() }).parse(params)
                .projectId,
              workspaceType: 'cowork',
              prunedLegacyCount: 0,
              prunedUnifiedCount: 0,
            },
      ),
    );
    answering();
    await open(known.id);
    expect(ask).toHaveBeenCalledWith('core.chat.standalone.init', {
      projectId: known.id,
    });
    expect(await exists(join(known.root, 'home', 'CLAUDE.md'))).toBe(true);
    expect(await exists(join(known.root, 'home', '.canopy', 'notes'))).toBe(
      true,
    );
    await open(stranger.id);
    await settled();
    expect(importMemory).not.toHaveBeenCalledWith(stranger.id);
  });

  test('when the service cannot take a project, opening or resuming it changes nothing here', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry', createdAt: T0 }]));
    const rebuild = jest.spyOn(HistoryIndex, 'rebuildHistoryIndex');
    answering();
    jest
      .mocked(DaemonAccess.getElectronDaemonFilesContext)
      .mockRejectedValue(new CanopyOperationError(unavailable));
    await expect(open(ws.id)).rejects.toThrow();
    await expect(resume(ws.id)).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();

    rebuild.mockClear();
    const code = 'core.chat.standalone.invalidState';
    serviceRefuses({
      kind: 'failed_precondition',
      code,
      message: 'The workspace configuration must be a regular file.',
      retry: { kind: 'never' },
    });
    await expect(open(ws.id)).rejects.toMatchObject({ payload: { code } });
    expect(rebuild).toHaveBeenCalledWith(ws.id);
    expect(await exists(join(ws.root, 'home'))).toBe(false);

    const idle = workspace('cowork');
    await mkdir(idle.root, { recursive: true });
    await settled();
    rebuild.mockClear();
    importMemory.mockClear();
    jest.mocked(DaemonAccess.getElectronDaemonConnections).mockClear();
    jest
      .spyOn(DaemonHealth.getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(true);
    expect(await open(idle.id)).toBeUndefined();
    await settled();
    expect(DaemonAccess.getElectronDaemonConnections).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
    expect(importMemory).not.toHaveBeenCalled();
    expect(await readdir(idle.root)).toEqual([]);
  });

  test('a chat resumed is shown as the service saved it, asked for once however often it is sent', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([{ id: 'entry', createdAt: T0 }]));
    const saved = {
      ...installed,
      messages: [],
      transcriptLoaded: false,
      model: 'claude-opus',
      modelConfig: { speed: 'fast' },
      approvalMode: 'auto',
    };
    const getState = jest.fn().mockResolvedValue({
      tabsFile: { version: 1, activeTabId: saved.id, tabs: [saved] },
    });
    jest
      .spyOn(ChatStateIpc, 'getChatStateCommandPort')
      .mockReturnValue(partial({ getState }));
    ask
      .mockRejectedValueOnce(new CanopyOutcomeUnknownError())
      .mockResolvedValue({ tab: installed, installed: true });
    answering();
    expect(await resume(ws.id)).toEqual({ tab: saved });
    expect(getState).toHaveBeenCalledWith({
      projectId: ws.id,
      worktreeId: 'entry',
    });
    const [first, second] = ask.mock.calls;
    expect(ask).toHaveBeenCalledTimes(2);
    expect(first?.slice(0, 2)).toMatchObject([
      'core.chat.history.archive.resume',
      {
        projectId: ws.id,
        chatId: 'archived-chat',
        mode: 'resume',
        destinationEntryId: 'entry',
      },
    ]);
    const key = first?.[2]?.metadata.idempotencyKey;
    expect(key).toMatch(/./);
    expect(second?.[2]?.metadata.idempotencyKey).toBe(key);

    getState.mockRejectedValue(new Error('read failed'));
    ask.mockClear();
    ask.mockResolvedValue({
      tab: { ...installed, messages: 'not-rows' },
      installed: true,
    });
    expect(await resume(ws.id)).toEqual({
      tab: { ...installed, messages: [] },
    });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

test('finds the entry a chat is in, live before archived, and never calls a chat deleted when an entry cannot be read', async () => {
  const chats = createChatStateServiceFixture({
    canonicalPaths: true,
    daemonStorage: true,
    stubDaemonScope: true,
  });
  jest
    .spyOn(DaemonChatPorts, 'resolveDaemonChatTabsFilePath')
    .mockImplementation(getWorkspaceChatTabsFilePath);
  const reads = createCanopyDispatcher({
    profile: 'core',
    ...createDaemonChatReadsModule({
      getRepository: () => chats.repository,
      dataRoot,
    }),
  });
  jest
    .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
    .mockReturnValue(
      partial({ daemonChatStatePort: {}, query: reads.query.bind(reads) }),
    );
  const ws = workspace('cowork');
  await seed(
    ws,
    bytes(['unused', 'first', 'second'].map((id) => ({ id, createdAt: T0 }))),
  );
  const add = (
    worktreeId: string,
    id: string,
    live = true,
  ): Promise<unknown> => {
    const tab: PersistedChatTab = {
      id,
      title: id,
      createdAt: T0,
      messages: [],
    };
    return chats.repository.transact(
      { projectId: ws.id, worktreeId },
      [
        live
          ? { type: 'tab.created', tab }
          : {
              type: 'archive.upserted',
              entry: {
                tab: { ...tab, providerType: 'claude' },
                archivedAt: T1,
                turnCount: 1,
                unread: false,
              },
            },
      ],
      { source: 'renderer-command', mutationId: randomUUID() },
    );
  };
  const found = (chatId: string): Promise<unknown> =>
    resolveWorkEntryForChat(ws.id, chatId);
  const live = (entryId: string | null): object => ({
    entryId,
    archivedInEntryId: null,
  });
  try {
    expect(await found('deleted')).toEqual(live(null));
    await add('first', 'live');
    await listWorkEntries(ws.id);
    expect(await raw(ws)).toContain('"id": "live"');
    await add('first', 'later');
    expect(await found('live')).toEqual(live('first'));
    await add('first', 'both', false);
    await add('second', 'both');
    expect(await found('both')).toEqual(live('second'));
    expect(await found('deleted')).toEqual(live(null));
    await writeFiles(ws.root, {
      'chat-storage-manifests/unused.json': '{"version":2}',
    });
    await expect(found('deleted')).rejects.toThrow('Chat state read failed.');
  } finally {
    await chats.dispose();
  }
});

test.each<[string, answered: { source?: object | null }]>([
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
  ['that it could not be checked', { source: null }],
  ['no source, from an older service', {}],
])('a ledger entry is shown with %s', async (_what, answered) => {
  const entryId = '00000000-0000-4000-8000-00000000e001';
  const entry = {
    entry: { entryId, origin: { kind: 'chat', chatId: 'chat-1' } },
    sourceAvailability: 'archived',
    history: null,
  };
  const ws = workspace('cowork');
  await seed(ws, bytes([{ id: 'first', createdAt: T0 }]));
  jest.spyOn(LedgerLifecycle, 'ledgerDatabaseMayExist').mockResolvedValue(true);
  jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
  const query = jest.fn().mockResolvedValue({ ...entry, ...answered });
  expect(
    await getLedgerEntryForView(
      { query },
      { ...desktop, grants: [] },
      { scope: { projectId: ws.id, worktreeId: 'first' }, entryId },
    ),
  ).toEqual({
    status: 'ok',
    value: { entry, source: answered.source ?? null },
  });
  expect(query.mock.calls).toMatchObject([
    [
      'core.ledger.entry.get',
      { entryId, revision: 2, includeHistory: true },
      { caller: { grants: ['core.ledger.read'] } },
    ],
  ]);
});

describe('chats archived by the background service', () => {
  const entry = {
    id: 'a',
    title: 'a',
    createdAt: T0,
    summary: MISSING_SUMMARY,
  };
  const chatsOf = async (ws: Workspace): Promise<string[]> =>
    (await readArchivedContainerChats(ws.id, 'a')).tabs.map(({ id }) => id);

  test.each([
    ['archiving', archiveWorkEntry],
    ['deleting', deleteWorkEntry],
  ])(
    '%s an entry never removes chats it has not archived, and a retry finishes the job',
    async (_what, removeEntry) => {
      const ws = workspace('cowork');
      await seed(ws, bytes([entry]));
      const recorder = await traceWorkEntryRemoval({
        route: 'daemon',
        workspace: ws,
        entryId: 'a',
        faults: { daemonCapture: 'refused', daemonWipe: 'fails' },
      });
      jest
        .spyOn(BrowserLifecycle, 'prepareTaskBrowserRetirement')
        .mockResolvedValue('retirement-a');
      jest
        .spyOn(BrowserLifecycle, 'commitTaskBrowserRetirement')
        .mockResolvedValue(false);
      jest
        .spyOn(BrowserLifecycle, 'abortTaskBrowserRetirement')
        .mockResolvedValue(undefined);
      const run = async (): Promise<string | undefined> =>
        (
          await recorder.outcome(() =>
            removeEntry({ workspaceId: ws.id, entryId: 'a' }),
          )
        ).error?.message;
      const kept = { rows: ['a'], entryData: true, liveChats: true };
      try {
        const { panelLayoutModePersistenceStore: modes } =
          await import('../../panels/layout-mode-persistence');
        const suspend = jest.spyOn(modes, 'suspendForCleanup');
        const acquire = suspend.getMockImplementation();
        if (!acquire) throw new Error('The recorder no longer holds the mode');
        const release = jest.fn();
        suspend.mockImplementation(async (projectId, worktreeId) => {
          const hold = await acquire(projectId, worktreeId);
          return {
            ...hold,
            release: (): void => {
              release();
              hold.release();
            },
          };
        });
        jest
          .spyOn(
            TelemetrySync.getTelemetrySyncService(),
            'drainWorktreeForDeletion',
          )
          .mockImplementation((): Promise<void> => {
            recorder.effects.push('telemetry.drain');
            return Promise.resolve();
          });
        const cleanupEffects = (): string[] =>
          recorder.effects.filter((effect) =>
            [
              'daemon.complete(wipe=true)',
              'mode.discard',
              'telemetry.drain',
              'data.hold',
            ].includes(effect),
          );
        expect(await run()).toBe('The capture was refused');
        expect(cleanupEffects()).toEqual([]);
        expect(release).toHaveBeenCalledTimes(1);
        expect(await recorder.disk()).toEqual({ ...kept, archive: 'none' });
        recorder.faults.daemonCapture = undefined;
        recorder.effects.length = 0;
        release.mockClear();
        expect(await run()).toBe('The wipe failed after the capture');
        expect(cleanupEffects()).toEqual(['daemon.complete(wipe=true)']);
        expect(release).toHaveBeenCalledTimes(1);
        const archive = { locked: false, chatCount: 1, archivedChatCount: 0 };
        expect(await recorder.disk()).toEqual({ ...kept, archive });
        recorder.effects.length = 0;
        recorder.faults.daemonWipe = undefined;
        jest
          .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
          .mockRejectedValueOnce(new Error('Row write failed'));
        expect(await run()).toBe('Row write failed');
        expect(cleanupEffects()).toEqual([
          'daemon.complete(wipe=true)',
          'mode.discard',
          'telemetry.drain',
          'data.hold',
        ]);
        expect(await recorder.disk()).toMatchObject({
          rows: ['a'],
          archive,
          liveChats: false,
        });
        recorder.effects.length = 0;
        expect(await run()).toBeUndefined();
        expect(cleanupEffects()).toEqual([
          'daemon.complete(wipe=true)',
          'mode.discard',
          'telemetry.drain',
          'data.hold',
        ]);
        expect(await recorder.disk()).toEqual({
          rows: [],
          archive,
          entryData: false,
          liveChats: false,
        });
        expect(await chatsOf(ws)).toEqual(['chat-1']);
      } finally {
        await recorder.dispose();
      }
    },
  );

  test('an archive whose entry is still here gains new chats, survives a crash and is never purged', async () => {
    const ws = workspace('cowork');
    await seed(ws, bytes([entry]));
    const recorder = await traceWorkEntryRemoval({
      route: 'daemon',
      workspace: ws,
      entryId: 'a',
      faults: { daemonWipe: 'fails' },
    });
    const { faults } = recorder;
    let servers = [{ serverId: 'srv-a', configId: 'cfg-a' }];
    jest
      .spyOn(McpDefaults, 'readMcpServersBefore')
      .mockImplementation(() => Promise.resolve(servers));
    const run = async (): Promise<string | undefined> =>
      (
        await recorder.outcome(() =>
          archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
        )
      ).error?.class;
    const root = join(ws.root, 'archived-containers', 'a');
    const intent = '.append-intent.json';
    const manifest = (): ReturnType<typeof readArchivedContainerManifest> =>
      readArchivedContainerManifest(ws.id, 'a');
    const storedManifest = async (): Promise<unknown> =>
      JSON.parse(await readFile(join(root, 'container.json'), 'utf8'));
    try {
      await run();
      const first = await manifest();
      expect(first).toMatchObject({ chatCount: 1, projectMcpServers: servers });

      await recorder.addChat('chat-2', 'Second');
      servers = [{ serverId: 'srv-b', configId: 'cfg-b' }];
      faults.daemonCapture = 'lost';
      expect(await run()).toBe('CanopyOutcomeUnknownError');
      expect(await raw(ws)).toBe(bytes([entry]));
      expect(await chatsOf(ws)).toEqual(['chat-1', 'chat-2']);
      expect(
        await archivedContainerHoldsChatReadOnly(ws.id, 'a', 'chat-2'),
      ).toBe(true);
      expect(
        await archivedContainerHoldsChatReadOnly(ws.id, 'a', 'chat-3'),
      ).toBe(false);
      await expect(
        beginArchivedContainerCapture(ws.id, 'a', { expectedCreatedAt: T1 }),
      ).rejects.toThrow('Archive source generation changed during capture.');
      let written = false;
      let reading: Promise<boolean> | undefined;
      const key = randomUUID();
      await withArchiveCaptureReservation(root, key, () =>
        withArchiveCaptureWriter(root, key, async () => {
          reading = chatsOf(ws).then(() => written);
          await delay(300);
          written = true;
        }),
      );
      expect(await reading).toBe(true);
      const merged = { ...first, chatCount: 2 };
      Reflect.deleteProperty(merged, 'projectMcpServers');
      expect(await manifest()).toEqual(merged);

      const crash = (): Promise<void> =>
        writeFiles(root, {
          'container.json': JSON.stringify(first),
          [intent]: JSON.stringify({
            version: 1,
            createdAt: first.createdAt,
            projectMcpServers: servers,
          }),
        });
      await crash();
      expect(await manifest()).toEqual(merged);
      faults.daemonCapture = 'refused';
      await run();
      expect(await storedManifest()).toEqual(merged);
      expect(await exists(join(root, intent))).toBe(false);
      await crash();
      await commitArchivedContainer({ ...first, lockedAt: T1 });
      expect(await storedManifest()).toEqual({ ...merged, lockedAt: T1 });
      await commitArchivedContainer(merged);

      await recorder.addChat('chat-3', 'Half saved');
      faults.daemonCapture = 'interrupted';
      expect(await run()).toBeDefined();
      expect(await manifest()).toMatchObject({ chatCount: 3 });
      const { tabs } = await readArchivedContainerChats(ws.id, 'a', {
        chatIds: ['chat-3'],
        fullTranscript: true,
      });
      expect(tabs.find(({ id }) => id === 'chat-3')).toMatchObject({
        messages: [{ blocks: [{ type: 'text', text: 'Half saved' }] }],
      });

      const later = Date.parse(first.expiresAt) + 86_400_000;
      const purge = (): Promise<number> =>
        purgeExpiredArchivedContainersForWorkspace(ws.id, later);
      const known = jest
        .spyOn(WorkspaceRegistry, 'isWorkEntryWorkspace')
        .mockReturnValue(false);
      expect(await purge()).toBe(0);
      known.mockRestore();
      await CoworkWorkEntries.removeWorkEntryRow(ws.id, 'a');
      expect(await purge()).toBe(1);
      expect(await exists(join(root, 'container.json'))).toBe(false);
    } finally {
      await recorder.dispose();
    }
  });
});

registerChatHistoryLegacySuite();
registerFlatChatSplitSuite(dataRoot);
registerCoworkCreateFolderLimitSuite(dataRoot);
