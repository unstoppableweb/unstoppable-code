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
import type * as BotRegistryStore from '../../bots/registry-store';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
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
  WorkEntryRemovalRefusedError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
  type WorkEntryRegistryFile,
  type WorkEntryRegistryReconciliation,
  type WorkEntryReorderOutcome,
  type WorkEntryRepository,
} from '@canopy/core-runtime/node/work-entries';
import type * as CorePlatform from '@canopy/core-platform';
import * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as AtomicFile from '../atomic-file';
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
import { registerStandaloneChatHandlers } from '../../ipc/standalone-chat';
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
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type CoworkWorkEntryDeleteRequest,
} from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import * as SessionManager from '../../agents/session-manager';
import * as BackgroundWork from '../../agents/background-work';
import {
  BACKGROUND_WORK_REMOVAL_REFUSAL,
  LiveDelegationsError,
} from '../../agents/delegation/activity';
import * as TelemetrySync from '../../services/telemetry-sync-service';
import * as WorktreeDataCleanup from '../worktree-data-cleanup';
import * as ArchiveCapture from '../archived-container-capture';
import * as ArchiveRetention from '../archived-container-retention';
import * as ChatQueue from '../../services/chat-queue-service';
import * as ChatState from '../../services/chat-state-service';
import * as BrowserLifecycle from '../../browser/browser-profile-lifecycle';
import * as Watchers from '../../app-advisor/watchers';
import * as LedgerLifecycle from '../../ledger/lifecycle';
import * as StandaloneChatService from '../../services/standalone-chat-service';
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
import { DESKTOP_WORK_ENTRY_HOST } from '../../canopy-runtime/core-work-entry-adapter';
import { createRemoteControlCaller } from '../../remote-projection/remote-control-caller';
import { registerSidebarItemGroupHandlers } from '../../ipc/sidebar-item-groups';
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
import * as BridgeWindow from '../../remote-control/host/bridge-window';
import { SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE } from '../../services/chat-dispatch-authorization';
import * as SidebarItemGroupsService from '../../services/sidebar-item-groups-service';
import { createDesktopPipelineHostActions } from '../../pipelines/host-actions';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';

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
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
// Bot-project Work Entry writes are admission-gated (CAN-7722): each `bot`
// workspace below belongs to an active custom Bot with the Bots gate on.
const mockAdmittedBots: { botId: string; kind: 'custom'; deletedAt: null }[] =
  [];
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<typeof BotsGate>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => true,
}));
jest.mock('../../bots/registry-store', () => ({
  ...jest.requireActual<typeof BotRegistryStore>('../../bots/registry-store'),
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

type Kind = 'cowork' | 'app-advisor' | 'bot';
interface Workspace {
  id: string;
  root: string;
}
let serial = 0;
function workspace(kind: Kind): Workspace {
  serial += 1;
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

    activateWorkEntryWorkspace(ws.id);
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
    activateWorkEntryWorkspace(ws.id);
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
  function handler(channel: string): (request: object) => Promise<unknown> {
    const call = jest
      .mocked(registerIpcHandler)
      .mock.calls.find(([registered]) => registered === channel);
    const registered = call?.[1];
    if (typeof registered !== 'function')
      throw new Error(`No handler for ${channel}`);
    return (request) =>
      Promise.resolve(
        Reflect.apply(registered, undefined, [undefined, request]),
      );
  }
  beforeAll(() => {
    registerStandaloneChatHandlers();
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
      await handler(IPC_CHANNELS.standaloneChatExportProject)({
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
    const importProject = handler(IPC_CHANNELS.standaloneChatImportProject);
    async function checkImported(sourcePath: string): Promise<void> {
      const { project } = z
        .object({ project: z.object({ id: z.string() }) })
        .parse(await importProject({ sourcePath }));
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
  });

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

      const importProject = handler(IPC_CHANNELS.standaloneChatImportProject);
      await expect(importProject({ sourcePath: bundle })).rejects.toThrow(
        /Invalid standalone archive snapshot: .*z-invalid/,
      );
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
    const exported = await handler(IPC_CHANNELS.standaloneChatExportProject)({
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

    const importProject = handler(IPC_CHANNELS.standaloneChatImportProject);
    const { project } = z
      .object({ project: z.object({ id: z.string() }) })
      .parse(await importProject({ sourcePath: bundle }));
    expect(project.id).not.toBe(ws.id);
    const importedRoot = join(dataRoot, 'workspaces', project.id);
    expect(
      await readFile(join(importedRoot, 'work-entries.json'), 'utf8'),
    ).toBe(registry);
    await expect(listWorkEntryIds(project.id)).resolves.toEqual(['a']);
    const before = (await readdir(join(dataRoot, 'workspaces'))).sort();
    await writeFile(join(bundle, 'work-entries.json'), '{"version":2}', 'utf8');
    expect(await rejection(importProject({ sourcePath: bundle }))).toBe(
      'Invalid work-entry registry',
    );
    await rm(join(bundle, 'work-entries.json'));
    await symlink(registryPath(ws), join(bundle, 'work-entries.json'));
    expect(await rejection(importProject({ sourcePath: bundle }))).toBe(
      'Imported project bundles cannot contain symlinks',
    );
    expect((await readdir(join(dataRoot, 'workspaces'))).sort()).toEqual(
      before,
    );
  });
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

describe('CAN-4727: sidebar group writes through the desktop dispatcher', () => {
  // Migration golden for the four group-write channels, captured on develop
  // before they moved onto the desktop dispatcher: each answer, the group
  // file and registry bytes it leaves, and the refusals they give today.
  describe('the sidebar-item-groups write channels', () => {
    type Channel =
      | typeof IPC_CHANNELS.sidebarItemGroupsCreate
      | typeof IPC_CHANNELS.sidebarItemGroupsUpdate
      | typeof IPC_CHANNELS.sidebarItemGroupsUngroup
      | typeof IPC_CHANNELS.sidebarItemGroupsMoveItem;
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

    test('no window, peer or remote device reaches a group write', async () => {
      const ws = await project('cowork');
      const operationScope = { workspaceId: ws.id };
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
        for (const names of Object.values(mode))
          expect(
            names.filter((name) => name.startsWith('core.sidebar.')),
          ).toEqual([]);
      const host = [
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'create')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'update')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'ungroup')),
        track(jest.spyOn(DESKTOP_SIDEBAR_GROUP_HOST, 'moveItem')),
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
        ];
        expect(refusals.map((refusal) => refusal.kind)).toEqual([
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
  });
});

describe('CAN-4727: work-entries:reorder through the desktop dispatcher', () => {
  // Migration golden for the channel: its bytes, order, signals and
  // refusals under the Cowork, App Advisor and Bot roots, captured on develop
  // before the channel moved onto the desktop dispatcher, and the family's
  // silence toward the daemon without an enablement.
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
      beforeEach(() => {
        platform.hostPlatformOperatingSystem.mockReturnValue(operatingSystem);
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
