import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import type * as BotAvatarCloudModule from '../bot-avatar-cloud';
import type * as RegistryStoreModule from '@canopy/core-runtime/node/bots/registry-store';
import type * as ProvisioningModule from '../primary-provisioning';
import type * as RegistryModule from '../store-runtime';
import type * as ChatStateModule from '../../services/chat-state-service';
import type * as AdmissionModule from '../bot-effect-admission';
import type * as WorkEntriesModule from '../../lib/cowork-work-entries';
import type * as WorkspaceContextModule from '../../lib/workspace-context-service';
import type * as TerminalPersistenceModule from '../../terminal/persistence';
import type * as ProviderAuthStateModule from '../../auth/provider-auth-state';
import type * as DaemonAppAdvisorRouteModule from '../../lib/daemon-app-advisor-route';
import type * as CoreAppAdvisorModule from '@canopy/core-runtime/node/app-advisor';

export const gate = { enabled: false };

export const electronSessions = {
  root: '',
  byPartition: new Map<string, { storagePath: string }>(),
};
export function fakeWebContents(): EventEmitter & {
  close: jest.Mock;
  isDestroyed: () => boolean;
} {
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: (): boolean => destroyed,
    close: jest.fn(),
    setUserAgent: (): void => undefined,
    getUserAgent: (): string => 'Mozilla/5.0 Electron/1',
    setWindowOpenHandler: (): void => undefined,
    getURL: (): string => 'https://example.com/form',
    debugger: Object.assign(new EventEmitter(), {
      isAttached: (): boolean => true,
      attach: (): void => undefined,
      sendCommand: (): Promise<object> => Promise.resolve({}),
    }),
  });
  contents.once('destroyed', () => (destroyed = true));
  return contents;
}
jest.mock('electron', () => ({
  app: {
    isPackaged: false,
    userAgentFallback: 'Mozilla/5.0 Electron/1',
    getPath: (): string => electronSessions.root,
  },
  WebContentsView: class {
    readonly webContents = fakeWebContents();
  },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
  session: {
    defaultSession: {
      setUserAgent: (): void => undefined,
      getUserAgent: (): string => 'Mozilla/5.0 Electron/1',
    },
    fromPartition: (partition: string): { storagePath: string } => {
      const known = electronSessions.byPartition.get(partition);
      if (known) return known;
      const created = {
        storagePath: join(
          electronSessions.root,
          'Partitions',
          partition.slice('persist:'.length).toLowerCase(),
        ),
        webRequest: {
          onBeforeRequest: (): void => undefined,
          onBeforeSendHeaders: (): void => undefined,
        },
        setPermissionRequestHandler: (): void => undefined,
        setPermissionCheckHandler: (): void => undefined,
        setUserAgent: (): void => undefined,
        getUserAgent: (): string => 'Mozilla/5.0 Electron/1',
        on: (): void => undefined,
      };
      electronSessions.byPartition.set(partition, created);
      return created;
    },
  },
}));
jest.mock('node-pty', (): object => ({
  spawn: (): never => {
    throw new Error('No terminal is opened in this golden.');
  },
}));

jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
jest.mock('../../lib/daemon-watcher-store-route', () =>
  jest.requireActual<object>('../../__tests__/helpers/watcher-daemon'),
);
export const daemonPrimary: {
  writes: {
    botId: string;
    expectedPrimaryRevision: number;
    primaryChatId: string;
  }[];
  afterCommit: (() => void) | null;
  refuse: Error | null;
  loseReply: boolean;
  route:
    | ((
        params: {
          botId: string;
          expectedPrimaryRevision: number;
          primaryChatId: string;
        },
        assertCurrent: () => true,
      ) => Promise<unknown>)
    | null;
  firstTask: ((botId: string) => Promise<void>) | null;
} = {
  writes: [],
  afterCommit: null,
  refuse: null,
  loseReply: false,
  route: null,
  firstTask: null,
};
jest.mock('../primary-writer', (): object => ({
  writeBotPrimary: async (
    botId: string,
    expectedPrimaryRevision: number,
    primaryChatId: string,
    assertCurrent: () => true,
  ): Promise<unknown> => {
    if (daemonPrimary.route !== null)
      return daemonPrimary.route(
        { botId, expectedPrimaryRevision, primaryChatId },
        assertCurrent,
      );
    if (daemonPrimary.refuse !== null) throw daemonPrimary.refuse;
    assertCurrent();
    daemonPrimary.writes.push({
      botId,
      expectedPrimaryRevision,
      primaryChatId,
    });
    const { createBotRegistryStore } = jest.requireActual<
      typeof RegistryStoreModule
    >('@canopy/core-runtime/node/bots/registry-store');
    const daemon = createBotRegistryStore({
      filePath: join(process.env.CANOPY_DATA_DIR ?? '', 'bots.json'),
      now: (): Date => new Date(),
      isEnabled: (): boolean => gate.enabled,
      projectExists: (): Promise<boolean> => Promise.resolve(false),
      useFileLock: true,
      log: (): void => undefined,
    });
    const record = await daemon.setPrimary(
      botId,
      expectedPrimaryRevision,
      primaryChatId,
    );
    await daemonPrimary.firstTask?.(botId).catch((): void => undefined);
    daemonPrimary.afterCommit?.();
    if (daemonPrimary.loseReply)
      throw new Error('The Bots registry request may have completed.');
    return record;
  },
}));
jest.mock('../../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../__tests__/helpers/desktop-archive-io-engine')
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

export const mockAvatarCloud: {
  person: {
    readonly context: { baseUrl: string; apiKey: string };
    readonly account: string;
  } | null;
  uploads: Array<{ readonly mediaType: string; readonly account: string }>;
  instance: unknown;
} = { person: null, uploads: [], instance: null };
jest.mock('../bot-avatar-cloud', () => {
  const actual = jest.requireActual<typeof BotAvatarCloudModule>(
    '../bot-avatar-cloud',
  );
  return {
    ...actual,
    botAvatarCloud: (): unknown =>
      (mockAvatarCloud.instance ??= actual.createBotAvatarCloud({
        credential: () => Promise.resolve(mockAvatarCloud.person),
        upload: (glyph, context) => {
          mockAvatarCloud.uploads.push({
            mediaType: glyph.mediaType,
            account: context.apiKey,
          });
          return Promise.resolve({
            url: `https://storage.test/canopy/avatars/user/u-1/bots/${'a'.repeat(64)}.png`,
          });
        },
        now: () => Date.now(),
        warn: () => {},
      })),
  };
});

jest.mock('../../codex/runtime-service', (): object => ({
  ...jest.requireActual<object>('../../codex/runtime-service'),
  getCodexRuntimeService: (): never => {
    throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  },
}));

const emptyModule = (): object => ({});

export function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

export function released<T>(): T {
  return undefined as unknown as T;
}

type Provisioning = typeof ProvisioningModule;
export type Registry = typeof RegistryModule;
type ChatState = typeof ChatStateModule;
type Admission = typeof AdmissionModule;
type WorkEntries = typeof WorkEntriesModule;
type WorkspaceContext = typeof WorkspaceContextModule;
type TerminalPersistence = typeof TerminalPersistenceModule;
type ProviderAuthState = typeof ProviderAuthStateModule;
type DaemonAppAdvisorRoute = typeof DaemonAppAdvisorRouteModule;

export interface Host {
  provisioning: Provisioning;
  registry: Registry;
  chatState: ChatState;
  admission: Admission;
  workEntries: WorkEntries;
  workspaceContext: WorkspaceContext;
  terminalPersistence: TerminalPersistence;
  providerAuthState: ProviderAuthState;
  appAdvisorRoute: DaemonAppAdvisorRoute;
}

export const HOME = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'home' };

export let root = '';
export let dataDir = '';
let previousDataDir: string | undefined;
let hosts: Host[] = [];
let splitChatWriters = false;

export function splitNextChatWriters(): void {
  splitChatWriters = true;
}

function keepChatsInProcess(): void {
  jest.doMock('@canopy/core-runtime/storage', () => {
    const actual = jest.requireActual<typeof StorageModule>(
      '@canopy/core-runtime/storage',
    );
    let inProcess: readonly StorageOwnershipRow[] | undefined;
    return {
      __esModule: true,
      ...actual,
      get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
        if (!inProcess) {
          const chatWriters: ReadonlySet<string> = new Set(
            jest.requireActual<typeof HostingModule>(
              '@canopy/core-runtime/node/agent/hosting',
            ).CHAT_STORAGE_WRITER_NAMESPACES,
          );
          inProcess = splitChatWriters
            ? actual.STORAGE_OWNERSHIP.filter(
                (row) => row.id !== 'chat_storage_manifests',
              ).map((row): StorageOwnershipRow =>
                row.id === 'chat_storage_v2'
                  ? {
                      ...row,
                      transitionOwner: 'daemon',
                      currentWriters: ['daemon'],
                    }
                  : row,
              )
            : actual.STORAGE_OWNERSHIP.filter(
                (row) => !chatWriters.has(row.id),
              );
        }
        return inProcess;
      },
    };
  });
}

export function restart(): Host {
  jest.resetModules();
  keepChatsInProcess();
  resetResolvedCanopyDataDirForTests();
  const appAdvisorRoute = jest.requireActual<DaemonAppAdvisorRoute>(
    '../../lib/daemon-app-advisor-route',
  );
  const {
    createCoreAppAdvisorWorkspaceRuntime,
    AppAdvisorSettingsRevisionConflictError,
  } = jest.requireActual<typeof CoreAppAdvisorModule>(
    '@canopy/core-runtime/node/app-advisor',
  );
  const appAdvisorRuntime = createCoreAppAdvisorWorkspaceRuntime({
    dataRoot: dataDir,
    projectConfigDirName: BRAND.storage.projectConfigDirNames[0],
    touchAllWorkEntries: () => Promise.resolve(),
  });
  appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests({
    scaffold: () => appAdvisorRuntime.instructions.scaffold(),
    loadInstructions: () => appAdvisorRuntime.instructions.load(),
    saveInstructions: (request) => appAdvisorRuntime.instructions.save(request),
    loadSettings: async () => ({
      settings: await appAdvisorRuntime.settings.read(),
      legacyExpiry: null,
    }),
    viewSettings: () =>
      Promise.reject(new Error('No catalog owner in this fixture.')),
    readSettings: () => appAdvisorRuntime.settings.read(),
    readFileIndex: () => Promise.resolve({ repos: [], nextCursor: null }),
    saveSettings: async (params) => {
      try {
        return await appAdvisorRuntime.settings.save(params);
      } catch (error) {
        if (error instanceof AppAdvisorSettingsRevisionConflictError) {
          throw new appAdvisorRoute.AppAdvisorSettingsRevisionConflictError(
            error.message,
          );
        }
        throw error;
      }
    },
  });
  const host: Host = {
    provisioning: jest.requireActual<Provisioning>('../primary-provisioning'),
    registry: jest.requireActual<Registry>('../store-runtime'),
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
    terminalPersistence: jest.requireActual<TerminalPersistence>(
      '../../terminal/persistence',
    ),
    providerAuthState: jest.requireActual<ProviderAuthState>(
      '../../auth/provider-auth-state',
    ),
    appAdvisorRoute,
  };
  hosts.push(host);
  return host;
}

export function ensure(host: Host): Promise<void> {
  return host.provisioning.ensureBotPrimaryReady(
    APP_ADVISOR_BOT_ID,
    host.admission.captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
  );
}

export async function defaultRecord(
  host: Host,
): Promise<BotRecord | undefined> {
  const store = host.registry.getBotRegistryStore();
  await store.loadForRead();
  return store.snapshot().find((record) => record.botId === APP_ADVISOR_BOT_ID);
}

export async function homeTabs(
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

function writeInFlight(name: string): 'registry-lock' | 'write' | undefined {
  if (
    name.endsWith('.tmp') ||
    name.endsWith('.checkpoint') ||
    name === 'delta-checkpoint.json' ||
    name === 'delta-checkpoint-work' ||
    /^[0-9a-f]{40}\.\d+\.\d+\.[0-9a-f-]{36}\.lock$/.test(name)
  )
    return 'write';
  return /^\..+\.lock(?:\.reclaim)?$/.test(name) ? 'registry-lock' : undefined;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

interface Walk {
  readonly files: Map<string, string>;
  readonly inFlight: string[];
  readonly onlyRegistryLocks: boolean;
  readonly vanished: string[];
}

async function walkFiles(): Promise<Walk> {
  const files = new Map<string, string>();
  const inFlight: string[] = [];
  let onlyRegistryLocks = true;
  const vanished: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (dir !== dataDir) vanished.push(relative(dataDir, dir));
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const key = relative(dataDir, path);
      if (key === 'agent-observability') continue;
      const kind = writeInFlight(name);
      if (kind !== undefined) {
        inFlight.push(key);
        if (kind !== 'registry-lock') onlyRegistryLocks = false;
        continue;
      }
      if (
        name.endsWith('.lock') &&
        basename(dir) === 'chat-storage-writer-locks'
      ) {
        files.set(key, 'lock');
        continue;
      }
      try {
        const info = await stat(path);
        if (info.isDirectory()) await walk(path);
        else
          files.set(
            key,
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex'),
          );
      } catch (error) {
        if (!isMissing(error)) throw error;
        vanished.push(key);
      }
    }
  };
  await walk(dataDir);
  return { files, inFlight: inFlight.sort(), onlyRegistryLocks, vanished };
}

function sameWalk(a: Walk, b: Walk): boolean {
  return (
    changedPaths(a.files, b.files).length === 0 &&
    a.inFlight.join('\n') === b.inFlight.join('\n')
  );
}

export async function snapshotFiles(): Promise<Map<string, string>> {
  const deadline = performance.now() + 10_000;
  const vanished = new Set<string>();
  let previous: Walk | undefined;
  let since = 0;
  for (;;) {
    const current = await walkFiles();
    const now = performance.now();
    for (const path of current.vanished) vanished.add(path);
    const unchanged =
      previous !== undefined &&
      previous.vanished.length === 0 &&
      current.vanished.length === 0 &&
      sameWalk(previous, current);
    if (
      unchanged &&
      (current.inFlight.length === 0 ||
        (process.platform === 'win32' &&
          current.onlyRegistryLocks &&
          now - since >= 1_000))
    ) {
      const keys = [...current.files.keys()];
      for (const path of vanished)
        if (!keys.some((key) => key === path || key.startsWith(path + sep)))
          current.files.set(path, 'vanished during the snapshot');
      return current.files;
    }
    if (!unchanged) since = now;
    if (now > deadline)
      throw new Error(
        `Writes never settled. In flight: ${current.inFlight.join(', ')}; ` +
          `vanished: ${current.vanished.join(', ')}; changed: ${
            previous
              ? changedPaths(previous.files, current.files).join(', ')
              : ''
          }`,
      );
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function changedPaths(
  before: Map<string, string>,
  after: Map<string, string>,
): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
}

export function isPrimaryWrite(path: string): boolean {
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

export async function seedOrchestratorWork(host: Host): Promise<void> {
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

jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-primary-'));
  dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(dataDir, { recursive: true });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
  daemonPrimary.writes = [];
  daemonPrimary.route = null;
  daemonPrimary.afterCommit = null;
  daemonPrimary.refuse = null;
  daemonPrimary.loseReply = false;
  daemonPrimary.firstTask = null;
  splitChatWriters = false;
});

afterEach(async () => {
  jest.restoreAllMocks();
  for (const host of hosts) {
    host.appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests(undefined);
    host.workspaceContext.__resetWorkspaceContextServiceForTests();
    host.providerAuthState.resetProviderAuthStateForTests();
  }
  for (const host of hosts)
    host.terminalPersistence.terminalPersistenceStore.markAllLiveTerminalsExited(
      'app-quit',
    );
  for (const host of hosts)
    await host.chatState.getAdmittedChatStateService()?.drain();
  if (hosts.length > 0) jest.resetModules();
  hosts = [];
  jest.dontMock('@canopy/core-runtime/storage');
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});
