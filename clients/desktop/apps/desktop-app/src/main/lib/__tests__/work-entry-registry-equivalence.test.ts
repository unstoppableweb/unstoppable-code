// Must load first: it installs this file's data root before any owner loads.
import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
/**
 * CAN-4476 equivalence golden: the Work Entry registry's bytes, order,
 * signals and refusals, captured on develop through the real owner under all
 * three roots (`workspaces/<cowork>`, `app-workspaces/app-advisor` and
 * `app-workspaces/bot--*`). Later CAN-4476 PRs add cases; they never edit
 * these assertions.
 */
import { randomUUID } from 'node:crypto';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  access,
  cp,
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
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ChatTabsFile,
  type CoworkWorkEntryReorderRequest,
  type PersistedChatTab,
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
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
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
  setWorkEntryRegistryReconciler,
  syncWorkEntrySummaryFromWrite,
  touchAllWorkEntries,
  touchWorkEntry,
  updateWorkEntry,
  updateWorkEntryRegistry,
  workEntryRegistryExists,
} from '../cowork-work-entries';
import { migrateAppManagedChatWorkspaces } from '../app-managed-workspaces';
import { getWorkspacesRootDir, getWorktreePanelLayoutFilePath } from '../paths';
import { registerIpcHandler } from '../../ipc/register';
import { ChatStateV2Backend } from '../../services/chat-state-v2-backend';
import { ChatStorageV2 } from '../chat-storage-v2';
import { readChatTranscript } from '../chat-tabs-reader';
import { readArchiveSnapshot } from '../standalone-history';
import {
  exportProject,
  importProject,
  registerStandaloneChatHandlers,
} from '../../ipc/standalone-chat';
import {
  coworkMigrationMapTestExports,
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
import * as WorkspaceRegistry from '../workspace-registry';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { archiveWorkEntry } from '../work-entry-archive';
import { deleteWorkEntry } from '../work-entry-delete';
import {
  electronRemovalEnvelopeHost,
  runWithWorktreeArchiveDeletionLifecycle,
} from '../worktree-service';
import { createChatScopeRoute } from '../../canopy-runtime/daemon-chat-scope-route';
import {
  keepPortableEvidence,
  portableChatMessage as coreRuntimePortableChatMessage,
  portableEvidenceFileHasHostData,
  projectPortableChatIndexes,
} from '@canopy/core-runtime/node/chat/storage/portable-chat-filter';
import { chatEvidenceFileHasVerification } from '../../feedback/feedback-chat-evidence';
import { portableChatMessage as developPortableChatMessage } from '../portable-chat-message';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import * as BrowserLifecycle from '../../browser/browser-profile-lifecycle';
import * as Watchers from '../../app-advisor/watchers';
import * as LedgerLifecycle from '../../ledger/lifecycle';
import * as StandaloneChatService from '../../services/standalone-chat-service';
import * as WorkspaceTargetExclusion from '../workspace-target-exclusion';
import * as CoworkWorkEntries from '../cowork-work-entries';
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

// Workspace creation for import only: W5 rows on the historical Electron writer.
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<typeof LegacyStorage>('./fixtures/w5-legacy-storage')
    .createLegacyW5StorageMock(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordAppDiagnostic: (): void => undefined,
    recordUsageMetricEvent: (): void => undefined,
  }),
}));
jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
// CAN-10110: a Bot's work limit at its one admission boundary. `refuse`
// models a Bot at its limit; `calls` counts admissions asked.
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
// Bot-project Work Entry writes are admission-gated (CAN-7722): each `bot`
// workspace below belongs to an active custom Bot with the Bots gate on.
const mockAdmittedBots: { botId: string; kind: 'custom'; deletedAt: null }[] =
  [];
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<typeof BotsGate>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => true,
}));
jest.mock('../../bots/store-runtime', () => ({
  ...jest.requireActual<typeof BotRegistryStore>('../../bots/store-runtime'),
  getBotRegistryStore: (): unknown => ({
    // The Bot storage guard (CAN-7448) loads the registry before it reads.
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly object[] => mockAdmittedBots,
  }),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: (): void => undefined,
}));
// CAN-4727: the daemon getters and the platform fall through to the real
// ones. Only the CAN-4727 channel blocks override them, per test
// (silenceDaemon and the reorder platform cases).
jest.mock('../../canopy-runtime/electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../../canopy-runtime/electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonConnections: jest.fn(actual.getElectronDaemonConnections),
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

// The retirement traces exercise the desktop hold and rollback order. Supply
// the commit port against the fixture registry, including injected I/O faults.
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
/**
 * CAN-4727 channel blocks: no daemon contact. Each test overrides the real
 * daemon services' connection and health surface and restores them after.
 */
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
// main's own pre-send refusal when the daemon session cannot open (CAN-9912).
const DAEMON_OUTAGE = {
  kind: 'unavailable',
  code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
  message: 'The background service is unavailable. Try again.',
  details: { reason: 'start_failed', effects: 'none' },
  retry: { kind: 'same_request' },
};

/**
 * `unregistered`: a workspace directory with no registry row, so no
 * workspace type and no registry or daemon scope serves it (CAN-9199
 * CQ-2c-0, Ruling 23:05 Q3).
 */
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
/** Temp files the owner left beside the registry. */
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
// Every installed registry write publishes once, so this also counts writes,
// including rewrites of unchanged bytes.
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
    // Named deviation (CAN-7722): a Bot root's create re-checks its Bot
    // admission before the install; other roots pass none.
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

    // An existing id answers the row without writing or signalling.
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
    // A default create persists the summaries its reuse scan hydrated.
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
    // The skipped candidate's in-place marker rides along in the reuse write.
    expect(await raw(ws)).toBe(
      bytes([
        { ...older, summary: MISSING_SUMMARY, lastTouchedAt: T2 },
        { ...newer, summary: MISSING_SUMMARY, hasUserChanges: true },
      ]),
    );
    expect(groupPublishes).toHaveLength(1);
  });

  test('reuse never takes an empty Task a Bot made (CAN-8689)', async () => {
    // New chat reaches this default create through
    // IPC_CHANNELS.workEntriesCreate, which forwards no id; New chat sends no
    // title.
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
    // New keys follow the row's existing keys.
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
    // An already customized row is not rewritten for the marker alone.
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

    // Touch keeps the later watermark; touch-all overwrites every row.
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
    // The earlier-watermark touch still rewrites the unchanged row.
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

    // A failed caller afterWrite still invalidates the committed change.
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

    // So does a failed reconciler afterWrite.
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
    // Only the caller afterWrite case reached the writer's publish.
    expect(groupPublishes).toEqual([ws.id, ws.id, ws.id, ws.id]);
  });

  test('removes rows, and unstarted rows only for their incarnation', async () => {
    const rows = ['a', 'b', 'c', 'd'].map((id) => ({ id, createdAt: T0 }));
    await seed(ws, bytes(rows));
    await removeWorkEntryRow(ws.id, 'a');
    await removeWorkEntryRow(ws.id, 'missing');
    expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    expect(listChanged).toEqual([ws.id, ws.id]);

    await removeUnstartedWorkEntry(ws.id, 'b', T1);
    await removeUnstartedWorkEntry(ws.id, 'missing', T0);
    expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    expect(listChanged).toEqual([ws.id, ws.id]);
    await mkdir(join(ws.root, 'chats'), { recursive: true });
    const tabs: ChatTabsFile = {
      version: 1,
      activeTabId: 'chat-c',
      tabs: [{ id: 'chat-c', title: 'Started', createdAt: T0, messages: [] }],
    };
    await writeFile(
      join(ws.root, 'chats', 'c.json'),
      JSON.stringify(tabs),
      'utf8',
    );
    await removeUnstartedWorkEntry(ws.id, 'c', T0);
    expect(await raw(ws)).toBe(bytes(rows.slice(1)));
    await removeUnstartedWorkEntry(ws.id, 'b', T0);
    expect(await raw(ws)).toBe(bytes(rows.slice(2)));
    expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
    // Removing an unknown row still rewrites; unstarted refusals do not.
    expect(groupPublishes).toHaveLength(3);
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
    // The installed write stays and its group is still rolled back.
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
    // Superseded at the install check: swallowed, nothing installed.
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
    // Normalizing parse: `pinned: false` and the trailing newline are dropped.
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
});

test('the home migration moves the advisor registry byte for byte', async () => {
  const legacy = join(dataRoot, 'workspaces', 'app-advisor');
  const registry = `${bytes([{ id: 'moved', createdAt: T0 }])}\n`;
  const stray = '.work-entries-00000000-0000-4000-8000-000000000000.tmp';
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'work-entries.json'), registry, 'utf8');
  await writeFile(join(legacy, stray), 'partial', 'utf8');
  await writeFile(join(legacy, 'notes.md'), 'user file', 'utf8');
  // A destination conflict keeps both registries where they are.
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
    // Check all files: inactive log segments and migration backups are
    // invisible to transcript reads, but still disclose an account link.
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

    async function transcripts(
      projectId: string,
    ): Promise<Array<PersistedChatTab['messages'] | undefined>> {
      return [
        await readChatTranscript(projectId, scope, chatId),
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

    // An older exporter copied both transcript stores without a projection.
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

  // CAN-6995 (ruling 2a-1): the daemon's portable filter strips the union of
  // develop's filter and #14172's (head bdf3bf8a462): every input either
  // strips, the core-runtime filter strips too.
  test('the core-runtime portable filter strips the union of both filters', async () => {
    const url = 'https://accounts.google.com/v3/signin/continue?plt=fixture';
    const root = await mkdtemp(join(dataRoot, '..', 'filter-parity-'));
    // `pr14172`: what #14172's chatEvidenceHasHostData returns for the input.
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
    // Messages: develop's projection, unchanged (#14172 does not change it).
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
    for (const message of [verify, plain])
      expect(coreRuntimePortableChatMessage(message)).toEqual(
        developPortableChatMessage(message),
      );
    expect(
      JSON.stringify(coreRuntimePortableChatMessage(verify)),
    ).not.toContain(url);
    // Indexes: #14172's omitBoundAgentInputs strips host-bound inputs.
    const tab = {
      id: 'chat',
      title: 'Chat',
      createdAt: T0,
      messages: [],
      agentContextWindowChatId: 'window-chat',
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
      expect(projected.inputDelivery.rows).toEqual([{ id: 'free' }]);
    }
    expect(indexes.live.runtimeByChatId.chat.queuedMessages).toEqual([
      { id: 'q-free', request: {} },
    ]);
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
  // Migration golden for the delete channel, captured on develop before the
  // channel moved onto the desktop dispatcher: its result and commit order,
  // every refusal the direct path gives, and what a failure before or after
  // the archive capture leaves behind.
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
      // CAN-6995: captured with main's own chat state and archive capture
      // (both stubbed below), so it keeps the rows that kept chats in main;
      // the file's afterEach restores the compiled rows.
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
      // The archive commit is the real one (the copies need the archive IO
      // utility process, which jest has no Electron for), so the count of
      // committed archives below is today's.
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
      // One archive, not two: the archive is keyed by the entry id, so the
      // second capture replaces the first one's manifest in place.
      const manifests = await listArchivedContainerManifests(ws.id);
      expect(manifests.map((manifest) => manifest.id)).toEqual(['a']);
    });

    // CAN-4727 PR B: the channel on core.workEntry.delete. These rows hold
    // only once the channel dispatches.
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
    /** Wraps the served host's hook so a row can see or break it. */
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
      // The row changes while the call waits for the archive lock: the
      // deletion's second read sees another incarnation.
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
      // Recovery is another delete under a new key.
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
        // As desktop-environment-port.ts agentActionCaller builds it.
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
      // CQ-1: once compiled rows hand chats to core-daemon, main builds no
      // queue and its getter refuses as it does in production.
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

      // Ruling 23:05 Q3: the refused scope is an unregistered workspace, one
      // no registry serves, so serving cowork, plan explore or code review
      // (CAN-9909 SC-2/SC-5) leaves these rows as they are. The channel's own
      // workspace gate refuses an unregistered id first, so the delete row
      // drives deleteWorkEntry, the entry the channel's host calls.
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
        // Refused first: the entry's browser views are never disposed.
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

      // CAN-9908 fix round 1 (I2): the removal envelope's queue member is
      // beginChatQueueScopeDeletion. Under the daemon route it never reaches
      // main's queue getter: a scope core-daemon serves gets the no-op
      // handle (the daemon's service fence freezes and settles its queue),
      // and any other scope is refused typed before the member's work.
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

      // Through the real entry: main builds no chat state service under the
      // daemon route (getAdmittedChatStateService is null), so a served scope
      // runs the removal inside core-daemon's service fence, whose complete
      // settles the daemon queue's half; an unserved scope is refused typed
      // by the queue member before any teardown.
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
            // The removal body runs while the daemon fence is held.
            expect(daemonCalls).toEqual(['core.chat.scope.deletion.begin']);
            return Promise.resolve('removed');
          });
          await expect(
            runWithWorktreeArchiveDeletionLifecycle('cq2c0-repo', 'wt-1', work),
          ).resolves.toBe('removed');
          expect(work).toHaveBeenCalledTimes(1);
          // The fence completes after the body: the daemon settles the
          // scope's queue half on that applied complete.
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
  // Pinned before `archiveWorkEntry`'s body moves into core-runtime, and left
  // unchanged by the move. Each row pins the chat scope route and records
  // the ordered effects, the result or error, and what stays on disk. The
  // persisted-data cleanup is the trace's stand-in, which records every
  // option the archive passes it.
  interface Row {
    readonly name: string;
    readonly route: RemovalRoute;
    readonly kind: Kind;
    readonly entryId?: string;
    readonly lastTouchedAt?: string;
    readonly faults?: RemovalFaults;
    readonly mainQueue?: boolean;
    readonly sessions?: readonly string[];
    /** False for a refusal before the teardown: no live chats to keep. */
    readonly chats?: false;
    readonly setup?: () => void;
    readonly run: (
      ws: Workspace,
      entryId: string,
      record: (effect: string) => void,
    ) => Promise<unknown>;
    /** One trace per attempt: a second one retries after the first. */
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
  // In process: the body's own lifecycle, then the scope deletion, which
  // holds the service's lifecycle once more inside it.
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
  // The daemon route: a service fence per lifecycle; the scope deletion
  // passes through and the storage fence opens at publication.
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
  // Refused before the teardown: the trace seeds no live chats.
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

  // The legacy migration's owner request, through main's real Bot owner
  // handler, captured as it registers.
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
  // Its Labs, health and owner-closed listeners must not reach later blocks.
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
  /** The Bot registry's factory mock, which its importers share. */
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
      // The cleanup's warnings reach the Auto Delete outcome.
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
      // Its entry was touched after the candidate was read: no watermark.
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
      // The second admission runs after the session teardown: only the
      // sessions have stopped.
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
      // The body's own Primary check is unreachable through archiveWorkEntry:
      // this outer one, which stays in Electron, refuses first.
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
      // A revalidator pins the watermark even with no expectedLastTouchedAt.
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
      // Cause bookkeeping is best effort, per session and as a whole.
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
      // Before any session is known destroyed: the queue rollback says so.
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
      // Capture releases its own watcher fence, then the archive releases it.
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
      // The manifest stays; the retry appends to it and removes the row.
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
      // Today's quirk: past row removal the error still propagates and the
      // queue deletion rolls back, with no emit and no broadcast.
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
      // The wipe is confirmed before the discard, the drain and the hold;
      // the cleanup's warnings reach the result.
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
      // The storage fence aborts and nothing is wiped or captured.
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
      // The quirk on the daemon route: both service fences abort.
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
      // A lost complete is retried once; past a committed wipe its failure
      // is only warned about.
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
      // Refused at the queue half, outside the teardown's try.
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
  // Migration golden for the four group-write channels, captured on develop
  // before they moved onto the desktop dispatcher: each answer, the group
  // file and registry bytes it leaves, and the refusals they give today.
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
    /** The group file with each generated group id replaced by its order. */
    async function groupFile(ws: Workspace): Promise<string> {
      const text = await readFile(groupsPath(ws), 'utf8');
      const ids = [...new Set(text.match(/grp-[0-9a-f-]{36}/g) ?? [])];
      return ids.reduce(
        (masked, id, index) => masked.split(id).join(`grp-${String(index)}`),
        text,
      );
    }
    /** A Cowork project the sidebar service can read, as the UI fixtures seed it. */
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
      // Back to the recording reconciler the blocks after this one expect.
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

    // Captured on develop before move-group joined the dispatcher (CAN-4727
    // slice G): the block and empty-slot moves and their refusals.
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
        // Neither anchor: nothing moves.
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
        // The empty group moves only its slot: past the last row, no anchor.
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

    // CAN-4727 slice C: the channels on core.sidebar.group. These rows hold
    // only once the channels dispatch.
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
      // The collapse toggle never reaches core.sidebar.group.update.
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
      // The bridge closes after the channel's entry check, before the lock.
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
      // Typed for a caller that reads codes.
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

    // CAN-4727 slice G: the move-group channel on core.sidebar.group.move.
    /** A project with `a` grouped and `b`, `c` loose, in manual order. */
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
      // The host is the only way in: the service gets the operation's
      // request and this computer's commit options.
      expect(moveGroup.mock.calls).toEqual([
        [{ scope: { workspaceLocalId: ws.id }, groupId, after: 'c' }, {}],
      ]);

      // With the host stubbed, the channel never reaches the service.
      moveGroup.mockClear();
      host.mockResolvedValueOnce(undefined);
      await send(IPC_CHANNELS.sidebarItemGroupsMoveGroup, {
        scope,
        groupId,
        before: 'b',
      });
      expect(host).toHaveBeenCalledTimes(2);
      expect(moveGroup).not.toHaveBeenCalled();

      // Both anchors match no branch of the operation schema.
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
      // The bridge closes after the channel's entry check, before the lock.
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
      // Typed for a caller that reads codes.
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
      // An empty group's own slot is its anchor (moveEmptyGroup).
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

      // A refusal frees its key; the same key then moves once and replays.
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
      // The generated set names them for main's daemon peer (CAN-9912 B-1);
      // no renderer relay surface may call them.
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
        // A desktop window through the renderer relay.
        {
          ...desktop(['core.workspace.read', 'core.worktree.read']),
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'electron-web-contents:1',
        },
        // A paired computer's session over Remote Control.
        createRemoteControlCaller({ sessionId: 'session-1' }, [
          'core.worktree.read',
        ]),
        // A remote device's core access.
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
      // The project is not readable yet, then becomes readable: the same key
      // runs again.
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

      // The registry order lands before the group file: a group file failure
      // is the key's outcome, and a new key recovers.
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
      // A Work Entry project's registry order is installed before the group
      // file, whose write re-reads the file first: a newer version installed
      // in between refuses after the registry write.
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

      // The same class from the worktree list commit, after the group file
      // landed, is the key's outcome.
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
      // No Electron golden drives a code project's group file and worktree
      // list writes; this pins only the layer above the unchanged service.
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

      // A code project's worktree list commit refusing after the group file
      // landed is the key's outcome.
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
      ): Promise<unknown> =>
        actions.run(
          {
            action: 'move-to-group',
            inputs: {
              task: { kind: 'project', projectId: ws.id, taskId: 'a' },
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
      // A typed refusal is still a successful step that did not group (D12).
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

        // G3: Cowork and the Default Bot stay in process, as before.
        instruction.mockClear();
        for (const kind of ['cowork', 'app-advisor'] as const) {
          const ws = await project(kind);
          await send(IPC_CHANNELS.sidebarItemGroupsCreate, {
            scope: scopeOf(ws),
            itemId: 'c',
          });
        }
        expect(host[0]).toHaveBeenCalledTimes(2);
        // A paired remote window's write keeps its pairing check in process
        // (CAN-8398), even for a code project.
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
  // Captured on the pre-move bodies. Delete and Archive from the app, Remote
  // Control and the Portal hooks all end in deleteWorkEntry. Each row records
  // the effects at the module exports work-entry-delete.ts and the archive
  // capture call, the result or error, and what is left, so moving the body
  // must leave every row as it is. Each row pins its chat route, so a new
  // default rewrites none.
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
    | 'browserCommit'
    | 'watcherCommit';
  interface Failure {
    class: string;
    message: string;
    /** WorkEntryRemovalRefusedError: the adapter's refusal and its cause. */
    refusal?: string;
    cause?: string;
    /** A typed core error. */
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
  /** Which `assertWorktreeCanBeRemoved` call finds active work; 0 is none. */
  let activeWorkAtCheck = 0;
  let browserCleanupPending = false;
  /** What the browser prepare answers: null when the entry has no browser. */
  let browserOperation: string | null = 'browser-op';
  let queueAdmitted = true;
  /** Runs inside the browser retirement's prepare, after the preflight. */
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
    // A typed error names its kind and code, so a trace tells them apart.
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

  /** The prototype every FileHandle shares, `sync` among its methods. */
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
    // Rows pin effects, not durability: skip the ~120 fsyncs a row makes
    // (~700 ms on a loaded host). The file's afterEach restores them.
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

    // The chat handle the body drives, as the deletion lifecycle hands it on.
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

    // The real capture, run as S27b runs it: archive IO in process, the cost
    // index stubbed. Its watcher cancel, and its own fence release when it
    // fails, are recorded; it fails at the provider-state copy.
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
    const io = await import('../../archive/archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/archive-io-engine');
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
    // This file mocks the module, so spy on the mock itself; an import()
    // hands back a copy the body never calls.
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

    // As the real prepare (browser-profile-lifecycle.ts): for an entry with a
    // browser task, the hook runs before the views close and again as the
    // browser service disposes them (no live views); a throw aborts this
    // retirement inside prepare, through a call the export spy can't see, so
    // it is recorded here. With no browser task it answers null, no hook.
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
        return Promise.resolve();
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
    // The host call, its keyed-replay mark (the onArchiveCommitted the body
    // runs) and how the adapter maps a failure, before core types it.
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
      // The scripted daemon's own wipe revokes too; only main's call counts.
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

  /**
   * A workspace with rows a and b, a with a chat, on a pinned chat route:
   * main's own chat state, or a scripted daemon over the same repository.
   */
  async function setup(
    kind: 'cowork' | 'bot' | 'unregistered',
    route: ChatRoute,
  ): Promise<Workspace> {
    const ws = workspace(kind);
    await seed(ws, `${bytes(rows)}\n`);
    const routes = await import('../../canopy-runtime/daemon-chat-scope-route');
    if (route === 'in_process') {
      const inProcess = routes.createChatScopeRoute({
        route: () => 'in_process',
      });
      jest.spyOn(routes, 'createChatScopeRoute').mockReturnValue(inProcess);
      // A Bot's chats must sit inside its folder.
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
    const chats = createChatStateServiceFixture();
    chatFixture = chats;
    await chats.createChat({ projectId: ws.id, worktreeId: 'a' });
    // The daemon's own answer to a complete or abort whose fence it no longer
    // holds (chat-host-scope.ts fenceNotFound). Parsed against both routes'
    // declared errors, so an undeclared payload fails setup, never a row.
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
    /** Thrown as the daemon client throws a declared error reply. */
    const noFence = (): CanopyClientError =>
      markCanopyAnswer(new CanopyClientError(fenceNotFound));
    /** Fences a failed complete ended; the daemon holds none of them. */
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

  /**
   * The registry rows, entry a's archive (its lock and captured chats) and,
   * on the daemon route, whether a's chat is still live. Cleanup is stubbed,
   * so main's own chat files are not a delete's effect here.
   */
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

  /** core.workEntry.delete on the desktop host, as Delete and Archive call it. */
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
  /** Delete or Archive through core.workEntry.delete on the desktop host. */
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

  /** The Portal's three hooks; `refuse` names the call that throws. */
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
  /** The browser prepare for an entry with a browser task. */
  const PREPARE = [`browser.prepare ${T0}`, 'browser.disposeViews'];
  /** At the archive lock, up to the session drain. */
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
  /** From the mode-hold discard to the row removal and both releases. */
  const REMOVAL = (archivedChatsWiped: boolean): string[] => [
    'modeHold.discard',
    'telemetry.drain',
    'dataHold.take',
    cleanup(archivedChatsWiped),
    'registry.removeRow a',
    'dataHold.release',
    'modeHold.release',
  ];
  /** The participants after the commit point, in delete's order. */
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
  /** The retirement's settlement when the row is still the captured one. */
  const ABORTED = [
    'registry.exists true',
    'registry.read strict',
    'browser.abort browser-op',
    'watchers.releaseFence',
  ];
  /** A delete that commits; `mark` is the caller's onArchiveCommitted. */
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
          // Inside publish, so before the daemon confirms the wipe.
          mark,
          'daemon.complete storage wipe=true',
          'secrets.revoke',
          'chats.publish.exit wiped=true',
          // The wipe lands before the discard, drain and hold.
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
  /** core.workEntry.delete's answer to a failure the adapter doesn't map. */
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
      // core.workEntry.delete passes false for a plain delete; the capture
      // gets no lock option at all then.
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
      // The dispose point's two checks, the lock's, then the capture's.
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
        // Never prepared: no registry read and no abort of delete's own.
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
    // Another incarnation or no row: the retirement commits, never aborts.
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
    // An unreadable registry proves nothing: no commit, abort or release.
    ['gone with its registry', 'missing', ['registry.exists false']],
  ])(
    'an entry %s between the preflight and the archive lock is refused',
    async (change, registry, settlement) => {
      const ws = await setup('cowork', 'in_process');
      // Replaced by rename, as the registry writer publishes: a journal
      // checkpoint's summary-stamp refresh can read it meanwhile.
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
    // No browser prepare, fence release or queue rollback.
    expect(trace).toEqual(PREFLIGHT);
    expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
  });

  test('a queue refusal at the archive lock rolls nothing back', async () => {
    const ws = await setup('unregistered', 'in_process');
    // Admitted at the retirement, then not when the deletion begins.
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
    // Another entry's call leaves the retirement unspent.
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

  test('a capture failure rolls back, keeps no archive, and capture and the retirement each release the watcher fence', async () => {
    faults.add('capture');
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
      // Capture's own release, before delete rolls back.
      'watchers.releaseFence',
      'modeHold.release',
      'queue.rollback {"sessionsDestroyed":true}',
      ...ABORTED,
      'chats.lifecycle.exit',
      'host.error Error: capture failed',
    ]);
    expect(await left(ws)).toEqual({ registry: KEPT, archive: 'none' });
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
        // A failed browser commit leaves the cleanup pending.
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

  /** How a trace line shows the scripted daemon's fenceNotFound. */
  const FENCE_NOT_FOUND =
    'CanopyOperationError(not_found core.chat.scope.fenceNotFound): No such deletion fence is held.';
  /** A daemon delete that stops at the wipe, after the published capture. */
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
    // No discard, drain or data hold before the daemon confirms the wipe.
    'modeHold.release',
    'queue.rollback {"sessionsDestroyed":true}',
    ...ABORTED,
    'daemon.abort service',
    'chats.lifecycle.exit',
  ];

  test('a failed daemon wipe keeps the row, the chats and the published archive; a retry removes them', async () => {
    faults.add('wipe');
    const ws = await setup('cowork', 'daemon');
    // The daemon's own error reaches the host as it sent it; its scope code
    // is not one core.workEntry.delete declares, so core answers internal.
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
    // The route's refusal names a Bot's Primary chat even for a Cowork entry.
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
  // Migration golden for the update channel, captured on develop before the
  // channel moved onto the desktop dispatcher: the registry bytes each patch
  // leaves, every refusal the direct path gives, and when the standalone
  // summary and the telemetry refresh fire. Since CAN-9912 L6 W5 a local
  // window's update is core-daemon's, so these run as a paired remote window,
  // which keeps every patch in process.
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
        // A pin alone leaves the activity watermark where it was.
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
            // New keys follow the row's existing keys.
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

    // CAN-4727 PR D: the channel on core.workEntry.update. These rows hold
    // only once the channel dispatches.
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
      // The host also gets the call's signal (CAN-9912 L6 W5); the desktop
      // host does not use it.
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
  // The daemon checks it before the registry write, the rename and each
  // retry. The clock decides too: the signal's timer may run late.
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
  // Main holds the lifecycle guards across a rename or status change and
  // refreshes the summary and telemetry after the daemon answers.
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
  // Revision 2 serves title and status; an older daemon serves only the pin.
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
      // A Bot project republishes no standalone summary, as in process.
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
        // The daemon starts it only before the pin's deadline.
        expect(
          Date.parse(
            (call.metadata as { deadlineAt?: string }).deadlineAt ?? '',
          ),
        ).toBeGreaterThan(Date.now());
        expect(dispatched).not.toHaveBeenCalled();
        expect(signals).toEqual([]);
        expect(groupSignals).toEqual([ws.id]);
        expect(listChanged).toEqual([ws.id]);
        // The daemon's late commit, after main's first read: the next read
        // sees it and refreshes.
        await new Promise((resolve) => setTimeout(resolve, 100));
        await seed(
          ws,
          bytes([{ ...rows[0], hasUserChanges: true, pinned: true }, rows[1]]),
        );
        for (let tick = 0; tick < 300 && listChanged.length < 3; tick += 1)
          await new Promise((resolve) => setTimeout(resolve, 5));
        expect(listChanged).toEqual([ws.id, ws.id, ws.id]);
        // Each refresh also tells this computer's windows to reload the rows.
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
  // A local window's list projects the rows core-daemon read; a paired
  // remote window, a daemon that cannot answer and rows main's codec rejects
  // keep main's own read. A summary backfill answers main's own repository read.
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
      // Bounded by the list's deadline, in main and on the daemon.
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
      // The query itself stalls: the deadline aborts it.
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
  // Migration golden for the channel: its bytes, order, signals and
  // refusals under the Cowork, App Advisor and Bot roots, captured on develop
  // before the channel moved onto the desktop dispatcher. Since CAN-9912 L6
  // W5 only a paired remote window keeps that path, silent toward the
  // daemon; a local window's reorder is decided by core-daemon.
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

    // CAN-4727: a sparse array crosses IPC as a few bytes, and the
    // dispatcher's schema check would cost one issue per hole in Electron main.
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
        // No trusted host here: main refuses before opening a session.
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
            // Nothing is known yet: no refresh before the daemon answers.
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
          // The window gets the typed refusal, not "may have been saved".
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

  // `core.workEntry.reorder` on a dispatcher, over the portable Work Entry
  // repository with real files: the grant refusal before entry, each error
  // code with its kind and retry, the revision compare-and-swap, and keyed
  // replay.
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

// CAN-9256: a work entry's id names its chat storage folder, so an explicit
// id over 128 characters is refused before the registry is written.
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
    // The Bot is now at its limit: a replay of its entry is still answered.
    mockBotAdmission.refuse = true;
    const replay = await createWorkEntry(ws.id, { id: 'planned', createdBy });
    expect(replay.entry.id).toBe('planned');
    expect(mockBotAdmission.calls).toBe(1);

    // A removal holds the entry transaction while the replay's first read
    // still sees the entry; the replay must not recreate it unadmitted.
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

// CAN-9488: the rows of the Work Entry repository test that the budget prune
// deleted (packages/core-runtime/src/node/work-entries/__tests__/
// work-entry-repository.test.ts at ba690578057^1), on the core repository
// with injected roots and ports. Two rows are not restored; develop covers
// them (see scripts/golden-why/CAN-9488.json).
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
            // Not `instanceof Error`: fs errors can come from another realm.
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
      // A refused grouped write without a reconciler never reaches the disk.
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
      // Queued behind the first write; the tombstone lands before it runs.
      const second = repository.removeRow(COWORK, 'a');
      await expect(first).rejects.toMatchObject(deleted);
      await expect(second).rejects.toMatchObject(deleted);
      await retired;
      // The post-rename admission check: the install stays, the group rolls back.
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
      // Order and row identity change the revision; a new createdAt is a new row.
      expect(workEntryRegistryRevision([b, a])).not.toBe(revision);
      expect(
        workEntryRegistryRevision([{ id: 'a', createdAt: T1 }, b]),
      ).not.toBe(revision);
      await expect(repository.readWithRevision('cowork-2')).resolves.toEqual({
        file: { version: 1, entries: [] },
        revision: workEntryRegistryRevision([]),
      });

      // A display-field write keeps the revision, so a guarded write still runs.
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

      // An edit made on disk outside the repository is a conflict too.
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
      // An absent row is already gone; without the guard nothing is refused.
      await repository.removeRow(COWORK, 'a', { expectedCreatedAt: T0 });
      await repository.removeRow(COWORK, 'b');
      expect(await raw(COWORK)).toBe(bytes([]));

      // A guarded removal queued behind a retire reports the deletion.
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
      // Bytes that are not valid UTF-8 inside a string still parse, as cp kept them.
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

describe('standalone-chat archive reads stay in process (CAN-9199 S37, CAN-8398)', () => {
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
    // CAN-6995 Path 2: the compiled rows keep chats with Electron main, so
    // archive reads stay in process; the daemon route's read moves to the
    // flip layer with those rows.
    'reads the local archive and summary under the compiled route on %s',
    async (os) => {
      platform.hostPlatformOperatingSystem.mockReturnValue(os);
      const connections = jest.mocked(
        DaemonAccess.getElectronDaemonConnections,
      );
      connections.mockClear();
      const filesContext = jest.spyOn(
        DaemonAccess,
        'getElectronDaemonFilesContext',
      );
      const ws = workspace('cowork');
      const chatId = 'archived-local';
      const historyDir = join(ws.root, 'chat-history', chatId);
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
            undefined,
            request,
          ]);
          return reply;
        };
      }
      const request = { projectId: ws.id, chatId };

      const archive = await handler(IPC_CHANNELS.standaloneChatReadArchive)(
        request,
      );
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
      expect(connections).not.toHaveBeenCalled();
      expect(filesContext).not.toHaveBeenCalled();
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
    // core-daemon's registry writer: a second taker of the same lockfile.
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
    // A peer's lock is never pulled out from under its transaction.
    expect((await readdir(ws.root)).sort()).toEqual([LOCK, staged].sort());
    // A crashed owner's staged record is its own leak; the dead lock is not.
    await rm(join(ws.root, staged));
    await removeWorkspaceDirectoryAfterRecordRemoval(ws.id);
    expect(
      await access(ws.root).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  // Cowork deletion's order: the durable marker, then the summaries clear.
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
    // Before the commit, another process's writer must still be fenced.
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
    // A lift still queued runs before a later deletion's marker.
    await retireAndClear(ws.id);
    const queued = activateWorkEntryWorkspace(ws.id);
    await retireAndClear(ws.id);
    await queued;
    expect(await readdir(ws.root)).toContain('.work-entries.retired');
    await activateWorkEntryWorkspace(ws.id);
    expect(await readdir(ws.root)).toEqual(['work-entries.json']);
  });
});

/*
 * CAN-10387: core-daemon stamps the Cowork Auto Delete baseline before it
 * decides core.workspace.cowork.update (revision 3). Its touch-all writes
 * main's bytes, publishes nothing itself (main publishes once the save
 * settles, refused included), and refuses a deleted workspace with nothing
 * written.
 */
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
    // The spy sees only main's re-export; the shared store's own publisher
    // reaches its listeners directly.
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
        const host = createChatStateServiceFixture();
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

        const io = await import('../../archive/archive-io-runner');
        const { executeArchiveIoRequest } =
          await import('../../archive/archive-io-engine');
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
    const host = createChatStateServiceFixture();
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
    const io = await import('../../archive/archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/archive-io-engine');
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
            // Simulate a transport disconnect after the daemon selected and
            // applied the retry append journal: runAgentHostWrite turns this
            // post-dispatch error into CanopyOutcomeUnknownError.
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
      // 1. First attempt publishes container.json with chatCount: 1 and srv-a,
      // then fails before wiping the live scope.
      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toThrow('Wipe failed after initial publish');
      const initialManifest = await readArchivedContainerManifest(ws.id, 'a');
      expect(initialManifest.chatCount).toBe(1);
      expect(initialManifest.projectMcpServers).toEqual(mcpServers);

      // 2. Live scope gains a second chat and project MCP defaults change.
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

      // 3. Retry appends the second chat on the daemon, then loses the reply.
      await expect(
        archiveWorkEntry({ workspaceId: ws.id, entryId: 'a' }),
      ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);

      // Live row remains, archive has both chats, AND container.json must be
      // reconciled (chatCount: 2 and conflicting projectMcpServers dropped).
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

      // Simulate an Electron hard crash right after daemon append: container.json
      // still has the old count and MCP defaults while .append-intent.json remains.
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

      // A retry whose daemon capture is refused MUST persist the earlier
      // .append-intent.json reconciliation to raw container.json BEFORE
      // replacing/clearing the intent, so container.json never reverts to stale.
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

      // A manifest-only update (e.g. lock/diskUsage) built from a stale pre-wait
      // read while .append-intent.json is still present must merge the strictly
      // reconciled counts/MCP defaults before clearing .append-intent.json, and
      // must fail closed without clearing the intent if reading the intent hits EBUSY.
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
      // Unlock again so the later expiry retention test can expire the container.
      await commitArchivedContainer(reconciled);

      // Simulate an interrupted append where metadata-journal.jsonl is selected
      // and apply() fails before updating live-index.json (with daemon owning
      // chat storage): desktop manifest counts AND desktop chat readers MUST
      // consistently see chat-3 and its message without writer admission.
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

      // 4. Minor #1: retention sweep MUST protect an expired archive while its
      // Work Entry generation's row is still pending in work-entries.json, even
      // when the in-memory workspace cache does not recognize the workspace.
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

      // Once the row is actually removed (or replaced by another generation),
      // retention sweep may purge the expired archive.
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
    const io = await import('../../archive/archive-io-runner');
    const { executeArchiveIoRequest } =
      await import('../../archive/archive-io-engine');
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
      const host = createChatStateServiceFixture();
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
        // Attempt 1: container.json publishes, then daemon wipe fails.
        // Ancillary destructive cleanup must NOT run yet.
        await expect(runOperation()).rejects.toThrow(
          'Wipe failed after container publish',
        );
        expect(commitDiscard).not.toHaveBeenCalled();
        expect(drainTelemetry).not.toHaveBeenCalled();
        expect(holdWorktreeData).not.toHaveBeenCalled();
        expect(releaseModeHold).toHaveBeenCalledTimes(1);

        // Attempt 2: daemon wipe succeeds; ancillary cleanup runs AFTER wipe.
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
