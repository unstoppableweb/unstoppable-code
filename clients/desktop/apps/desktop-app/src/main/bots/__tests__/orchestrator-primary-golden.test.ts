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
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));

import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import { startOrchestratorPrimaryProvisioning } from '../orchestrator-primary';

import type * as ProvisioningModule from '../primary-provisioning';
import type * as RegistryModule from '../registry-store';
import type * as ChatStateModule from '../../services/chat-state-service';
import type * as AdmissionModule from '../bot-effect-admission';
import type * as WorkEntriesModule from '../../lib/cowork-work-entries';
import type * as VisibilityModule from '../visibility';

type Provisioning = typeof ProvisioningModule;
type Registry = typeof RegistryModule;
type ChatState = typeof ChatStateModule;
type Admission = typeof AdmissionModule;
type WorkEntries = typeof WorkEntriesModule;

interface Host {
  provisioning: Provisioning;
  registry: Registry;
  chatState: ChatState;
  admission: Admission;
  workEntries: WorkEntries;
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
  // restarted graph in this Jest worker's heap until the worker exits.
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
