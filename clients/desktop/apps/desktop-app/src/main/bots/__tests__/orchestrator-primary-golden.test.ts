/**
 * CAN-7420 (BOTS-20 slice 1) golden: the Orchestrator, the default Bot, gets
 * one fresh, protected Primary chat in its Bot-level scope
 * `(app-advisor, home)` while the Bots experiment is on, through the same
 * host repair as a custom Bot's Primary (owner decisions D15 and N1).
 *
 * Over a disposable data directory with the real Bot registry and chat state:
 * - Bots off writes nothing.
 * - Bots on creates the Primary once; a restart, a repeat and concurrent
 *   calls find the same one, and the registry keeps it across a restart.
 * - A crash between naming the Primary and writing its tab, and Bots turning
 *   off between the two, both finish the same Primary later, never a second.
 * - The Orchestrator's existing Work Entries, their chats and every other
 *   file stay byte for byte as they were; no Task is created.
 * - The Primary is protected from archive, also with Bots off, and stays
 *   named after Bots turn off.
 * - A chat tab a person added beside the Primary (CAN-8872) stays across a
 *   restart, never becomes the Primary, and closes (archives) while the
 *   Primary stays protected.
 * - Main starts the repair at startup with Bots on and each time Bots turn on.
 */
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
import { dirname, join, relative } from 'node:path';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
// The archive capture runs in process instead of Electron's utility process.
jest.mock('../../archive/archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../archive/archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));
jest.mock('../../cost-index/lifecycle', () => ({
  ...jest.requireActual<object>('../../cost-index/lifecycle'),
  prepareEntryCostArchive: jest.fn(() => Promise.resolve()),
  finishEntryCostArchive: jest.fn(() => Promise.resolve()),
}));

import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  COWORK_HOME_WORKTREE_ID,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import type { SetupAppAdvisorWatchersInput } from '@canopy/desktop-shared/types';
import type { ExecutionEvent } from '@canopy/execution-engine/node/pipelines/executor';
import { startOrchestratorPrimaryProvisioning } from '../orchestrator-primary';
import {
  createLegacyTaskMigration,
  dispatchUnderAdmission,
  type LegacyTaskMigrationDependencies,
  type LegacyTaskMigrationRequest,
  type LegacyTaskMigrationResult,
} from '../legacy-task-migration';
import type { IpcMainInvokeEvent } from 'electron';
import { createLegacyTaskMigrationHandler } from '../../ipc/bot-legacy-task-migration';
import type { BotCreateResponse } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  APP_ADVISOR_WORKTREE_ID,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';

import type * as ProvisioningModule from '../primary-provisioning';
import type * as RegistryModule from '../registry-store';
import type * as ChatStateModule from '../../services/chat-state-service';
import type * as AdmissionModule from '../bot-effect-admission';
import type * as WorkEntriesModule from '../../lib/cowork-work-entries';
import type * as WorkspaceContextModule from '../../lib/workspace-context-service';
import type * as VisibilityModule from '../visibility';
import type * as TelemetrySyncModule from '../../services/telemetry-sync-service';
import type * as WorkEntryArchiveModule from '../../lib/work-entry-archive';
import type * as ArchiveCaptureModule from '../../lib/archived-container-capture';
import type * as ArchivedContainersModule from '../../lib/archived-containers';
import type * as WatchersModule from '../../app-advisor/watchers';
import type * as DesktopWatcherPortModule from '../../agent-actions/desktop-watcher-port';
import type * as ArchiveHostModule from '../archive-host';
import type * as PathsModule from '../../lib/paths';
import type * as ResolveWorktreeModule from '../../lib/resolve-worktree';
import type * as ChatTabsReaderModule from '../../lib/chat-tabs-reader';
import type * as ClaudeTuiChatsModule from '../../lib/claude-tui-chats';
import type * as WatcherChatDeliveryModule from '../../services/watcher-chat-delivery';
import type { WatcherChatDelivery } from '../../services/watcher-chat-delivery';

type Provisioning = typeof ProvisioningModule;
type Registry = typeof RegistryModule;
type ChatState = typeof ChatStateModule;
type Admission = typeof AdmissionModule;
type WorkEntries = typeof WorkEntriesModule;
type WorkspaceContext = typeof WorkspaceContextModule;

interface Host {
  provisioning: Provisioning;
  registry: Registry;
  chatState: ChatState;
  admission: Admission;
  workEntries: WorkEntries;
  workspaceContext: WorkspaceContext;
}

const HOME = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'home' };

let root = '';
let dataDir = '';
let previousDataDir: string | undefined;
/** Every main graph this test started, drained in `afterEach`. */
let hosts: Host[] = [];

/** A fresh main process over the same data directory. */
function restart(): Host {
  jest.resetModules();
  resetResolvedCanopyDataDirForTests();
  const host: Host = {
    provisioning: jest.requireActual<Provisioning>('../primary-provisioning'),
    registry: jest.requireActual<Registry>('../registry-store'),
    chatState: jest.requireActual<ChatState>(
      '../../services/chat-state-service',
    ),
    admission: jest.requireActual<Admission>('../bot-effect-admission'),
    workEntries: jest.requireActual<WorkEntries>(
      '../../lib/cowork-work-entries',
    ),
    workspaceContext: jest.requireActual<WorkspaceContext>(
      '../../lib/workspace-context-service',
    ),
  };
  hosts.push(host);
  return host;
}

function ensure(host: Host): Promise<void> {
  return host.provisioning.ensureBotPrimaryReady(
    APP_ADVISOR_BOT_ID,
    host.admission.captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
  );
}

async function defaultRecord(host: Host): Promise<BotRecord | undefined> {
  const store = host.registry.getBotRegistryStore();
  await store.loadForRead();
  return store.snapshot().find((record) => record.botId === APP_ADVISOR_BOT_ID);
}

async function homeTabs(
  host: Host,
): Promise<{ id: string; role: string | null }[]> {
  const { tabs } = await host.chatState
    .getChatStateService()
    .getCompatibilityTabs(HOME);
  return tabs.map((tab) => ({
    id: tab.id,
    role: 'role' in tab && typeof tab.role === 'string' ? tab.role : null,
  }));
}

/**
 * Every file under the data directory with a content hash, except chat
 * state's own diagnostics snapshot, which it flushes in the background.
 */
async function snapshotFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (relative(dataDir, path) === 'agent-observability') continue;
      const info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else
        files.set(
          relative(dataDir, path),
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
        );
    }
  };
  await walk(dataDir);
  return files;
}

/** Paths that changed, appeared or disappeared between two snapshots. */
function changedPaths(
  before: Map<string, string>,
  after: Map<string, string>,
): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
}

/** Only the Bot registry and the Orchestrator's Primary scope may change. */
function isPrimaryWrite(path: string): boolean {
  if (path === 'bots.json') return true;
  const parts = path.split('/');
  return (
    parts.includes(APP_ADVISOR_PROJECT_ID) &&
    parts.some(
      (part) =>
        part === BOT_PRIMARY_SCOPE_ID ||
        part.startsWith(`${BOT_PRIMARY_SCOPE_ID}.`),
    )
  );
}

async function seedOrchestratorWork(host: Host): Promise<void> {
  await mkdir(join(dataDir, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
    recursive: true,
  });
  const chatState = host.chatState.getChatStateService();
  for (const [entryId, chatId] of [
    ['entry-earlier', 'chat-earlier'],
    ['entry-recent', 'chat-recent'],
  ] as const) {
    await host.workEntries.createWorkEntry(APP_ADVISOR_PROJECT_ID, {
      id: entryId,
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    await chatState.replaceCompatibilityTabs(
      { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: entryId },
      {
        version: 1,
        tabs: [
          createPersistedChatTab({
            id: chatId,
            createdAt: '2026-11-01T00:00:00.000Z',
          }),
        ],
        activeTabId: chatId,
      },
      { changedTabIds: [chatId] },
    );
  }
}

// Each restart loads main's chat state and registry graph afresh.
jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-primary-'));
  dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(dataDir, { recursive: true });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
});

afterEach(async () => {
  // Stop each graph's chat state as main does at quit. Its repository keeps
  // an hourly visual staging sweep timer, which would otherwise hold every
  // restarted graph in this Jest worker's heap until the worker exits. The
  // workspace context, once a watcher reads it, retries its unavailable
  // account read on a backoff timer chain for about two minutes, which holds
  // its graph the same way.
  for (const host of hosts)
    host.workspaceContext.__resetWorkspaceContextServiceForTests();
  for (const host of hosts) await host.chatState.getChatStateService().drain();
  hosts = [];
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

describe("The Orchestrator's Primary chat (CAN-7420, BOTS-20 slice 1)", () => {
  it('writes nothing while Bots are off', async () => {
    const host = restart();
    await seedOrchestratorWork(host);
    const before = await snapshotFiles();

    await ensure(host);

    expect(changedPaths(before, await snapshotFiles())).toEqual([]);
    expect((await defaultRecord(host))?.primaryChatId ?? null).toBeNull();
    expect(await homeTabs(host)).toEqual([]);
  });

  it('creates one fresh Primary, keeps it across restarts and leaves every Work Entry and chat as it was', async () => {
    let host = restart();
    await seedOrchestratorWork(host);
    const before = await snapshotFiles();
    gate.enabled = true;

    await Promise.all([ensure(host), ensure(host), ensure(host)]);

    const created = await defaultRecord(host);
    expect(created?.kind).toBe('default');
    expect(created?.primaryRevision).toBe(1);
    const primaryChatId = created?.primaryChatId ?? null;
    expect(primaryChatId).not.toBeNull();
    // Fresh: not an earlier Orchestrator chat promoted to Primary.
    expect(['chat-earlier', 'chat-recent']).not.toContain(primaryChatId);
    expect(await homeTabs(host)).toEqual([
      { id: primaryChatId, role: 'primary' },
    ]);
    const changed = changedPaths(before, await snapshotFiles());
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter((path) => !isPrimaryWrite(path))).toEqual([]);

    // A restart finds the same Primary and writes nothing more.
    host = restart();
    const afterCreate = await snapshotFiles();
    await ensure(host);
    await ensure(host);
    expect(changedPaths(afterCreate, await snapshotFiles())).toEqual([]);
    expect(await defaultRecord(host)).toMatchObject({
      primaryChatId,
      primaryRevision: 1,
    });
    expect(await homeTabs(host)).toEqual([
      { id: primaryChatId, role: 'primary' },
    ]);

    // The Orchestrator's Tasks are still its two Work Entries, with their chats.
    const entries = await host.workEntries.readWorkEntriesFileStrict(
      APP_ADVISOR_PROJECT_ID,
    );
    expect(entries.entries.map((entry) => entry.id).sort()).toEqual([
      'entry-earlier',
      'entry-recent',
    ]);
  });

  it('finishes the same Primary after a crash between naming it and writing its tab', async () => {
    let host = restart();
    gate.enabled = true;
    const store = host.registry.getBotRegistryStore();
    // The process names the Primary, then dies before the tab is written.
    await store.setPrimary(APP_ADVISOR_BOT_ID, 0, 'named-before-crash');
    expect(await homeTabs(host)).toEqual([]);

    host = restart();
    await ensure(host);

    expect(await defaultRecord(host)).toMatchObject({
      primaryChatId: 'named-before-crash',
      primaryRevision: 1,
    });
    expect(await homeTabs(host)).toEqual([
      { id: 'named-before-crash', role: 'primary' },
    ]);
  });

  it('refuses a second name for the Primary: the revision fence holds', async () => {
    const host = restart();
    gate.enabled = true;
    await ensure(host);
    const primaryChatId = (await defaultRecord(host))?.primaryChatId;

    await expect(
      host.registry
        .getBotRegistryStore()
        .setPrimary(APP_ADVISOR_BOT_ID, 0, 'a-second-primary'),
    ).rejects.toMatchObject({ reason: 'revision_conflict' });
    expect((await defaultRecord(host))?.primaryChatId).toBe(primaryChatId);
  });

  it('writes no tab once Bots turn off mid-way, and finishes the same Primary when they are back on', async () => {
    let host = restart();
    gate.enabled = true;
    const store = host.registry.getBotRegistryStore();
    const stop = store.onCommitted(() => {
      gate.enabled = false;
    });

    // Fails closed: the repair stops without writing the tab.
    await ensure(host).catch(() => undefined);
    stop();
    const named = (await defaultRecord(host))?.primaryChatId ?? null;
    expect(named).not.toBeNull();
    expect(await homeTabs(host)).toEqual([]);

    gate.enabled = true;
    host = restart();
    await ensure(host);
    expect(await defaultRecord(host)).toMatchObject({
      primaryChatId: named,
      primaryRevision: 1,
    });
    expect(await homeTabs(host)).toEqual([{ id: named, role: 'primary' }]);
  });

  it('protects the Primary from archive and keeps it named after Bots turn off', async () => {
    let host = restart();
    gate.enabled = true;
    await ensure(host);
    const primaryChatId = (await defaultRecord(host))?.primaryChatId ?? '';

    gate.enabled = false;
    host = restart();
    const chatState = host.chatState.getChatStateService();
    const { tabs } = await chatState.getCompatibilityTabs(HOME);
    const tab = tabs.find((candidate) => candidate.id === primaryChatId);
    if (tab === undefined || tab.kind === 'file')
      throw new Error('Primary tab is missing');
    await expect(
      chatState.archiveCompatibilityTab(HOME, {
        tab,
        archivedAt: new Date().toISOString(),
        turnCount: 0,
      }),
    ).rejects.toMatchObject({ name: 'PrimaryChatProtectedError' });
    expect((await defaultRecord(host))?.primaryChatId).toBe(primaryChatId);
    expect(await homeTabs(host)).toEqual([
      { id: primaryChatId, role: 'primary' },
    ]);
  });
  it('keeps a chat tab beside the Primary across a restart and closes it, while the Primary stays protected (CAN-8872)', async () => {
    let host = restart();
    gate.enabled = true;
    await ensure(host);
    const primaryChatId = (await defaultRecord(host))?.primaryChatId ?? '';
    const chatState = host.chatState.getChatStateService();
    const current = await chatState.getCompatibilityTabs(HOME);
    await chatState.replaceCompatibilityTabs(
      HOME,
      {
        ...current,
        tabs: [
          ...current.tabs,
          createPersistedChatTab({
            id: 'chat-beside',
            createdAt: '2026-12-03T00:00:00.000Z',
          }),
        ],
        activeTabId: 'chat-beside',
      },
      { changedTabIds: ['chat-beside'] },
    );

    // A restart and a repeat repair keep the tab beside the same Primary.
    host = restart();
    await ensure(host);
    expect((await defaultRecord(host))?.primaryChatId).toBe(primaryChatId);
    expect(await homeTabs(host)).toEqual([
      { id: primaryChatId, role: 'primary' },
      { id: 'chat-beside', role: null },
    ]);

    const restarted = host.chatState.getChatStateService();
    const { tabs } = await restarted.getCompatibilityTabs(HOME);
    const archive = (id: string): Promise<unknown> => {
      const tab = tabs.find((candidate) => candidate.id === id);
      if (tab === undefined || tab.kind === 'file')
        throw new Error(`Tab ${id} is missing`);
      return restarted.archiveCompatibilityTab(HOME, {
        tab,
        archivedAt: new Date().toISOString(),
        turnCount: 0,
      });
    };
    await expect(archive(primaryChatId)).rejects.toMatchObject({
      name: 'PrimaryChatProtectedError',
    });
    await archive('chat-beside');
    expect(await homeTabs(host)).toEqual([
      { id: primaryChatId, role: 'primary' },
    ]);
  });
});

describe("The Bot list shows the Orchestrator's Primary only with Bots on (CAN-7420, BOTS-20 slice 2)", () => {
  it('lists the named Primary while Bots are on and none once they turn off, without unnaming it', async () => {
    const host = restart();
    gate.enabled = true;
    await ensure(host);
    const primaryChatId = (await defaultRecord(host))?.primaryChatId ?? '';
    expect(primaryChatId).not.toBe('');
    // The same main graph as `host`: the gate is read on every call.
    const visibility =
      jest.requireActual<typeof VisibilityModule>('../visibility');
    const listed = async (): Promise<BotRecord | undefined> =>
      (await visibility.readVisibleBots()).find(
        (bot) => bot.botId === APP_ADVISOR_BOT_ID,
      );

    expect((await listed())?.primaryChatId).toBe(primaryChatId);

    gate.enabled = false;
    const before = await snapshotFiles();
    // Bots off: the Orchestrator lists as it did before slice 1, so every
    // reader (the Orchestrator page, Remote Control) shows no Primary.
    expect((await listed())?.primaryChatId).toBeNull();
    expect(changedPaths(before, await snapshotFiles())).toEqual([]);
    // The registry keeps the name for when Bots turn on again.
    expect((await defaultRecord(host))?.primaryChatId).toBe(primaryChatId);

    gate.enabled = true;
    expect((await listed())?.primaryChatId).toBe(primaryChatId);
  });
});

/**
 * `installOrchestratorPrimaryProvisioning` wires this trigger to main's Labs
 * snapshot (`deps.subscribe`) and the host repair; the fake snapshot below
 * stands in for the Labs service.
 */
describe("Main starts the Orchestrator's Primary repair (CAN-7420)", () => {
  it('runs at startup with Bots on and each time Bots turn on, never while off', async () => {
    const listeners = new Set<() => void>();
    const enabled = { value: true };
    const ensured: number[] = [];
    const logged: string[] = [];
    let fail = false;
    const stop = startOrchestratorPrimaryProvisioning({
      isEnabled: () => enabled.value,
      subscribe: (listener) => {
        listeners.add(listener);
        return (): void => {
          listeners.delete(listener);
        };
      },
      ensure: () => {
        ensured.push(ensured.length);
        return fail
          ? Promise.reject(new Error('disk full'))
          : Promise.resolve();
      },
      log: (message) => logged.push(message),
    });
    const change = (): void => {
      for (const listener of listeners) listener();
    };
    expect(ensured).toHaveLength(1);
    change();
    expect(ensured).toHaveLength(1);
    enabled.value = false;
    change();
    expect(ensured).toHaveLength(1);
    fail = true;
    enabled.value = true;
    change();
    expect(ensured).toHaveLength(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(logged).toEqual([
      "Could not create the Orchestrator's Primary chat.",
    ]);
    stop();
    enabled.value = false;
    change();
    enabled.value = true;
    change();
    expect(ensured).toHaveLength(2);
  });

  it('does nothing at startup while Bots are off', () => {
    let calls = 0;
    startOrchestratorPrimaryProvisioning({
      isEnabled: () => false,
      subscribe: () => (): void => undefined,
      ensure: () => {
        calls += 1;
        return Promise.resolve();
      },
      log: () => undefined,
    });
    expect(calls).toBe(0);
  });
});

/**
 * CAN-9553: a legacy Orchestrator task moves into a new Bot through main's
 * own records, over fakes of the registry, the chat state, the dispatch
 * queue and the archive that keep production's order: the local `:accepted`
 * receipt lands before the provider, a replay of a receipted id answers
 * `already_accepted`, a held dispatch admission refuses a second send to the
 * chat, the prompt is persisted before `dispatched`, and the archive admits
 * under its lock before its teardown and again before its telemetry drain.
 */
describe('legacy task migration into a Bot', () => {
  // A spy keeps the module it spied on, and so its restarted graph, until it
  // is restored.
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const BOT = 'bot_01jabcdefghjkmnpqrstvwxyz0' as const;
  type Fault = 'create' | 'primary' | 'send' | 'archive';
  const at = '2026-12-07T00:00:00.000Z';
  const bot: BotRecord = {
    botId: BOT,
    kind: 'custom',
    name: 'Release',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: 'chat-p1',
    primaryRevision: 1,
    createdAt: at,
    updatedAt: at,
    revision: 0,
    deletedAt: null,
  };

  interface World {
    listed: Set<string>;
    busy: boolean;
    botsOn: boolean;
    primary: string;
    bots: Set<string>;
    /** Bots core actually made, and the create keys it still has receipts for. */
    created: number;
    createReceipts: Set<string>;
    /** Instruction saves that reject, as when the app exits mid-save. */
    instructionsFail: number;
    /** Bots whose instructions were saved after create. */
    saved: string[];
    faults: number;
    /** Main's early `:accepted` receipts. */
    receipts: Set<string>;
    sends: ChatSendMessageRequest[];
    /** Ids the provider took. */
    delivered: string[];
    /** `chatId:userMessageId` durably in a Primary's history. */
    persisted: Set<string>;
    /** The person deleted or archived the new Bot. */
    retired: boolean;
    persistLag: boolean;
    /** Chats whose dispatch admission is held by a running turn. */
    owners: Set<string>;
    archives: number;
    /** The task's archived container, once this archive committed it. */
    container: { archivedAt: string; lockedAt?: string } | null;
    rowFails: boolean;
    /** The registry file itself is gone (not a failed read). */
    registryMissing: boolean;
    refuseAfterReceipt: boolean;
    afterAccept: () => void;
    whileLocked: () => void;
    duringDrains: () => void;
    releaseSend: () => void;
  }

  function world(fault?: Fault): {
    w: World;
    deps: LegacyTaskMigrationDependencies;
  } {
    const w: World = {
      listed: new Set(['task-1']),
      busy: false,
      botsOn: true,
      primary: 'chat-p1',
      bots: new Set<string>(),
      created: 0,
      createReceipts: new Set<string>(),
      instructionsFail: 0,
      saved: [],
      faults: fault === undefined ? 0 : 2,
      receipts: new Set<string>(),
      sends: [],
      delivered: [],
      persisted: new Set<string>(),
      retired: false,
      persistLag: false,
      owners: new Set<string>(),
      archives: 0,
      container: null,
      rowFails: false,
      registryMissing: false,
      refuseAfterReceipt: false,
      afterAccept: (): void => undefined,
      whileLocked: (): void => undefined,
      duringDrains: (): void => undefined,
      releaseSend: (): void => undefined,
    };
    // Production's queue admission: one turn owns a chat until it ends, and
    // a send that reports no started turn releases it.
    const runAdmitted = async (
      target: { chatId: string },
      _userMessageId: string,
      run: (authorization: undefined) => Promise<boolean>,
    ): Promise<void> => {
      if (w.owners.has(target.chatId))
        throw new Error('Another turn owns this chat.');
      w.owners.add(target.chatId);
      let started = false;
      try {
        started = await run(undefined);
      } finally {
        if (!started) w.owners.delete(target.chatId);
      }
    };
    const deps: LegacyTaskMigrationDependencies = {
      journalDir: () => join(root, 'migrations'),
      isBotsEnabled: () => w.botsOn,
      readTaskRowState: (taskId) =>
        w.rowFails
          ? Promise.reject(new Error('unreadable'))
          : Promise.resolve(
              w.registryMissing
                ? 'missing-registry'
                : w.listed.has(taskId)
                  ? 'present'
                  : 'absent',
            ),
      assertTaskRemovable: () => {
        if (w.busy) throw new Error('busy');
      },
      readArchivedTask: () => Promise.resolve(w.container),
      createBot: (request) => {
        // Rule W: create makes only the Bot.
        expect('instructions' in request).toBe(false);
        w.bots.add(request.idempotencyKey);
        if (!w.createReceipts.has(request.idempotencyKey)) w.created += 1;
        w.createReceipts.add(request.idempotencyKey);
        if (fault === 'create' && w.faults-- > 0)
          return Promise.resolve({ ok: false, reason: 'offline' });
        return Promise.resolve({ ok: true, bot, instructionsSaved: true });
      },
      saveInstructions: (botId, instructions) => {
        if (w.instructionsFail-- > 0)
          return Promise.reject(new Error('The app exited mid-save.'));
        if (instructions !== undefined) w.saved.push(botId);
        return Promise.resolve(true);
      },
      ensurePrimary: () =>
        fault === 'primary' && w.faults-- > 0
          ? Promise.reject(new Error('lost'))
          : Promise.resolve(),
      loadRegistry: () => Promise.resolve(),
      readPrimaryChatId: () => w.primary,
      isBotActive: () => !w.retired,
      readBotState: () => Promise.resolve(w.retired ? 'retired' : 'active'),
      dispatch: dispatchUnderAdmission<never>(runAdmitted, (request) => {
        expect(request).toMatchObject({
          projectId: projectIdForBotId(BOT),
          worktreeId: BOT_PRIMARY_SCOPE_ID,
        });
        w.sends.push(request);
        const receipt = `${request.chatId}:${request.userMessageId}:accepted`;
        if (w.receipts.has(receipt)) return Promise.resolve('already_accepted');
        w.receipts.add(receipt);
        if (w.refuseAfterReceipt) {
          w.refuseAfterReceipt = false;
          return Promise.reject(new Error('Stopped before the provider'));
        }
        const take = (): 'dispatched' => {
          if (!w.persistLag)
            w.persisted.add(`${request.chatId}:${request.userMessageId}`);
          w.delivered.push(request.userMessageId);
          w.afterAccept();
          return 'dispatched';
        };
        if (fault === 'send' && w.faults-- > 0)
          return new Promise((resolve) => {
            w.releaseSend = (): void => resolve(take());
          });
        return Promise.resolve(take());
      }),
      hasPersistedMessage: (scope, chatId, userMessageId) => {
        expect(scope).toEqual({
          projectId: projectIdForBotId(BOT),
          worktreeId: BOT_PRIMARY_SCOPE_ID,
        });
        return Promise.resolve(w.persisted.has(`${chatId}:${userMessageId}`));
      },
      archiveWorkEntry: (options) => {
        const { admit, ...rest } = options;
        expect(rest).toEqual({
          workspaceId: APP_ADVISOR_PROJECT_ID,
          entryId: 'task-1',
          lockAfterArchive: true,
        });
        // Waiting on the drains and the lock, then admitting under them,
        // and again after the session teardown, before the telemetry drain.
        w.whileLocked();
        try {
          admit();
          w.duringDrains();
          admit();
        } catch {
          return Promise.reject(new Error('refused under the lock'));
        }
        w.archives += 1;
        const archivedAt = new Date().toISOString();
        w.container = { archivedAt, lockedAt: archivedAt };
        w.listed.delete('task-1');
        if (fault === 'archive' && w.faults-- > 0) {
          w.rowFails = true;
          return Promise.reject(new Error('lost'));
        }
        return Promise.resolve();
      },
      acceptanceWaitMs: 20,
    };
    return { w, deps };
  }

  const request = (
    handoffText = 'Handoff: finish the release notes.',
  ): LegacyTaskMigrationRequest => ({
    taskId: 'task-1',
    handoffText,
    bot: { name: 'Release', description: null, pins: [] },
  });
  const journalPath = (): string =>
    join(root, 'migrations', `${encodeURIComponent('task-1')}.json`);
  const readField = async (field: string): Promise<unknown> => {
    const parsed: unknown = JSON.parse(await readFile(journalPath(), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && field in parsed
      ? Object.entries(parsed).find(([key]) => key === field)?.[1]
      : undefined;
  };
  const readPhase = (): Promise<unknown> => readField('phase');

  it('Rule A: an unknown outcome at each step resumes to one Bot, one send and one archive', async () => {
    for (const fault of ['create', 'primary', 'send', 'archive'] as const) {
      const { w, deps } = world(fault);
      const migrate = createLegacyTaskMigration(deps);
      await expect(migrate(request())).resolves.toEqual({
        status: 'pending',
        step: fault,
      });
      if (fault !== 'archive')
        // A re-call (a second window's) waits on the same record.
        await expect(migrate(request('Other text'))).resolves.toMatchObject({
          status: 'pending',
        });
      if (fault === 'send') {
        // The late `dispatched` lands in the journal, so a restart trusts it.
        w.releaseSend();
        for (
          let i = 0;
          i < 100 && (await readField('dispatched')) === undefined;
          i += 1
        )
          await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // Rule D: the unreadable registry kept the journal; now it reads.
      w.rowFails = false;
      // A restart reloads the journal; the first call's text and key stay.
      const restarted = createLegacyTaskMigration(deps);
      await expect(restarted(request('Other text'))).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.bots.size).toBe(1);
      expect(w.delivered).toHaveLength(1);
      expect(new Set(w.sends.map((send) => send.userMessageId)).size).toBe(1);
      expect(w.sends.every((send) => send.text === request().handoffText)).toBe(
        true,
      );
      expect(w.archives).toBe(1);
      await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
    }
  });

  it('Rule A: a definite refusal before create clears the journal for a corrected form', async () => {
    const { w, deps } = world();
    deps.createBot = (): Promise<BotCreateResponse> =>
      Promise.resolve({ ok: false, reason: 'name_conflict' });
    const migrate = createLegacyTaskMigration(deps);
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'create',
      reason: 'name_conflict',
    });
    await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
    expect(w.sends).toHaveLength(0);
  });

  it('Rule U: a create whose outcome is unknown keeps its journal and key', async () => {
    const { w, deps } = world();
    const create = deps.createBot;
    const journalDir = deps.journalDir;
    const blocked = join(root, 'not-a-directory');
    await writeFile(blocked, '');
    let reply: 'commit' | 'storage_failed' | 'experiment_off' | 'ok' = 'commit';
    deps.createBot = async (fields): Promise<BotCreateResponse> => {
      // Labs goes off after admission: the registry refuses before its
      // receipt lookup, so the Bot may still exist under the key.
      if (reply === 'storage_failed' || reply === 'experiment_off')
        return { ok: false, reason: reply };
      const created = await create(fields);
      // Core commits the Bot, then the journal write of its id fails.
      if (reply === 'commit') deps.journalDir = (): string => blocked;
      return created;
    };
    const migrate = createLegacyTaskMigration(deps);
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'create',
    });
    deps.journalDir = journalDir;
    await expect(readField('botId')).resolves.toBeUndefined();
    // The retry's registry is unreadable: the Bot may exist, so keep the key.
    reply = 'storage_failed';
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'create',
    });
    await expect(readPhase()).resolves.toBe('creating');
    reply = 'experiment_off';
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'create',
    });
    await expect(readPhase()).resolves.toBe('creating');
    reply = 'ok';
    await expect(migrate(request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    expect(w.created).toBe(1);
    expect(w.bots.size).toBe(1);
  });

  it('Rule U: a task gone while archiving is done only with this archive’s locked container', async () => {
    const { w, deps } = world();
    // A Delete removes the task while the archive runs; its reply is lost.
    deps.archiveWorkEntry = (): Promise<unknown> => {
      w.listed.delete('task-1');
      w.rowFails = true;
      return Promise.reject(new Error('lost'));
    };
    const migrate = createLegacyTaskMigration(deps);
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'archive',
    });
    w.rowFails = false;
    const read = deps.readArchivedTask;
    deps.readArchivedTask = (): Promise<null> =>
      Promise.reject(new Error('unreadable'));
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'commit',
    });
    await expect(readPhase()).resolves.toBe('archiving');
    deps.readArchivedTask = read;
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'commit',
      reason: 'source_removed',
    });
    await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
    expect(w.archives).toBe(0);
  });

  it('Rule A′: only a provider-accepted dispatch, kept in the journal, lets the archive commit', async () => {
    const { w, deps } = world();
    w.refuseAfterReceipt = true;
    const migrate = createLegacyTaskMigration(deps);
    // The early receipt exists, but the send was refused: nothing archives.
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'send',
      reason: 'send_refused',
    });
    expect(w.receipts.size).toBe(1);
    expect(w.archives).toBe(0);
    expect(w.listed.has('task-1')).toBe(true);
    await expect(readPhase()).resolves.toBe('sending');
    // The retry's same id answers `already_accepted`, which proves nothing;
    // the handoff goes afresh and the task archives exactly once.
    w.busy = true;
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'commit',
      reason: 'task_busy',
    });
    const [first, replay, fresh] = w.sends;
    expect(replay?.userMessageId).toBe(first?.userMessageId);
    expect(w.delivered).toEqual([fresh?.userMessageId]);
    expect(w.archives).toBe(0);
    // The receipts leave main's bounded window; the journal still holds the
    // evidence, so the commit needs no send and no window.
    w.receipts.clear();
    w.busy = false;
    await expect(migrate(request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    expect(w.sends).toHaveLength(3);
    expect(w.archives).toBe(1);
    expect(w.bots.size).toBe(1);
  });

  it('Rule D: an unreadable registry is never an absence, and a missing one fails with the journal kept', async () => {
    const { w, deps } = world();
    w.rowFails = true;
    const migrate = createLegacyTaskMigration(deps);
    // Before anything exists: nothing is written.
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'admission',
    });
    await expect(readdir(join(root, 'migrations'))).rejects.toThrow();
    // Past the send: the journal survives, and no second Bot is made.
    w.rowFails = false;
    w.afterAccept = (): void => {
      w.busy = true;
    };
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'commit',
      reason: 'task_busy',
    });
    w.busy = false;
    w.rowFails = true;
    for (let call = 0; call < 2; call += 1)
      await expect(migrate(request())).resolves.toEqual({
        status: 'pending',
        step: 'commit',
      });
    await expect(readPhase()).resolves.toBe('accepted');
    w.rowFails = false;
    // A missing registry file at the commit is no archive: the PR's exit
    // table fails it as not listed, keeping the journal for a later call.
    w.registryMissing = true;
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'commit',
      reason: 'task_not_listed',
    });
    await expect(readPhase()).resolves.toBe('accepted');
    expect(w.archives).toBe(0);
    expect(w.bots.size).toBe(1);
    w.registryMissing = false;
    await expect(migrate(request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    expect(w.bots.size).toBe(1);
    expect(w.sends).toHaveLength(1);
    expect(w.archives).toBe(1);
  });

  it('Rule B: the archive is admitted and bound at the commit', async () => {
    for (const change of ['primary', 'busy'] as const) {
      const { w, deps } = world();
      w.afterAccept = (): void => {
        if (change === 'primary') w.primary = 'chat-p2';
        else w.busy = true;
      };
      const migrate = createLegacyTaskMigration(deps);
      // Rule J: once delivered, a handed-off Primary does not stop it.
      if (change === 'busy') {
        await expect(migrate(request())).resolves.toEqual({
          status: 'failed',
          step: 'commit',
          reason: 'task_busy',
        });
        expect(w.archives).toBe(0);
        expect(w.listed.has('task-1')).toBe(true);
        w.busy = false;
      }
      await expect(migrate(request())).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.archives).toBe(1);
    }
  });

  it('Rule B′/H: a change while the archive waits on its lock or drains stops it', async () => {
    for (const hook of ['whileLocked', 'duringDrains'] as const)
      for (const change of ['primary', 'labs'] as const) {
        const { w, deps } = world();
        w[hook] = (): void => {
          if (change === 'primary') w.primary = 'chat-p2';
          else w.botsOn = false;
        };
        const migrate = createLegacyTaskMigration(deps);
        // Rule J: once delivered, a handed-off Primary does not stop it.
        if (change === 'labs') {
          await expect(migrate(request())).resolves.toEqual({
            status: 'failed',
            step: 'commit',
            reason: 'experiment_off',
          });
          expect(w.archives).toBe(0);
          expect(w.listed.has('task-1')).toBe(true);
          await expect(readPhase()).resolves.toBe('accepted');
          w[hook] = (): void => undefined;
          w.botsOn = true;
        }
        await expect(migrate(request())).resolves.toEqual({
          status: 'done',
          botId: BOT,
        });
        expect(w.archives).toBe(1);
        expect(w.delivered).toHaveLength(1);
      }

    // The real archive re-checks admission before its first destructive step:
    // a refusal after the session teardown leaves the task listed, its
    // telemetry sync state undrained and no archive written (CAN-9530).
    const host = restart();
    await seedOrchestratorWork(host);
    const telemetry = jest.requireActual<typeof TelemetrySyncModule>(
      '../../services/telemetry-sync-service',
    );
    const drain = jest
      .spyOn(telemetry.getTelemetrySyncService(), 'drainWorktreeForDeletion')
      .mockResolvedValue(undefined);
    const { archiveWorkEntry } = jest.requireActual<
      typeof WorkEntryArchiveModule
    >('../../lib/work-entry-archive');
    // Listing caches the entries' summaries; warm it so only the archive's
    // own writes would show.
    await host.workEntries.listWorkEntries(APP_ADVISOR_PROJECT_ID);
    const before = await snapshotFiles();
    let admits = 0;
    await expect(
      archiveWorkEntry({
        workspaceId: APP_ADVISOR_PROJECT_ID,
        entryId: 'entry-recent',
        lockAfterArchive: true,
        admit: () => {
          admits += 1;
          if (admits === 2) throw new Error('refused after the teardown');
        },
      }),
    ).rejects.toThrow('refused after the teardown');
    expect(admits).toBe(2);
    expect(drain).not.toHaveBeenCalled();
    const entries = await host.workEntries.readWorkEntriesFileStrict(
      APP_ADVISOR_PROJECT_ID,
    );
    expect(entries.entries.map((entry) => entry.id)).toContain('entry-recent');
    expect(changedPaths(before, await snapshotFiles())).toEqual([]);
  });

  it('Rule B′/H: a throw from any archive guard with the task still listed is classified by the migration’s own admission (CAN-9618)', async () => {
    // The archive's own guards (its busy guard, identity checks, the capture)
    // can throw before or after `admit`; a throw from `whileLocked` stands in
    // for one that runs before it, so `admit` never sees the change.
    const rows: {
      change: (w: World) => void;
      first: LegacyTaskMigrationResult;
      phase: 'accepted' | 'archiving' | undefined;
    }[] = [
      {
        // The task becomes busy between early admission and the archive lock.
        change: (w) => {
          w.busy = true;
        },
        first: { status: 'failed', step: 'commit', reason: 'task_busy' },
        phase: 'accepted',
      },
      {
        // The person archives the new Bot at the same point (Rule J).
        change: (w) => {
          w.retired = true;
        },
        first: { status: 'failed', step: 'commit', reason: 'bot_inactive' },
        phase: undefined,
      },
      {
        // A non-admission failure, such as the capture, with admission clear.
        change: () => undefined,
        first: { status: 'failed', step: 'archive', reason: 'archive_failed' },
        phase: 'archiving',
      },
    ];
    for (const { change, first, phase } of rows) {
      const { w, deps } = world();
      w.whileLocked = (): void => {
        change(w);
        throw new Error('The archive guard refused.');
      };
      const migrate = createLegacyTaskMigration(deps);
      await expect(migrate(request())).resolves.toEqual(first);
      expect(w.archives).toBe(0);
      expect(w.listed.has('task-1')).toBe(true);
      if (phase === undefined) {
        // Terminal: no later call can progress; the journal is deleted.
        await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
        continue;
      }
      await expect(readPhase()).resolves.toBe(phase);
      w.whileLocked = (): void => undefined;
      w.busy = false;
      await expect(migrate(request())).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.created).toBe(1);
      expect(w.archives).toBe(1);
      expect(w.delivered).toHaveLength(1);
    }
  });

  it('Rule X: a failed archive keeps the listed task, and a stale capture keeps the original chats', async () => {
    const { w, deps } = world();
    const host = restart();
    await seedOrchestratorWork(host);
    await host.workEntries.createWorkEntry(APP_ADVISOR_PROJECT_ID, {
      id: 'task-1',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    const tabs = async (chatIds: string[]): Promise<void> => {
      await host.chatState.getChatStateService().replaceCompatibilityTabs(
        { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'task-1' },
        {
          version: 1,
          tabs: chatIds.map((id) =>
            createPersistedChatTab({ id, createdAt: at }),
          ),
          activeTabId: chatIds[0],
        },
        { changedTabIds: chatIds },
      );
    };
    await tabs(['chat-task']);
    const telemetry = jest
      .requireActual<
        typeof TelemetrySyncModule
      >('../../services/telemetry-sync-service')
      .getTelemetrySyncService();
    const flush = jest
      .spyOn(telemetry, 'flushWorktreeNow')
      .mockResolvedValue(undefined);
    // The drain drops the task's pending uploads and its sync-map slot.
    const drain = jest
      .spyOn(telemetry, 'drainWorktreeForDeletion')
      .mockResolvedValue(undefined);
    const archives = jest.requireActual<typeof ArchivedContainersModule>(
      '../../lib/archived-containers',
    );
    const listed = async (): Promise<boolean> =>
      (
        await host.workEntries.readWorkEntriesFileStrict(APP_ADVISOR_PROJECT_ID)
      ).entries.some((entry) => entry.id === 'task-1');
    deps.readTaskRowState = async (): Promise<'present' | 'absent'> =>
      (await listed()) ? 'present' : 'absent';
    deps.readArchivedTask = async (
      taskId,
    ): ReturnType<LegacyTaskMigrationDependencies['readArchivedTask']> =>
      (
        await archives.listArchivedContainerManifestsStrict(
          APP_ADVISOR_PROJECT_ID,
        )
      ).find((manifest) => manifest.id === taskId) ?? null;
    deps.archiveWorkEntry = jest.requireActual<typeof WorkEntryArchiveModule>(
      '../../lib/work-entry-archive',
    ).archiveWorkEntry;
    const capture = jest.requireActual<typeof ArchiveCaptureModule>(
      '../../lib/archived-container-capture',
    );
    const captureSpy = jest.spyOn(capture, 'captureWorkEntryArchivedContainer');
    const migrate = createLegacyTaskMigration(deps);

    // (a) A failed capture touches no telemetry (no flush, no drain): the
    // task stays listed with its pending uploads and sync-map slot.
    captureSpy.mockRejectedValueOnce(new Error('capture failed'));
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'archive',
      reason: 'archive_failed',
    });
    expect(flush).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
    expect(await listed()).toBe(true);

    // (b) Accepted window (CAN-9637, as on develop): the capture is published
    // and cleanup wipes the live chats, but the row removal fails, so the
    // task stays listed. The person starts a new chat there, and the retry's
    // capture conflicts with the published one. The archive must keep the
    // original chats; the migration stays resumable with one Bot.
    const removeRow = jest
      .spyOn(host.workEntries, 'removeWorkEntryRow')
      .mockRejectedValueOnce(new Error('row removal failed'));
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'archive',
      reason: 'archive_failed',
    });
    expect(removeRow).toHaveBeenCalledTimes(1);
    expect(await listed()).toBe(true);
    const archivedChatIds = async (): Promise<string[]> =>
      (
        await archives.readArchivedContainerChats(
          APP_ADVISOR_PROJECT_ID,
          'task-1',
        )
      ).tabs.map((tab) => tab.id);
    await expect(deps.readArchivedTask('task-1')).resolves.toMatchObject({
      chatCount: 1,
    });
    expect(await archivedChatIds()).toEqual(['chat-task']);
    await tabs(['chat-new']);
    for (let retry = 0; retry < 2; retry += 1) {
      const result = await migrate(request());
      expect(await archivedChatIds()).toEqual(['chat-task']);
      await expect(deps.readArchivedTask('task-1')).resolves.toMatchObject({
        chatCount: 1,
      });
      expect(result).toEqual({
        status: 'failed',
        step: 'archive',
        reason: 'archive_failed',
      });
    }
    expect(await listed()).toBe(true);
    expect(w.created).toBe(1);
    expect(w.delivered).toHaveLength(1);
  });

  it('Rule E: a send that starts no turn releases the Primary’s admission', async () => {
    const { w, deps } = world();
    w.refuseAfterReceipt = true;
    const migrate = createLegacyTaskMigration(deps);
    await expect(migrate(request())).resolves.toEqual({
      status: 'failed',
      step: 'send',
      reason: 'send_refused',
    });
    expect(w.owners.size).toBe(0);
    // The retry's replay answers `already_accepted` and starts no turn, so it
    // must release the chat for the Rule A′ resend under a fresh id.
    await expect(migrate(request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    const [first, replay, fresh] = w.sends;
    expect(replay?.userMessageId).toBe(first?.userMessageId);
    expect(w.delivered).toEqual([fresh?.userMessageId]);
    // Only the handoff's own turn holds the chat; once it ends, the person's
    // next message to the Primary is admitted.
    expect([...w.owners]).toEqual(['chat-p1']);
    w.owners.delete('chat-p1');
    await expect(
      deps.dispatch({
        projectId: projectIdForBotId(BOT),
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId: 'chat-p1',
        userMessageId: '00000000-0000-4000-8000-000000000001',
        text: 'Thanks, carry on.',
      }),
    ).resolves.toBe('dispatched');
  });

  it('Rule F: the archive commits only once the dispatched handoff reads back from the Primary', async () => {
    const { w, deps } = world();
    w.persistLag = true;
    const migrate = createLegacyTaskMigration(deps);
    await expect(migrate(request())).resolves.toEqual({
      status: 'pending',
      step: 'send',
    });
    expect(w.delivered).toHaveLength(1);
    expect(w.archives).toBe(0);
    expect(w.listed.has('task-1')).toBe(true);
    await expect(readPhase()).resolves.toBe('sending');
    // The message lands; a restart reads the history first and never resends.
    const [sent] = w.delivered;
    if (sent !== undefined) w.persisted.add(`chat-p1:${sent}`);
    await expect(createLegacyTaskMigration(deps)(request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    expect(w.sends).toHaveLength(1);
    expect(w.archives).toBe(1);
  });

  it('Rule W: every effect’s result is journaled before the next effect or before its in-memory copy is dropped', async () => {
    // create: the app exits while the instructions save, after the Bot exists.
    {
      const { w, deps } = world();
      w.instructionsFail = 1;
      const withText: LegacyTaskMigrationRequest = {
        ...request(),
        bot: { ...request().bot, instructions: 'Ship the release notes.' },
      };
      await expect(createLegacyTaskMigration(deps)(withText)).resolves.toEqual({
        status: 'pending',
        step: 'create',
      });
      expect(w.created).toBe(1);
      await expect(readField('botId')).resolves.toBe(BOT);
      // A restart after the create receipt is evicted: a replay of its key
      // would make a second Bot, so the journaled Bot gets its text instead.
      w.createReceipts.clear();
      await expect(createLegacyTaskMigration(deps)(withText)).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.created).toBe(1);
      expect(w.saved).toEqual([BOT]);
      expect(w.archives).toBe(1);
    }
    // late-write: the send is confirmed while the journal cannot be written.
    {
      const { w, deps } = world('send');
      const migrate = createLegacyTaskMigration(deps);
      await expect(migrate(request())).resolves.toEqual({
        status: 'pending',
        step: 'send',
      });
      const journalDir = deps.journalDir;
      const blocked = join(root, 'not-a-directory');
      await writeFile(blocked, '');
      deps.journalDir = (): string => blocked;
      w.releaseSend();
      for (let i = 0; i < 10; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(w.delivered).toHaveLength(1);
      deps.journalDir = journalDir;
      await expect(readField('dispatched')).resolves.toBeUndefined();
      // The same instance writes the kept outcome; nothing is sent again.
      await expect(migrate(request())).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.sends).toHaveLength(1);
      expect(new Set(w.sends.map((send) => send.userMessageId)).size).toBe(1);
      expect(w.delivered).toHaveLength(1);
    }
  });

  it('Rule V: a request the journal cannot reload is refused before anything is written', async () => {
    for (const refused of [
      { ...request(), handoffText: '' },
      { ...request(), handoffText: 'x'.repeat(200_001) },
      // An IPC payload can carry a key the strict create schema refuses.
      { ...request(), bot: Object.assign(request().bot, { owner: 'x' }) },
    ]) {
      const { w, deps } = world();
      await expect(createLegacyTaskMigration(deps)(refused)).resolves.toEqual({
        status: 'failed',
        step: 'admission',
        reason: 'invalid_request',
      });
      await expect(
        readdir(join(root, 'migrations')).catch(() => []),
      ).resolves.toEqual([]);
      expect(w.created).toBe(0);
      expect(w.sends).toHaveLength(0);
    }
  });

  it('Rule J: every exit leaves the journal resumable to one Bot, or deletes it with a named reason', async () => {
    const cases: {
      force: (w: World) => void;
      first: LegacyTaskMigrationResult;
      journal: 'kept' | 'rewound' | 'deleted';
      clear: (w: World) => void;
    }[] = [
      {
        // Transient: the commit is refused, then the person hands off the
        // new Bot's Primary; the delivered handoff stays in that Bot.
        force: (w) => {
          w.afterAccept = (): void => {
            w.busy = true;
          };
        },
        first: { status: 'failed', step: 'commit', reason: 'task_busy' },
        journal: 'kept',
        clear: (w) => {
          w.primary = 'chat-p2';
          w.busy = false;
        },
      },
      {
        // Rewind: handed off before delivery, it sends to the new Primary.
        force: (w) => {
          w.persistLag = true;
        },
        first: { status: 'pending', step: 'send' },
        journal: 'rewound',
        clear: (w) => {
          w.persistLag = false;
        },
      },
      {
        // Terminal: the person archived the new Bot; no call can progress.
        force: (w) => {
          w.afterAccept = (): void => {
            w.retired = true;
          };
        },
        first: { status: 'failed', step: 'commit', reason: 'bot_inactive' },
        journal: 'deleted',
        clear: () => undefined,
      },
    ];
    for (const { force, first, journal, clear } of cases) {
      const { w, deps } = world();
      force(w);
      const migrate = createLegacyTaskMigration(deps);
      await expect(migrate(request())).resolves.toEqual(first);
      if (journal === 'rewound') {
        w.primary = 'chat-p2';
        await expect(migrate(request())).resolves.toEqual(first);
        await expect(readPhase()).resolves.toBe('created');
        await expect(readField('dispatched')).resolves.toBeUndefined();
      }
      clear(w);
      if (journal === 'deleted') {
        await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
        expect(w.archives).toBe(0);
        expect(w.listed.has('task-1')).toBe(true);
        continue;
      }
      await expect(readPhase()).resolves.not.toBeUndefined();
      await expect(migrate(request())).resolves.toEqual({
        status: 'done',
        botId: BOT,
      });
      expect(w.created).toBe(1);
      expect(w.archives).toBe(1);
      expect(w.sends.at(-1)?.chatId).toBe(
        journal === 'rewound' ? 'chat-p2' : 'chat-p1',
      );
      await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
    }
  });

  it('Rule J: an archived Bot at the Primary step ends as bot_inactive even when provisioning refuses it', async () => {
    // A cold provisioning cache admits per Bot and refuses an archived one.
    for (const race of [false, true]) {
      const { w, deps } = world('primary');
      const migrate = createLegacyTaskMigration(deps);
      await expect(migrate(request())).resolves.toEqual({
        status: 'pending',
        step: 'primary',
      });
      await expect(readPhase()).resolves.toBe('created');
      let provisioned = 0;
      deps.ensurePrimary = (): Promise<void> => {
        provisioned += 1;
        if (race) w.retired = true;
        return w.retired
          ? Promise.reject(new Error('Bot was not found.'))
          : Promise.resolve();
      };
      if (!race) w.retired = true;
      await expect(migrate(request())).resolves.toEqual({
        status: 'failed',
        step: 'primary',
        reason: 'bot_inactive',
      });
      // Read before provisioning; re-read when an archive races it.
      expect(provisioned).toBe(race ? 1 : 0);
      await expect(readdir(join(root, 'migrations'))).resolves.toEqual([]);
      expect(w.sends).toEqual([]);
      expect(w.created).toBe(1);
      expect(w.listed.has('task-1')).toBe(true);
    }
  });

  it('Rule K: a reserved non-task slot is refused before anything is written', async () => {
    for (const taskId of [APP_ADVISOR_WORKTREE_ID, COWORK_HOME_WORKTREE_ID]) {
      const { w, deps } = world();
      // The slot can have a registry row of its own.
      w.listed.add(taskId);
      await expect(
        createLegacyTaskMigration(deps)({ ...request(), taskId }),
      ).resolves.toEqual({
        status: 'failed',
        step: 'admission',
        reason: 'not_a_task',
      });
      await expect(
        readdir(join(root, 'migrations')).catch(() => []),
      ).resolves.toEqual([]);
      expect(w.bots.size).toBe(0);
      expect(w.created).toBe(0);
      expect(w.sends).toHaveLength(0);
    }
  });

  it('Rule C: the handoff is a system send into the canonical Primary', async () => {
    const { w, deps } = world();
    await createLegacyTaskMigration(deps)(request());
    expect(w.sends).toHaveLength(1);
    const [sent] = w.sends;
    expect(sent?.userMessageId).toMatch(/^[0-9a-f-]{36}$/);
    expect({ ...sent, userMessageId: 'fixed' }).toEqual({
      projectId: projectIdForBotId(BOT),
      worktreeId: BOT_PRIMARY_SCOPE_ID,
      chatId: 'chat-p1',
      userMessageId: 'fixed',
      text: 'Handoff: finish the release notes.',
      initiationSource: 'automation',
    });
  });
  it("bots:migrate-legacy-task admits this computer's window with Bots on and returns the service result", async () => {
    const calls: LegacyTaskMigrationRequest[] = [];
    const results: LegacyTaskMigrationResult[] = [
      { status: 'done', botId: BOT },
      { status: 'failed', step: 'commit', reason: 'task_busy' },
      { status: 'pending', step: 'commit' },
      { status: 'failed', step: 'commit', reason: 'task_not_listed' },
      { status: 'failed', step: 'commit', reason: 'bot_inactive' },
      { status: 'failed', step: 'primary', reason: 'bot_inactive' },
      { status: 'failed', step: 'archive', reason: 'archive_failed' },
      { status: 'pending', step: 'archive' },
      { status: 'failed', step: 'admission', reason: 'invalid_request' },
    ];
    const ipc = { trusted: false, enabled: true };
    const handle = createLegacyTaskMigrationHandler({
      isTrustedSender: () => ipc.trusted,
      isEnabled: () => ipc.enabled,
      migrate: (call) => {
        calls.push(call);
        const next = results.shift();
        return next === undefined
          ? Promise.reject(new Error('no result'))
          : Promise.resolve(next);
      },
    });
    const event = {} as unknown as IpcMainInvokeEvent;
    await expect(handle(event, request())).rejects.toThrow();
    ipc.trusted = true;
    for (const bad of [
      { ...request(), taskId: '../task-1' },
      { ...request(), handoffText: '' },
      { ...request(), bot: { ...request().bot, idempotencyKey: 'key-12345' } },
      { ...request(), extra: true },
    ])
      await expect(handle(event, bad)).rejects.toThrow(
        'Invalid migrate request.',
      );
    ipc.enabled = false;
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'admission',
      reason: 'experiment_off',
    });
    expect(calls).toHaveLength(0);
    ipc.enabled = true;
    await expect(handle(event, request())).resolves.toEqual({
      status: 'done',
      botId: BOT,
    });
    expect(calls).toEqual([request()]);
    // The service's commit step is the dialog's `accept`.
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'accept',
      reason: 'task_busy',
    });
    await expect(handle(event, request())).resolves.toEqual({
      status: 'pending',
      step: 'accept',
    });
    // Slice 1b's commit and archive exits reach the dialog with their reason.
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'accept',
      reason: 'task_not_listed',
    });
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'accept',
      reason: 'bot_inactive',
    });
    // Rule J: a Bot archived at the Primary step (CAN-9618).
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'primary',
      reason: 'bot_inactive',
    });
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'archive',
      reason: 'archive_failed',
    });
    await expect(handle(event, request())).resolves.toEqual({
      status: 'pending',
      step: 'archive',
    });
    // A request the service's journal cannot reload reaches the dialog as is.
    await expect(handle(event, request())).resolves.toEqual({
      status: 'failed',
      step: 'admission',
      reason: 'invalid_request',
    });
  });
});

interface ChatAddress {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface WatcherHost {
  host: Host;
  watchers: ReturnType<typeof WatchersModule.getAppAdvisorWatcherService>;
  delivered: WatcherChatDelivery[];
}

/**
 * CAN-9532: a custom Bot's chats arm the same pipeline, hook, automation-run,
 * wakeup and command watchers as the Orchestrator's, through the real watcher
 * service and Bot registry over this disposable data directory. Each watcher
 * wakes the chat that armed it, and only while its Bot is live and Bots are
 * on. Two stubs stand in for state these watchers only read: the automation
 * list, and org-project provenance of the watched worktree (off). The
 * setup_watchers, schedule_wakeup and watch_command tools arm through these
 * same service calls.
 */
describe("A custom Bot's chat wakes on its watchers (CAN-9532)", () => {
  const stops: Array<() => Promise<void>> = [];

  // Stop each watcher service as main does at quit: shutdown, then drain its
  // scheduler and write queue before the data directory is removed.
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    automationHistory.clear();
    jest.restoreAllMocks();
    jest.dontMock('../../services/background-execution-context');
    jest.dontMock('../../automations/service');
  });

  /**
   * Run once each, in order, by the next chat sends, before the chat takes
   * the message: a hook that throws fails that send as production would.
   */
  const beforeSends: Array<(delivery: WatcherChatDelivery) => Promise<void>> =
    [];

  /** The delivery module the watcher service loaded. */
  const chatDelivery = (): typeof WatcherChatDeliveryModule =>
    jest.requireActual<typeof WatcherChatDeliveryModule>(
      '../../services/watcher-chat-delivery',
    );

  /**
   * CAN-9572: each automation's run history, as its archive answers a
   * history read; an Error fails that automation's read.
   */
  const automationHistory = new Map<string, object[] | Error>();

  function watcherHost(): WatcherHost {
    beforeSends.length = 0;
    jest.doMock('../../services/background-execution-context', () => ({
      ...jest.requireActual<object>(
        '../../services/background-execution-context',
      ),
      backgroundExecutionContextEnabled: (): boolean => false,
    }));
    jest.doMock('../../automations/service', () => ({
      getAutomationsService: (): object => ({
        list: () =>
          Promise.resolve({
            activities: AUTOMATION_IDS.map((id) => ({ id, name: id })),
          }),
        findActivityForBackgroundAuthorization: (id: string) =>
          Promise.resolve(
            AUTOMATION_IDS.includes(id) ? { id, name: id } : undefined,
          ),
        listRuns: ({ activityId }: { activityId: string }) => {
          const runs = automationHistory.get(activityId) ?? [];
          return runs instanceof Error
            ? Promise.reject(runs)
            : Promise.resolve({ runs, nextCursor: null });
        },
      }),
    }));
    const host = restart();
    const delivered: WatcherChatDelivery[] = [];
    const watchers = jest
      .requireActual<typeof WatchersModule>('../../app-advisor/watchers')
      .getAppAdvisorWatcherService();
    watchers.configure(
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
        sendAppAdvisorWindowCommand: () => undefined,
        sendChatWindowCommand: () => false,
        // As production delivers: a Bot's terminal-backed chat can't take
        // the message (`deliverWithinScope` answers parent_gone, which
        // `deliverWatcherMessageToChat` throws typed).
        deliverWatcherMessage: async (delivery) => {
          await beforeSends.shift()?.(delivery);
          const tab = (
            await jest
              .requireActual<
                typeof ChatTabsReaderModule
              >('../../lib/chat-tabs-reader')
              .readChatTabsFile(delivery.projectId, delivery.worktreeId)
          ).tabs.find((candidate) => candidate.id === delivery.chatId);
          if (
            tab &&
            isBotProjectId(delivery.projectId) &&
            chatDelivery().isTerminalBackedClaudeTab(tab)
          )
            throw new (chatDelivery().WatcherDestinationUnavailableError)();
          delivered.push(delivery);
          return 'submitted';
        },
      },
      { deferStartupRecovery: true },
    );
    stops.push(async () => {
      watchers.shutdown();
      await watchers.drain();
    });
    return { host, watchers, delivered };
  }

  async function createBot(
    host: Host,
    name: string,
  ): Promise<{ botId: BotId; primary: ChatAddress }> {
    const store = host.registry.getBotRegistryStore();
    await store.load();
    const created = await store.create({
      name,
      description: null,
      glyph: { kind: 'default' },
      pins: [],
      showInSidebar: true,
      pinnedToTop: false,
    });
    const botId = created.botId;
    await host.provisioning.ensureBotPrimaryReady(
      botId,
      host.admission.captureLocalBotEffectAdmission(botId),
    );
    const record = store.snapshot().find((bot) => bot.botId === botId);
    return {
      botId,
      primary: {
        projectId: projectIdForBotId(botId),
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId: record?.primaryChatId ?? '',
      },
    };
  }

  async function createTaskChat(
    host: Host,
    projectId: string,
    interfaceMode?: 'claude-code',
  ): Promise<ChatAddress> {
    const createdAt = new Date().toISOString();
    await host.workEntries.createWorkEntry(projectId, {
      id: 'task-1',
      createdAt,
    });
    const chatId = 'task-1-chat';
    await host.chatState.getChatStateService().replaceCompatibilityTabs(
      { projectId, worktreeId: 'task-1' },
      {
        version: 1,
        tabs: [
          createPersistedChatTab({
            id: chatId,
            createdAt,
            ...(interfaceMode ? { interfaceMode } : {}),
          }),
        ],
        activeTabId: chatId,
      },
      { changedTabIds: [chatId] },
    );
    return { projectId, worktreeId: 'task-1', chatId };
  }

  /** Turns on the Claude terminal interface, as its feature flag does. */
  function enableTerminalChats(): void {
    jest
      .spyOn(
        jest.requireActual<typeof ClaudeTuiChatsModule>(
          '../../lib/claude-tui-chats',
        ),
        'getEffectiveClaudeChatInterfaceMode',
      )
      .mockImplementation((mode) => mode ?? 'canopy');
  }

  interface StoredRow {
    id: string;
    status: string;
    trigger: string;
    destination: { projectId: string; chatId?: string };
    pendingLocalDelivery?: { deliveryId: string };
    deliveryError?: string;
    runtimeState?: {
      pendingDelivery?: unknown;
      running?: boolean;
      attempts?: number;
    };
  }

  /** The stored watcher rows, with their delivery state. */
  async function storedRows(
    watchers: WatcherHost['watchers'],
  ): Promise<StoredRow[]> {
    return (
      await (
        watchers as unknown as {
          readFile: () => Promise<{ watchers: StoredRow[] }>;
        }
      ).readFile()
    ).watchers;
  }

  /**
   * Runs `after` once a watcher write publishes a row with a pending
   * delivery: a firing row's, or with `scheduled`, a due wakeup's or
   * command's committed scheduler event.
   */
  function afterFiringPublishes(
    watchers: WatcherHost['watchers'],
    after: () => void,
    scheduled = false,
  ): void {
    const service = watchers as unknown as {
      writeStoreCopy: (
        file: { watchers: StoredRow[] },
        ...rest: unknown[]
      ) => Promise<void>;
    };
    const publish = service.writeStoreCopy.bind(watchers);
    let done = false;
    jest
      .spyOn(service, 'writeStoreCopy')
      .mockImplementation(async (file, ...rest) => {
        await publish(file, ...rest);
        if (
          !done &&
          file.watchers.some((row) =>
            scheduled
              ? row.runtimeState?.pendingDelivery
              : row.pendingLocalDelivery,
          )
        ) {
          done = true;
          after();
        }
      });
  }

  /** Runs `before` as the delivery after a consuming send is recorded. */
  function beforeDeliveryIsRecorded(
    watchers: WatcherHost['watchers'],
    before: () => void,
  ): void {
    const service = watchers as unknown as {
      markDelivered: (id: string) => Promise<void>;
    };
    const record = service.markDelivered.bind(watchers);
    jest
      .spyOn(service, 'markDelivered')
      .mockImplementationOnce((id: string) => {
        before();
        return record(id);
      });
  }

  const watchedWorktree = { projectId: 'project-1', worktreeId: 'worktree-1' };

  function pipelineWatcher(pipelineId: string): SetupAppAdvisorWatchersInput {
    return {
      watchers: [
        {
          trigger: 'worktree_pipeline_completion',
          target: { kind: 'worktree_pipeline', ...watchedWorktree, pipelineId },
          label: 'Pipeline',
        },
      ],
    };
  }

  const automationWatcher = {
    trigger: 'automation_run',
    target: { kind: 'automation', automationId: 'automation-1' },
    label: 'Automation',
  } as const;

  const AUTOMATION_IDS = [
    'automation-1',
    'automation-2',
    'automation-broken',
    'automation-archived',
    'automation-deleted',
    'automation-paused',
    'automation-gone',
  ];

  /** SetupWatchers' (and an inline automation.run_now's) automation watcher. */
  function watchAutomation(automationId: string): SetupAppAdvisorWatchersInput {
    return {
      watchers: [
        {
          trigger: 'automation_run',
          target: { kind: 'automation', automationId },
          label: 'Automation',
        },
      ],
    };
  }

  /** A finished automation run, as its live event reports it. */
  function automationFinished(
    automationId: string,
  ): WatchersModule.AppAdvisorAutomationRunEvent {
    return {
      kind: 'automation_run',
      activityId: automationId,
      activityName: automationId,
      runId: `run-${automationId}`,
      manual: true,
      status: 'failure',
      message: 'The automation failed.',
      completedAt: new Date(Date.now() + 1000).toISOString(),
    };
  }

  /** The same run as the archive keeps it, for a history read. */
  function archivedRun(automationId: string): object {
    const event = automationFinished(automationId);
    return {
      id: event.runId,
      activityId: automationId,
      activityName: automationId,
      status: event.status,
      manual: event.manual,
      error: event.message,
      completedAt: event.completedAt,
    };
  }

  /** A pipeline run's terminal event: only the fields watchers read. */
  function pipelineFinished(pipelineId: string): ExecutionEvent {
    const event = {
      type: 'execution.completed',
      executionId: `run-${pipelineId}`,
      state: {
        id: `run-${pipelineId}`,
        pipeline_id: pipelineId,
        pipeline_snapshot: { name: 'Pipeline' },
        status: 'success',
        project_id: watchedWorktree.projectId,
        worktree_id: watchedWorktree.worktreeId,
        jobs: {},
      },
    };
    return event as unknown as ExecutionEvent;
  }

  async function settled(
    check: () => boolean | Promise<boolean>,
    timeoutMs = 10_000,
  ): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!(await check()) && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
  }

  /** Lets the scheduler see a 60-second wakeup as due. */
  function skipAMinute(): void {
    const now = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 61_000);
  }

  const wakeup = {
    kind: 'scheduled_wakeup',
    delaySeconds: 60,
    scheduledFor: '',
  } as const;

  const COMMAND_OUTPUT = 'can-9532-ran';

  /**
   * A command watcher armed the way the watch_command tool arms it: a
   * disposable worktree of a regular project is the execution scope, and
   * its checkout is the command's cwd.
   */
  async function commandWatcher(
    watchers: WatcherHost['watchers'],
    destination: ChatAddress,
    toolUseId: string,
    run: { command: string; intervalSeconds: number; maxAttempts: number } = {
      // The output differs from the command text, so only a run prints it.
      command: "printf 'can-9532-%s\\n' ran",
      intervalSeconds: 5,
      maxAttempts: 1,
    },
  ): Promise<{ id: string }> {
    const scope = {
      projectId: watchedWorktree.projectId,
      worktreeId: '5d0c4c1e-7d55-4c39-9c2e-95329532c0de',
    };
    // Seeded as the worktree list file; its writer is the core daemon.
    const list = jest
      .requireActual<typeof PathsModule>('../../lib/paths')
      .w5RecordReadPaths.worktrees(scope.projectId);
    await mkdir(dirname(list), { recursive: true });
    await writeFile(
      list,
      JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid: scope.worktreeId,
            displayName: 'command-worktree',
            branchName: 'command-worktree',
            // Fixed, so arming a second command keeps the first one's scope.
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );
    const cwd = jest
      .requireActual<typeof ResolveWorktreeModule>('../../lib/resolve-worktree')
      .resolveWorktreeCwd(scope.projectId, scope.worktreeId);
    await mkdir(cwd, { recursive: true });
    return watchers.createLocalWatcher(
      { kind: 'command_watch', ...run, cwd },
      destination,
      toolUseId,
      undefined,
      await watchers.captureLocalExecutionScope(scope),
    );
  }

  /**
   * Runs `revoke` once the next watcher write has staged its rows, just
   * before it publishes them.
   */
  function revokeBeforePublish(
    watchers: WatcherHost['watchers'],
    revoke: () => Promise<void>,
  ): void {
    const service = watchers as unknown as {
      writeStoreCopy: (...args: unknown[]) => Promise<void>;
    };
    const publish = service.writeStoreCopy.bind(watchers);
    jest
      .spyOn(service, 'writeStoreCopy')
      .mockImplementationOnce(async (...args) => {
        await revoke();
        return publish(...args);
      });
  }

  /**
   * Runs `revoke` once arming has passed its preflight, just before its
   * mutation (the commit write) starts.
   */
  function revokeBeforeArmingCommits(
    watchers: WatcherHost['watchers'],
    revoke: () => Promise<void>,
  ): void {
    const service = watchers as unknown as {
      enqueueMutation: (...args: unknown[]) => Promise<unknown>;
    };
    const enqueue = service.enqueueMutation.bind(watchers);
    jest
      .spyOn(service, 'enqueueMutation')
      .mockImplementationOnce(async (...args) => {
        await revoke();
        return enqueue(...args);
      });
  }

  const CHAT_GONE =
    'Bot chat unavailable: the chat this watcher wakes was deleted or archived.';

  const CHAT_UNREADABLE =
    "Bot chat unavailable: the chat this watcher wakes couldn't be read.";

  const TERMINAL_CHAT =
    "Bot chat unavailable: the chat this watcher wakes uses the terminal interface, which can't receive watcher messages.";

  const COMPLETED: ReadonlySet<string> = new Set(['fired', 'delivery_failed']);

  /** The rows of `chat`, as [trigger, status, error] once each has ended. */
  async function endedRows(
    watchers: WatcherHost['watchers'],
    projectId: string,
  ): Promise<string[][]> {
    return (await storedRows(watchers))
      .filter((row) => row.destination.projectId === projectId)
      .map((row) => {
        expect(row.pendingLocalDelivery).toBeUndefined();
        // CAN-9632: an ended wakeup or command keeps no scheduler event.
        expect(row.runtimeState?.pendingDelivery).toBeUndefined();
        expect(row.runtimeState?.running).toBeFalsy();
        return [row.trigger, row.status, row.deliveryError ?? ''];
      });
  }

  const BOT_UNAVAILABLE =
    'Bot unavailable: Bots is off, the Bot was archived or deleted, or the account changed.';

  const BOT_FOLDER_COMMAND_REFUSAL =
    "A command watcher can't run in a custom Bot's own folder. Select a project worktree, then watch the command.";

  /** A command a delegate's WatchCommand arms: no execution scope. */
  const unscopedCommand = {
    kind: 'command_watch',
    command: "printf 'can-9532-%s\\n' ran",
    cwd: tmpdir(),
    intervalSeconds: 5,
    maxAttempts: 1,
  } as const;

  /** The Orchestrator's Primary chat. */
  async function orchestratorPrimary(host: Host): Promise<ChatAddress> {
    await ensure(host);
    return {
      ...HOME,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
      chatId: (await defaultRecord(host))?.primaryChatId ?? '',
    };
  }

  it("delivers pipeline, hook, automation-run, wakeup and command watchers into the Bot chat that armed them, and runs the Orchestrator's wakeups, commands and automation-run watchers as before", async () => {
    gate.enabled = true;
    const { host, watchers, delivered } = watcherHost();
    const bot = await createBot(host, 'Delivery');
    const task = await createTaskChat(host, bot.primary.projectId);

    // Inline pipeline watchers and SetupWatchers both arm through `setup`.
    for (const [destination, pipelineId] of [
      [bot.primary, 'primary-pipeline'],
      [task, 'task-pipeline'],
    ] as const) {
      expect(
        await watchers.setup(pipelineWatcher(pipelineId), destination, {
          toolUseId: `arm-${pipelineId}`,
        }),
      ).toMatchObject({ ok: true });
    }
    expect(
      await watchers.setup(
        {
          watchers: [
            {
              trigger: 'worktree_hook_triggered',
              target: {
                kind: 'worktree_hook',
                ...watchedWorktree,
                triggerName: 'pr:create',
              },
              label: 'Hook',
            },
          ],
        },
        bot.primary,
        { toolUseId: 'arm-hook' },
      ),
    ).toMatchObject({ ok: true });

    // CAN-9572: automation-run watchers arm from a Bot chat too. The broken
    // Bot's is armed first, so its failed history read comes first.
    const broken = await createBot(host, 'Broken history');
    for (const [destination, automationId] of [
      [broken.primary, 'automation-broken'],
      [bot.primary, 'automation-1'],
    ] as const)
      expect(
        await watchers.setup(watchAutomation(automationId), destination, {
          toolUseId: `arm-${automationId}`,
        }),
      ).toMatchObject({ ok: true });
    // An inline automation.run_now watcher passes the run's preflight, then
    // arms through the same setup() call with the inline watcher's shape.
    const inlinePort = jest.requireActual<typeof DesktopWatcherPortModule>(
      '../../agent-actions/desktop-watcher-port',
    );
    expect(
      await inlinePort.automationWatcherRefusal('automation-2', task),
    ).toBeUndefined();
    expect(
      await watchers.setup(
        {
          watchers: [
            {
              trigger: 'automation_run',
              target: { kind: 'automation', automationId: 'automation-2' },
              followUpInstruction: 'Report the run.',
            },
          ],
        },
        task,
        { toolUseId: 'run-now-automation-2' },
      ),
    ).toMatchObject({ ok: true });

    // ScheduleWakeup and WatchCommand from a Bot chat (CAN-9632): the
    // App Advisor runtime's tools arm through createLocalWatcher, a regular
    // chat's and a managed delegate's through the watcher port.
    await watchers.createLocalWatcher(wakeup, bot.primary, 'arm-wakeup');
    // As the watch_command tool arms it after approval: the selected
    // worktree is the execution scope and its checkout the cwd.
    const command = await commandWatcher(watchers, task, 'arm-command');
    // The watcher port's createLocalWatcherFor serves
    // core.initiatedWork.watcher.create (core-watcher-adapter.ts).
    const port = jest.requireActual<typeof DesktopWatcherPortModule>(
      '../../agent-actions/desktop-watcher-port',
    );
    const armed = async (
      result: Promise<{ text: string; isError?: boolean }>,
    ): Promise<unknown> => JSON.parse((await result).text);
    expect(
      await armed(
        port.createLocalWatcherFor(wakeup, task, {
          toolUseId: 'arm-port-wakeup',
        }),
      ),
    ).toMatchObject({ ok: true });
    // A managed delegate inside a Bot is no watcher recipient, as for every
    // other watcher; its command has no execution scope, so it would also
    // run in the Bot's own folder. Neither arms.
    const delegate = { ...task, delegationId: 'delegation-1' };
    expect(
      await port.createLocalWatcherFor(wakeup, delegate, {
        toolUseId: 'arm-delegate-wakeup',
      }),
    ).toEqual({ text: 'Watcher recipient is unavailable.', isError: true });
    expect(
      await port.createLocalWatcherFor(unscopedCommand, delegate, {
        toolUseId: 'arm-delegate-command',
      }),
    ).toEqual({ text: BOT_FOLDER_COMMAND_REFUSAL, isError: true });
    expect(
      (await storedRows(watchers))
        .filter((row) => row.trigger !== 'worktree_pipeline_completion')
        .map((row) => [row.trigger, row.destination.chatId])
        .sort(),
    ).toEqual(
      [
        ['automation_run', broken.primary.chatId],
        ['automation_run', bot.primary.chatId],
        ['automation_run', task.chatId],
        ['command_watch_resolved', task.chatId],
        ['scheduled_wakeup', bot.primary.chatId],
        ['scheduled_wakeup', task.chatId],
        ['worktree_hook_triggered', bot.primary.chatId],
      ].sort(),
    );

    // The Orchestrator's wakeups, commands and automation watchers still arm
    // and run.
    const orchestrator = await orchestratorPrimary(host);
    expect(
      await watchers.setup(watchAutomation('automation-1'), orchestrator, {
        toolUseId: 'arm-orchestrator-automation',
      }),
    ).toMatchObject({ ok: true });
    await watchers.createLocalWatcher(
      wakeup,
      orchestrator,
      'arm-orchestrator-wakeup',
    );
    const orchestratorCommand = await commandWatcher(
      watchers,
      orchestrator,
      'arm-orchestrator-command',
    );

    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('primary-pipeline'),
    );
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('task-pipeline'),
    );
    await watchers.handleHookTriggeredEvent({
      ...watchedWorktree,
      triggerName: 'pr:create',
      configured: true,
      paused: false,
      variables: {},
      triggeredAt: new Date().toISOString(),
    });
    // The run-now run ends live; automation-1's run ended while the app was
    // closed, and startup reads it from history, past the broken Bot's
    // failed read.
    await watchers.handleAutomationRunEvent(automationFinished('automation-2'));
    automationHistory.set(
      'automation-broken',
      new Error('Archive unreadable.'),
    );
    automationHistory.set('automation-1', [archivedRun('automation-1')]);
    skipAMinute();
    await watchers.reconcileAtStartup();
    await settled(() => delivered.length >= 11);

    const into = (address: ChatAddress): number =>
      delivered.filter(
        (delivery) =>
          delivery.projectId === address.projectId &&
          delivery.worktreeId === address.worktreeId &&
          delivery.chatId === address.chatId,
      ).length;
    // Pipeline, hook, wakeup and automation in the Bot's Primary; pipeline,
    // command, the port's wakeup and the run-now automation in its Task
    // chat; wakeup, command and automation in the Orchestrator; nothing
    // anywhere else.
    expect(into(bot.primary)).toBe(4);
    expect(into(task)).toBe(4);
    expect(into(orchestrator)).toBe(3);
    expect(into(broken.primary)).toBe(0);
    expect(delivered).toHaveLength(11);
    const automationRuns = delivered
      .filter((delivery) =>
        delivery.hiddenContextText?.includes('"kind": "automation_run"'),
      )
      .map((delivery) => [
        delivery.chatId,
        /"activityId": "([^"]+)"/.exec(delivery.hiddenContextText ?? '')?.[1],
      ]);
    expect(automationRuns.sort()).toEqual(
      [
        [bot.primary.chatId, 'automation-1'],
        [task.chatId, 'automation-2'],
        [orchestrator.chatId, 'automation-1'],
      ].sort(),
    );
    // Each command ran in the worktree, succeeded, and its output woke the
    // chat that armed it: the Bot's Task chat and the Orchestrator's.
    for (const [id, chat] of [
      [command.id, task],
      [orchestratorCommand.id, orchestrator],
    ] as const) {
      const commandDeliveries = delivered.filter(
        (delivery) => delivery.watcherId === id,
      );
      expect(commandDeliveries).toHaveLength(1);
      expect(commandDeliveries[0]).toMatchObject(chat);
      expect(commandDeliveries[0]?.hiddenContextText).toContain(COMMAND_OUTPUT);
      expect(commandDeliveries[0]?.hiddenContextText).toMatch(
        /"outcome": "success"/,
      );
    }
  });

  it('reports no watcher a Bot lost between arming and publishing it', async () => {
    gate.enabled = true;
    const { host, watchers, delivered } = watcherHost();
    const store = host.registry.getBotRegistryStore();
    const archived = await createBot(host, 'Archived while arming');
    const paused = await createBot(host, 'Paused while arming');

    // SetupWatchers and an inline pipeline.run watcher share setup().
    revokeBeforePublish(watchers, async () => {
      await store.setArchiveState(archived.botId, 'active', 'archiving');
      await store.setArchiveState(archived.botId, 'archiving', 'archived');
    });
    expect(
      await watchers.setup(pipelineWatcher('lost-pipeline'), archived.primary, {
        toolUseId: 'arm-lost-pipeline',
      }),
    ).toMatchObject({ ok: false, rejectedIndex: 0 });

    revokeBeforePublish(watchers, () => {
      gate.enabled = false;
      return Promise.resolve();
    });
    expect(
      await watchers.setup(pipelineWatcher('paused-pipeline'), paused.primary, {
        toolUseId: 'arm-paused-pipeline',
      }),
    ).toMatchObject({ ok: false, rejectedIndex: 0 });
    // ScheduleWakeup arms through createLocalWatcher (CAN-9632).
    gate.enabled = true;
    revokeBeforePublish(watchers, () => {
      gate.enabled = false;
      return Promise.resolve();
    });
    await expect(
      watchers.createLocalWatcher(wakeup, paused.primary, 'arm-lost-wakeup'),
    ).rejects.toThrow('Chat watcher access is unavailable.');

    // A Task chat deleted after arming's preflight is refused at its commit
    // write, and nothing is reported armed.
    gate.enabled = true;
    const live = await createBot(host, 'Chat gone while arming');
    const task = await createTaskChat(host, live.primary.projectId);
    const removeTask = (): Promise<void> =>
      host.workEntries.removeWorkEntryRow(task.projectId, task.worktreeId);
    const restoreTask = (): Promise<unknown> =>
      host.workEntries.createWorkEntry(task.projectId, {
        id: task.worktreeId,
        createdAt: new Date().toISOString(),
      });
    revokeBeforeArmingCommits(watchers, removeTask);
    expect(
      await watchers.setup(pipelineWatcher('gone-pipeline'), task, {
        toolUseId: 'arm-gone-pipeline',
      }),
    ).toMatchObject({ ok: false, rejectedIndex: 0 });
    await restoreTask();
    revokeBeforeArmingCommits(watchers, removeTask);
    await expect(
      watchers.createLocalWatcher(wakeup, task, 'arm-gone-wakeup'),
    ).rejects.toThrow(/deleted or archived/);

    // CAN-9572: an automation-run watcher is refused the same way: for an
    // archived Bot or a deleted chat at arming, and for a chat deleted
    // between preflight and the commit write.
    for (const destination of [archived.primary, task])
      expect(
        await watchers
          .setup(watchAutomation('automation-gone'), destination, {
            toolUseId: 'arm-gone-automation',
          })
          .catch(() => ({ ok: false })),
      ).toMatchObject({ ok: false });
    const late = await createBot(host, 'Automation chat gone while arming');
    const lateTask = await createTaskChat(host, late.primary.projectId);
    revokeBeforeArmingCommits(watchers, () =>
      host.workEntries.removeWorkEntryRow(
        lateTask.projectId,
        lateTask.worktreeId,
      ),
    );
    expect(
      await watchers.setup(watchAutomation('automation-gone'), lateTask, {
        toolUseId: 'arm-late-automation',
      }),
    ).toMatchObject({ ok: false, rejectedIndex: 0 });

    expect(await watchers.list()).toEqual([]);
    expect(await storedRows(watchers)).toEqual([]);

    // CAN-9632: a Task chat archived while the wakeup's row is being
    // written: arming reports it as not armed, and the written row ends
    // through the one terminal transition, so nothing fires it.
    await restoreTask();
    revokeBeforePublish(watchers, removeTask);
    await expect(
      watchers.createLocalWatcher(wakeup, task, 'arm-archived-wakeup'),
    ).rejects.toThrow(/deleted or archived/);
    expect(await watchers.list()).toEqual([]);
    expect(await endedRows(watchers, task.projectId)).toEqual([
      ['scheduled_wakeup', 'delivery_failed', CHAT_GONE],
    ]);

    // CAN-9632: the chat read after the wakeup's row is written fails.
    // Arming reports the failure and the written row ends (fail closed), so
    // no scheduler step runs or delivers it.
    await restoreTask();
    const reader = jest.requireActual<typeof ChatTabsReaderModule>(
      '../../lib/chat-tabs-reader',
    );
    const service = watchers as unknown as {
      writeStoreCopy: (...args: unknown[]) => Promise<void>;
    };
    const publish = service.writeStoreCopy.bind(watchers);
    jest
      .spyOn(service, 'writeStoreCopy')
      .mockImplementationOnce(async (...args) => {
        await publish(...args);
        jest
          .spyOn(reader, 'readChatTabsFile')
          .mockRejectedValueOnce(new Error('The chat store is unreadable.'));
      });
    await expect(
      watchers.createLocalWatcher(wakeup, task, 'arm-unreadable-wakeup'),
    ).rejects.toThrow('The chat store is unreadable.');
    jest.restoreAllMocks();
    skipAMinute();
    await watchers.reconcileAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(delivered).toEqual([]);
    expect(await watchers.list()).toEqual([]);
    expect(await endedRows(watchers, task.projectId)).toEqual([
      ['scheduled_wakeup', 'delivery_failed', CHAT_GONE],
      ['scheduled_wakeup', 'delivery_failed', CHAT_UNREADABLE],
    ]);
  });

  it('ends each pipeline and automation-run watcher refused at fire (its Bot archived or deleted, or Bots turned off, before the run ended), publication or delivery time with the reason, records one refused after its send as fired, and sends nothing more once Bots are back on or after a restart', async () => {
    gate.enabled = true;
    const first = watcherHost();
    const { host, watchers } = first;
    const store = host.registry.getBotRegistryStore();
    const archived = await createBot(host, 'Archived');
    const deleted = await createBot(host, 'Deleted');
    const paused = await createBot(host, 'Paused');
    const saved = await createBot(host, 'Saved');
    const staged = await createBot(host, 'Staged');
    const sent = await createBot(host, 'Sent');
    for (const [bot, pipelineId] of [
      [archived, 'archived-pipeline'],
      [deleted, 'deleted-pipeline'],
      [paused, 'paused-pipeline'],
      [saved, 'saved-pipeline'],
      [staged, 'staged-pipeline'],
      [sent, 'sent-pipeline'],
    ] as const)
      expect(
        await watchers.setup(pipelineWatcher(pipelineId), bot.primary, {
          toolUseId: `arm-${pipelineId}`,
        }),
      ).toMatchObject({ ok: true });
    // CAN-9632: wakeups, one refused at fire, one at delivery.
    for (const bot of [archived, paused])
      await watchers.createLocalWatcher(
        wakeup,
        bot.primary,
        `arm-${bot.botId}-wakeup`,
      );
    // CAN-9572: automation-run watchers of the Bots refused at fire.
    for (const [bot, automationId] of [
      [archived, 'automation-archived'],
      [deleted, 'automation-deleted'],
      [paused, 'automation-paused'],
    ] as const)
      expect(
        await watchers.setup(watchAutomation(automationId), bot.primary, {
          toolUseId: `arm-${automationId}`,
        }),
      ).toMatchObject({ ok: true });

    // Refused at delivery: Bots turn off once the firing row is saved.
    afterFiringPublishes(watchers, () => {
      gate.enabled = false;
    });
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('saved-pipeline'),
    );
    jest.restoreAllMocks();
    gate.enabled = true;

    // Refused at publication: Bots turn off after the fire staged its row.
    revokeBeforePublish(watchers, () => {
      gate.enabled = false;
      return Promise.resolve();
    });
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('staged-pipeline'),
    );
    expect(await endedRows(watchers, staged.primary.projectId)).toEqual([
      ['worktree_pipeline_completion', 'delivery_failed', BOT_UNAVAILABLE],
    ]);
    jest.restoreAllMocks();
    gate.enabled = true;

    // Refused after the send: Bots turn off before it is recorded.
    beforeDeliveryIsRecorded(watchers, () => {
      gate.enabled = false;
    });
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('sent-pipeline'),
    );
    await settled(async () =>
      (await storedRows(watchers)).some(
        (row) =>
          row.destination.projectId === sent.primary.projectId &&
          row.status !== 'firing',
      ),
    );
    jest.restoreAllMocks();
    gate.enabled = true;

    // Refused at fire: the Bot archived or deleted, or Bots off.
    await store.setArchiveState(archived.botId, 'active', 'archiving');
    await store.setArchiveState(archived.botId, 'archiving', 'archived');
    const deletedRecord = store
      .snapshot()
      .find((bot) => bot.botId === deleted.botId);
    await store.delete(deleted.botId, deletedRecord?.revision ?? 0);
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('archived-pipeline'),
    );
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('deleted-pipeline'),
    );
    for (const automationId of ['automation-archived', 'automation-deleted'])
      await watchers.handleAutomationRunEvent(automationFinished(automationId));
    gate.enabled = false;
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('paused-pipeline'),
    );
    await watchers.handleAutomationRunEvent(
      automationFinished('automation-paused'),
    );
    // CAN-9632: the wakeups come due. The archived Bot's is refused when the
    // scheduler commits its event; the paused Bot's event is committed and
    // Bots turn off before it is delivered.
    gate.enabled = true;
    afterFiringPublishes(
      watchers,
      () => {
        gate.enabled = false;
      },
      true,
    );
    skipAMinute();
    await watchers.reconcileAtStartup();
    await settled(async () =>
      (await storedRows(watchers)).every(
        (row) => row.status === 'delivery_failed' || row.status === 'fired',
      ),
    );
    jest.restoreAllMocks();

    // Only the send that was refused after it went out arrived.
    const sentOnce = [expect.objectContaining(sent.primary)];
    expect(first.delivered).toEqual(sentOnce);
    for (const bot of [archived, paused])
      expect(await endedRows(watchers, bot.primary.projectId)).toEqual([
        ['worktree_pipeline_completion', 'delivery_failed', BOT_UNAVAILABLE],
        ['scheduled_wakeup', 'delivery_failed', BOT_UNAVAILABLE],
        ['automation_run', 'delivery_failed', BOT_UNAVAILABLE],
      ]);
    expect(await endedRows(watchers, deleted.primary.projectId)).toEqual([
      ['worktree_pipeline_completion', 'delivery_failed', BOT_UNAVAILABLE],
      ['automation_run', 'delivery_failed', BOT_UNAVAILABLE],
    ]);
    for (const bot of [saved, staged])
      expect(await endedRows(watchers, bot.primary.projectId)).toEqual([
        ['worktree_pipeline_completion', 'delivery_failed', BOT_UNAVAILABLE],
      ]);
    expect(await endedRows(watchers, sent.primary.projectId)).toEqual([
      ['worktree_pipeline_completion', 'fired', ''],
    ]);

    expect(
      await watchers
        .setup(pipelineWatcher('off-pipeline'), paused.primary, {
          toolUseId: 'arm-off-pipeline',
        })
        .catch(() => ({ ok: false })),
    ).toMatchObject({ ok: false });
    await expect(
      watchers.createLocalWatcher(wakeup, paused.primary, 'arm-while-off'),
    ).rejects.toThrow('Bot was not found.');

    // Back on, then a restart: nothing is held, so nothing ended is sent. A
    // wakeup armed before the restart still wakes its Bot chat after it.
    gate.enabled = true;
    await watchers.resumeHeldChatWatcherDeliveries();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await watchers.createLocalWatcher(wakeup, sent.primary, 'arm-restart');
    watchers.shutdown();
    await watchers.drain();
    await host.chatState.getChatStateService().drain();
    // Startup catch-up reads each automation's history, which now holds
    // the refused runs: their ended rows take nothing from it.
    for (const automationId of [
      'automation-archived',
      'automation-deleted',
      'automation-paused',
    ])
      automationHistory.set(automationId, [archivedRun(automationId)]);
    const second = watcherHost();
    skipAMinute();
    await second.watchers.reconcileAtStartup();
    await settled(() => second.delivered.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(first.delivered).toEqual(sentOnce);
    expect(second.delivered).toEqual([expect.objectContaining(sent.primary)]);
  });

  it('ends an automation-run watcher that startup recovery refused (Bots turned off before its run ended), even when Bots come back before the end is written', async () => {
    gate.enabled = true;
    const first = watcherHost();
    const bot = await createBot(first.host, 'Recovered');
    expect(
      await first.watchers.setup(watchAutomation('automation-1'), bot.primary, {
        toolUseId: 'arm-recovered-automation',
      }),
    ).toMatchObject({ ok: true });
    // The run succeeds and dispatches a pipeline: the watcher waits on it.
    await first.watchers.handleAutomationRunEvent({
      ...automationFinished('automation-1'),
      status: 'success',
      dispatched: { pipelineExecutionId: 'recovered-execution' },
    });
    expect((await storedRows(first.watchers)).map((row) => row.status)).toEqual(
      ['active'],
    );
    first.watchers.shutdown();
    await first.watchers.drain();

    // Bots turn off, and the app restarts after the dispatched work ended.
    gate.enabled = false;
    jest.spyOn(process, 'uptime').mockReturnValue(0);
    const second = watcherHost();
    jest.restoreAllMocks();
    // Recovery refuses the row; Bots come back on just before its write.
    const service = second.watchers as unknown as {
      enqueueMutation: (...args: unknown[]) => Promise<unknown>;
    };
    const enqueue = service.enqueueMutation.bind(second.watchers);
    jest.spyOn(service, 'enqueueMutation').mockImplementation((...args) => {
      const name = (args[2] as { name?: string } | undefined)?.name;
      if (
        name === 'watcher.fire_automation_watchers_by_ids' ||
        name === 'watcher.end_refused_automation_run'
      )
        gate.enabled = true;
      return enqueue(...args);
    });
    await second.watchers.reconcileAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(gate.enabled).toBe(true);
    expect(second.delivered).toEqual([]);
    expect(await endedRows(second.watchers, bot.primary.projectId)).toEqual([
      ['automation_run', 'delivery_failed', BOT_UNAVAILABLE],
    ]);
  });

  it('fails a watcher whose Bot Task was deleted instead of leaving it firing', async () => {
    gate.enabled = true;
    const { host, watchers, delivered } = watcherHost();
    const bot = await createBot(host, 'Chat gone');
    const task = await createTaskChat(host, bot.primary.projectId);
    expect(
      await watchers.setup(pipelineWatcher('gone-pipeline'), task, {
        toolUseId: 'arm-gone-pipeline',
      }),
    ).toMatchObject({ ok: true });
    await watchers.createLocalWatcher(wakeup, task, 'arm-gone-wakeup');
    expect(
      await watchers.setup(watchAutomation('automation-gone'), task, {
        toolUseId: 'arm-gone-automation',
      }),
    ).toMatchObject({ ok: true });
    await host.workEntries.removeWorkEntryRow(task.projectId, task.worktreeId);

    // CAN-9632: a Task chat archived while the scheduler sends its wakeup,
    // and restored before the refusal is handled: the send's own typed
    // result (production's for a chat with no live tab) ends the row.
    const racing = await createBot(host, 'Chat archived while sending');
    const racingTask = await createTaskChat(host, racing.primary.projectId);
    await watchers.createLocalWatcher(wakeup, racingTask, 'arm-racing-wakeup');
    beforeSends.push(async (delivery) => {
      expect(delivery).toMatchObject(racingTask);
      await host.workEntries.removeWorkEntryRow(
        racingTask.projectId,
        racingTask.worktreeId,
      );
      await host.workEntries.createWorkEntry(racingTask.projectId, {
        id: racingTask.worktreeId,
        createdAt: new Date().toISOString(),
      });
      throw new (chatDelivery().WatcherDestinationUnavailableError)();
    });

    // CAN-9632: a failing command whose Task chat is archived between two
    // attempts runs no further attempt and ends.
    const failing = await createBot(host, 'Chat archived between attempts');
    const failingTask = await createTaskChat(host, failing.primary.projectId);
    const runs = join(
      await mkdtemp(join(tmpdir(), 'can-9632-runs-')),
      'runs.log',
    );
    const failingCommand = await commandWatcher(
      watchers,
      failingTask,
      'arm-failing-command',
      {
        command: `printf x >> '${runs}'; exit 1`,
        intervalSeconds: 300,
        maxAttempts: 2,
      },
    );

    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('gone-pipeline'),
    );
    await watchers.handleAutomationRunEvent(
      automationFinished('automation-gone'),
    );
    automationHistory.set('automation-gone', [archivedRun('automation-gone')]);
    // The scheduler delivers each due wakeup with a stable delivery id; its
    // refusal ends the row too, before any retry.
    skipAMinute();
    await watchers.reconcileAtStartup();
    const commandRow = async (): Promise<StoredRow | undefined> =>
      (await storedRows(watchers)).find((row) => row.id === failingCommand.id);
    await settled(async () =>
      (await storedRows(watchers)).every(
        (row) => row.id === failingCommand.id || row.deliveryError,
      ),
    );
    // Its first attempt failed; the chat is archived before the second.
    await settled(async () => {
      const state = (await commandRow())?.runtimeState;
      return state?.attempts === 1 && state.running === false;
    });
    await host.workEntries.removeWorkEntryRow(
      failingTask.projectId,
      failingTask.worktreeId,
    );
    jest.restoreAllMocks();
    const now = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 600_000);
    await watchers.reconcileAtStartup();
    await settled(async () => (await commandRow())?.status !== 'active');
    // The chats coming back wake nothing: no retry is left to send them,
    // even once the scheduler's retry delays have passed.
    for (const chat of [task, failingTask])
      await host.workEntries.createWorkEntry(chat.projectId, {
        id: chat.worktreeId,
        createdAt: new Date().toISOString(),
      });
    await watchers.reconcileAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await readFile(runs, 'utf8')).toBe('x');
    expect(delivered).toEqual([]);
    expect(await endedRows(watchers, failingTask.projectId)).toEqual([
      ['command_watch_resolved', 'delivery_failed', CHAT_GONE],
    ]);
    expect(await endedRows(watchers, task.projectId)).toEqual([
      ['worktree_pipeline_completion', 'delivery_failed', CHAT_GONE],
      ['scheduled_wakeup', 'delivery_failed', CHAT_GONE],
      ['automation_run', 'delivery_failed', CHAT_GONE],
    ]);
    expect(await endedRows(watchers, racingTask.projectId)).toEqual([
      ['scheduled_wakeup', 'delivery_failed', CHAT_GONE],
    ]);

    // CAN-9632: a custom Bot row is checked with delivery's one chat check
    // at each effect, and a refusal that was observed stays final.
    jest.restoreAllMocks();
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skipped);
    const service = watchers as unknown as {
      // Its scheduler's due-row scan, as its timer runs it.
      localScheduler: {
        rescan: () => Promise<void>;
        deps: {
          outputPath: (row: StoredRow, attempt: number) => Promise<string>;
        };
      };
      markDeliveryFailed: (...args: unknown[]) => Promise<void>;
    };
    const rowOf = async (id: string): Promise<StoredRow | undefined> =>
      (await storedRows(watchers)).find((row) => row.id === id);

    // A chat archived once the attempt write is done, before the command
    // starts: the command doesn't run, and the row ends.
    const launching = await createBot(host, 'Chat archived at launch');
    const launchingTask = await createTaskChat(
      host,
      launching.primary.projectId,
    );
    const launchRuns = join(
      await mkdtemp(join(tmpdir(), 'can-9632-launch-')),
      'runs.log',
    );
    const outputPath = service.localScheduler.deps.outputPath;
    jest
      .spyOn(service.localScheduler.deps, 'outputPath')
      .mockImplementation(async (row, attempt) => {
        if (row.destination.projectId === launchingTask.projectId)
          await host.workEntries.removeWorkEntryRow(
            launchingTask.projectId,
            launchingTask.worktreeId,
          );
        return outputPath(row, attempt);
      });
    const launchingCommand = await commandWatcher(
      watchers,
      launchingTask,
      'arm-launching-command',
      {
        command: `printf x >> '${launchRuns}'; exit 1`,
        intervalSeconds: 300,
        maxAttempts: 2,
      },
    );
    await settled(
      async () => (await rowOf(launchingCommand.id))?.status !== 'active',
    );

    // A send's refusal whose ending write fails once, with the chat back
    // before the scheduler retries: the retry only ends the row.
    const refusedOnce = await createBot(host, 'Refusal write fails');
    const refusedTask = await createTaskChat(
      host,
      refusedOnce.primary.projectId,
    );
    const refusedWakeup = await watchers.createLocalWatcher(
      wakeup,
      refusedTask,
      'arm-refused-wakeup',
    );
    beforeSends.push(async () => {
      await host.workEntries.removeWorkEntryRow(
        refusedTask.projectId,
        refusedTask.worktreeId,
      );
      throw new (chatDelivery().WatcherDestinationUnavailableError)();
    });
    jest
      .spyOn(service, 'markDeliveryFailed')
      .mockImplementationOnce(async () => {
        await host.workEntries.createWorkEntry(refusedTask.projectId, {
          id: refusedTask.worktreeId,
          createdAt: new Date().toISOString(),
        });
        throw new Error('The watcher store is unavailable.');
      });
    skipped += 61_000;
    await service.localScheduler.rescan();
    await settled(
      async () => (await rowOf(refusedWakeup.id))?.deliveryError !== undefined,
    );
    skipped += 600_000;
    await service.localScheduler.rescan();
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // The destination switches to the terminal interface after arming, as
    // its feature flag turning on does: the next scheduler step ends the row
    // with that reason.
    const switching = await createBot(host, 'Chat switched to terminal');
    const switchingTask = await createTaskChat(
      host,
      switching.primary.projectId,
      'claude-code',
    );
    // Armed while the chat interface serves it, as with the terminal
    // interface's feature flag off.
    const chatInterface = jest
      .spyOn(
        jest.requireActual<typeof ClaudeTuiChatsModule>(
          '../../lib/claude-tui-chats',
        ),
        'getEffectiveClaudeChatInterfaceMode',
      )
      .mockReturnValue('canopy');
    const switchingWakeup = await watchers.createLocalWatcher(
      wakeup,
      switchingTask,
      'arm-switching-wakeup',
    );
    chatInterface.mockRestore();
    skipped += 61_000;
    await service.localScheduler.rescan();
    await settled(async () =>
      COMPLETED.has((await rowOf(switchingWakeup.id))?.status ?? ''),
    );

    expect({
      commandRuns: await readFile(launchRuns, 'utf8').catch(() => ''),
      delivered,
      launching: await endedRows(watchers, launchingTask.projectId),
      refused: await endedRows(watchers, refusedTask.projectId),
      switching: await endedRows(watchers, switchingTask.projectId),
    }).toEqual({
      commandRuns: '',
      delivered: [],
      launching: [['command_watch_resolved', 'delivery_failed', CHAT_GONE]],
      refused: [['scheduled_wakeup', 'delivery_failed', CHAT_GONE]],
      switching: [['scheduled_wakeup', 'delivery_failed', TERMINAL_CHAT]],
    });
  });

  it("removes a Bot's watchers when the Bot is archived, keeps legacy chat watchers and watchers into a terminal Bot chat refused and leaves the Orchestrator's watchers as they were", async () => {
    gate.enabled = true;
    enableTerminalChats();
    const { host, watchers, delivered } = watcherHost();

    // Delivery refuses a Bot's terminal-backed chat, so arming does too.
    const terminal = await createBot(host, 'Terminal');
    const terminalTask = await createTaskChat(
      host,
      terminal.primary.projectId,
      'claude-code',
    );
    expect(
      await watchers.setup(pipelineWatcher('terminal-pipeline'), terminalTask, {
        toolUseId: 'arm-terminal-pipeline',
      }),
    ).toEqual({
      ok: false,
      rejectedIndex: 0,
      error:
        "This Bot chat uses the terminal interface, which can't receive watcher messages. Arm the watcher from a Bot chat that uses the chat interface.",
    });
    await expect(
      watchers.createLocalWatcher(wakeup, terminalTask, 'arm-terminal-wakeup'),
    ).rejects.toThrow(/terminal interface/);

    // CAN-9632: a command runs in its execution scope, or without one (a
    // delegate's WatchCommand through the watcher port) in its destination's.
    // Either way one that would run in a Bot's own folder is refused, and
    // nothing runs.
    await expect(
      watchers.createLocalWatcher(
        unscopedCommand,
        terminal.primary,
        'arm-bot-folder-command',
      ),
    ).rejects.toThrow(BOT_FOLDER_COMMAND_REFUSAL);
    await expect(
      watchers.createLocalWatcher(
        unscopedCommand,
        await orchestratorPrimary(host),
        'arm-bot-scope-command',
        undefined,
        {
          projectId: terminal.primary.projectId,
          worktreeId: BOT_PRIMARY_SCOPE_ID,
        },
      ),
    ).rejects.toThrow(BOT_FOLDER_COMMAND_REFUSAL);
    // A chat delivery can't resolve can't be woken, so arming refuses it.
    const missingChat = { ...terminal.primary, chatId: 'no-such-chat' };
    expect(
      await watchers.setup(pipelineWatcher('missing-pipeline'), missingChat, {
        toolUseId: 'arm-missing-pipeline',
      }),
    ).toEqual({
      ok: false,
      rejectedIndex: 0,
      error:
        "This Bot chat was deleted or archived, so a watcher can't wake it. Arm the watcher from a Bot chat that is open.",
    });
    await expect(
      watchers.createLocalWatcher(wakeup, missingChat, 'arm-missing-wakeup'),
    ).rejects.toThrow(/deleted or archived/);

    expect(await watchers.list()).toEqual([]);

    // Archive removes the Bot's active watchers, its wakeup included; its
    // pipeline then finishing sends nothing.
    const bot = await createBot(host, 'Archive me');
    await watchers.createLocalWatcher(wakeup, bot.primary, 'arm-archive');
    expect(
      await watchers.setup(pipelineWatcher('archive-pipeline'), bot.primary, {
        toolUseId: 'arm-archive-pipeline',
      }),
    ).toMatchObject({ ok: true });
    const watcherStop = jest
      .requireActual<typeof ArchiveHostModule>('../archive-host')
      .beginBotActivityStops(
        { botId: bot.botId, projectId: bot.primary.projectId },
        new AbortController().signal,
      )
      .find((stop) => stop.kind === 'watchers');
    expect(await watcherStop?.count()).toBe(2);
    await watcherStop?.stop();
    expect(await watcherStop?.count()).toBe(0);
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('archive-pipeline'),
    );

    // The canonical project_* / bot_* triggers cover chats; the legacy ones
    // stay refused for a custom Bot, and nothing of the batch is armed.
    expect(
      await watchers.setup(
        {
          watchers: [
            ...pipelineWatcher('legacy-batch').watchers,
            {
              trigger: 'worktree_chat_completion',
              target: {
                kind: 'worktree_chat',
                ...watchedWorktree,
                chatId: 'chat-1',
              },
              label: 'Chat',
            },
          ],
        },
        bot.primary,
        { toolUseId: 'arm-legacy' },
      ),
    ).toMatchObject({ ok: false, rejectedIndex: 1 });
    // CAN-9572: an automation-run watcher arms from a Bot chat, but not
    // into a terminal-backed or missing one.
    for (const [destination, error] of [
      [
        terminalTask,
        "This Bot chat uses the terminal interface, which can't receive watcher messages. Arm the watcher from a Bot chat that uses the chat interface.",
      ],
      [
        missingChat,
        "This Bot chat was deleted or archived, so a watcher can't wake it. Arm the watcher from a Bot chat that is open.",
      ],
    ] as const)
      expect(
        await watchers.setup(watchAutomation('automation-1'), destination, {
          toolUseId: 'arm-undeliverable-automation',
        }),
      ).toEqual({ ok: false, rejectedIndex: 0, error });
    expect(await watchers.list()).toEqual([]);

    const orchestrator = await orchestratorPrimary(host);
    expect(
      await watchers.setup(
        {
          watchers: [
            ...pipelineWatcher('orchestrator-pipeline').watchers,
            automationWatcher,
          ],
        },
        orchestrator,
        { toolUseId: 'arm-orchestrator' },
      ),
    ).toMatchObject({ ok: true });
    await watchers.handlePipelineTerminalEvent(
      pipelineFinished('orchestrator-pipeline'),
    );
    await settled(() => delivered.length > 0);
    expect(delivered).toEqual([expect.objectContaining(orchestrator)]);
  });
});
