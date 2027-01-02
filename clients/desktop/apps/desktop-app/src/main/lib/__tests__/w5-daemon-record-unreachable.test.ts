import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  translateCanopyHandlerError,
} from '@canopy/core-runtime';
import type {
  W5CaptureRequest,
  W5CaptureResult,
  W5FileImage,
} from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import { classifyW5FileProvenance } from '@canopy/core-runtime/node/w5/commit-log/eligibility';
import { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordHostPort } from '@canopy/core-runtime/node/w5/record-port';
import {
  isW5CaptureLimitRefusal,
  validateW5RecordCaptureResult,
} from '@canopy/core-runtime/node/w5/record-port/capture-result';
import { createW5HostedBranchRenameModule } from '@canopy/core-runtime/node/w5/workspace-metadata/branch-rename-module';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { startW5DaemonRecordHarness } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_LIMITS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import { leaseElectronW5RecordPort } from '../../canopy-runtime/electron-w5-record-port';
import { guardW5RecordPortCalls } from '../../canopy-runtime/w5-record-port-guard';
import type * as TsxWorkerThreads from '../../ledger/__tests__/fixtures/tsx-worker-threads';
import type * as AccountCatalog from '../../mcp/account-catalog';
import { W5CommitLogHost } from '../../w5-commit-log/commit-log-host';
import { prepareCoworkSettingsDaemonSave } from '../cowork-workspace-crud';
import {
  BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE,
  createDaemonBranchRenameRoute,
  routeWorktreeBranchRename,
  type DaemonBranchRenameClient,
} from '../daemon-worktree-branch-rename-route';
import {
  admitCoworkPluginDefaults,
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  routeCoworkSettingsUpdate,
  routeWorkspacePluginDefaultsUpdate,
  sendWorkspaceRetentionUpdate,
  type DaemonWorktreeSettingsClient,
} from '../daemon-worktree-settings-route';
import {
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
} from '../paths';
import { __resetSidebarItemsStateForTests } from '../sidebar-items';
import { __setDesktopW5FileStoreForTests } from '../w5-commit-log-file-store';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
  w5RecordPortTransportOver,
  type W5RecordPortClient,
} from '../w5-daemon-record-store';
import {
  inspectSetAsideRecordFolders,
  lifecycleJournalSlotName,
  SET_ASIDE_RECORD_FILE,
  withExclusiveLifecycleJournalAccess,
} from '../w5-destructive-recovery';
import { nodeW5FileStore } from '../w5-file-store';
import {
  createSetAsideRecordFolder,
  moveReadableLifecycleJournalFileIntoRecord,
  setAsideHost,
} from '../w5-lifecycle-journal-review';
import {
  getWorkspaceWorktreeCreatedAt,
  isWorkspaceWorktreeCurrent,
  markWorkspaceWorktreeRecentlyRemoved,
  NORMALIZE_PROJECT_CHATS,
  prepareDaemonLegacyAccountSave,
  prepareDaemonPluginDefaultsSave,
  PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED,
  readWorkspaceWorktrees,
  setBeforeProjectPluginDefaultsChangeHandler,
  setWorktreeRegistryReconciler,
  updateWorkspaceWorktrees,
  writeWorkspaceConfig,
} from '../workspace-persistence';
import { prepareLegacyMcpAccountAdd } from '../workspace-plugin-defaults';
import {
  createW5BoundaryFixture,
  legacyWorktreeId,
} from './fixtures/w5-boundary-fixture';
import { registerPromptFileRouteSuite } from './prompt-file-route-suite';
import { registerW5DestructiveJournalUnreachableSuite } from './w5-destructive-journal-unreachable-suite';
import { registerDaemonHeldRemovalSuite } from './daemon-held-removal-suite';
import { registerW5ListFailClosedSuite } from './w5-list-fail-closed-suite';
import { registerW5LiveStateResponderSuite } from './w5-live-state-responder-suite';
import { registerWorkspaceContextDaemonOwnerSuite } from './workspace-context-daemon-owner-suite';

const mockWorkers: WorkerThreads.Worker[] = [];
jest.mock('node:worker_threads', () => {
  const threads = jest
    .requireActual<typeof TsxWorkerThreads>(
      '../../ledger/__tests__/fixtures/tsx-worker-threads',
    )
    .createTsxWorkerThreads();
  class KillableWorker extends threads.Worker {
    constructor(...args: ConstructorParameters<typeof threads.Worker>) {
      super(...args);
      mockWorkers.push(this);
    }
  }
  return { ...threads, Worker: KillableWorker };
});
jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  const rows: CoreStorage.StorageOwnershipRow[] = [...actual.STORAGE_OWNERSHIP];
  return {
    ...actual,
    STORAGE_OWNERSHIP: rows,
    setDaemonOwnedForTest: (namespaceIds: readonly string[]): void => {
      actual.STORAGE_OWNERSHIP.forEach((row, index) => {
        rows[index] = namespaceIds.includes(row.id)
          ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
          : row;
      });
    },
  };
});
const { setDaemonOwnedForTest } = jest.requireMock<{
  setDaemonOwnedForTest: (namespaceIds: readonly string[]) => void;
}>('@canopy/core-runtime/storage');
const mockRecordAppDiagnostic = jest.fn();
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    purgeWorktreeData: jest.fn(() => Promise.resolve()),
    recordAppDiagnostic: mockRecordAppDiagnostic,
    recordUsageMetricEvent: jest.fn(),
  })),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
let mockResolveAccountMcpRefs: ((selections: unknown) => unknown) | null = null;
jest.mock('../../mcp/account-catalog', () => {
  const actual = jest.requireActual<typeof AccountCatalog>(
    '../../mcp/account-catalog',
  );
  return {
    ...actual,
    normalizeAccountMcpSelections: (
      ...args: Parameters<typeof actual.normalizeAccountMcpSelections>
    ): Promise<unknown> =>
      mockResolveAccountMcpRefs
        ? Promise.resolve(mockResolveAccountMcpRefs(args[0]))
        : actual.normalizeAccountMcpSelections(...args),
  };
});

jest.setTimeout(60_000);

const W5_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
];
const WORKER = join(__dirname, 'fixtures/w5-commit-log-source-worker.ts');

let dir: string;
let root: string;
let oneId: string;
let twoId: string;
let rowsCreatedAt: string;
let host: W5CommitLogHost;
let harness: Awaited<ReturnType<typeof startW5DaemonRecordHarness>>;
let restore: () => void;
let originalDataDir: string | undefined;
let owner: AbortController;
let connection: W5RecordPortClient;

beforeEach(async () => {
  ({ dir, root } = createW5BoundaryFixture((createdAt) => {
    oneId = legacyWorktreeId({ id: 'one', createdAt });
    twoId = legacyWorktreeId({ id: 'two', createdAt });
    rowsCreatedAt = createdAt;
    return [
      { id: 'one', branchName: 'first', createdAt },
      { id: 'two', branchName: 'second', createdAt },
    ];
  }));
  dir = realpathSync(dir);
  root = join(dir, 'data', 'workspaces');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = join(dir, 'data');
  __resetSidebarItemsStateForTests();
  setWorktreeRegistryReconciler((_workspaceId, _current, next) =>
    Promise.resolve({ rows: next }),
  );
  host = new W5CommitLogHost({
    dbPath: join(dir, 'w5', 'commit-log.sqlite'),
    root,
    workerEntry: WORKER,
  });
  harness = await startW5DaemonRecordHarness({ host });
  owner = new AbortController();
  restore = (): void => undefined;
  mockResolveAccountMcpRefs = null;
  mockRecordAppDiagnostic.mockClear();
  setDaemonOwnedForTest(W5_NAMESPACES);
});
afterEach(async () => {
  setBeforeProjectPluginDefaultsChangeHandler(undefined);
  owner.abort();
  restore();
  setDaemonOwnedForTest([]);
  await settleDetachedWork();
  __setDesktopW5FileStoreForTests(nodeW5FileStore);
  await harness.close();
  await host.shutdown();
  mockWorkers.length = 0;
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const listPath = (): string => join(root, 'a', 'worktrees.json');
const configPath = (): string => join(root, 'a', 'workspace.json');
const listText = (): string => readFileSync(listPath(), 'utf8');

async function installStore(): Promise<void> {
  connection = await harness.connect();
  restore = installW5DaemonRecordStoreForTests(
    createW5DaemonRecordStore({
      root,
      transport: w5RecordPortTransportOver(
        guardW5RecordPortCalls({
          connect: () => Promise.resolve(connection),
          owner: owner.signal,
        }),
      ),
    }),
  );
}

const rename = (branchName: string): Promise<unknown> =>
  updateWorkspaceWorktrees('a', (rows) =>
    rows.map((row) => ({ ...row, branchName })),
  );
const branches = async (): Promise<string[]> =>
  (await readWorkspaceWorktrees('a', { persistRemovalCleanup: false })).map(
    (row) => row.branchName,
  );

const connectors = (
  collection: string,
  mcpServerRefs?: { serverId: string; configId: string }[],
): {
  collectionIds: string[];
  skillRefs: [];
  pluginRefs: [];
  mcpServerRefs?: { serverId: string; configId: string }[];
} => ({
  collectionIds: [collection],
  skillRefs: [],
  pluginRefs: [],
  ...(mcpServerRefs && { mcpServerRefs }),
});

async function saveDefaults(
  defaultPluginSelections: ReturnType<typeof connectors>,
): Promise<{ text: string; hash: string }> {
  await writeWorkspaceConfig('a', {
    version: 1,
    type: 'multi-repo',
    repos: [],
    defaultPluginSelections,
  });
  const text = readFileSync(configPath(), 'utf8');
  return { text, hash: createHash('sha256').update(text).digest('hex') };
}

function onNormalizeChats(): jest.Mock<Promise<void>, []> {
  const normalize = jest.fn((): Promise<void> => Promise.resolve());
  setBeforeProjectPluginDefaultsChangeHandler(normalize);
  return normalize;
}

const lease = {
  kind: 'not_found',
  message: DAEMON_LEASE_REQUIRED_MESSAGE,
  retry: { kind: 'never' },
} as const;

type SettingsRoute = ReturnType<typeof createDaemonWorktreeSettingsRoute>;

function settingsRoute(
  instruction: jest.Mock,
  options: {
    readonly offers?: boolean;
    readonly offline?: boolean;
    readonly revisions?: () => ReadonlyMap<string, number>;
    readonly afterSave?: () => Promise<void>;
  } = {},
): { route: SettingsRoute; clear: () => void } {
  const route = createDaemonWorktreeSettingsRoute({
    platform: 'linux',
    session: (): Promise<DaemonWorktreeSettingsClient> =>
      options.offline
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (): boolean => options.offers !== false,
              schemaRevisions: options.revisions?.(),
            },
          }),
    unreachableReason: () => (options.offline ? 'host_unavailable' : null),
    readWorktreeRevision: () => Promise.resolve(null),
    ...(options.afterSave && { afterSave: options.afterSave }),
  });
  return { route, clear: registerDaemonWorktreeSettingsRoute(route) };
}

const refusal = (_reason: string, message: string): Error => new Error(message);
const sameKey = (extra: object = {}): object => ({
  payload: {
    kind: 'unavailable',
    retry: { kind: 'same_idempotency_key' },
    ...extra,
  },
});

describe('project settings saved through the background service', () => {
  it('updates chats only when default connectors really change, and saves nothing when that fails', async () => {
    await installStore();
    const [old, next] = [connectors('old'), connectors('next')];
    const { text, hash } = await saveDefaults(old);
    const normalize = onNormalizeChats();
    for (const [change, updates] of [
      [null, 1],
      [(): null => null, 0],
      [{ ...old }, 0],
      [(): typeof old => ({ ...old }), 0],
      [next, 1],
      [(): typeof next => next, 1],
    ] as const) {
      normalize.mockClear();
      expect(await prepareDaemonPluginDefaultsSave('a', change)).toBe(hash);
      expect(normalize).toHaveBeenCalledTimes(updates);
    }
    normalize.mockRejectedValueOnce(new Error('private storage detail'));
    await expect(prepareDaemonPluginDefaultsSave('a', next)).rejects.toThrow(
      PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED,
    );
    normalize.mockClear();
    for (const redecided of [null, old])
      await expect(
        prepareDaemonLegacyAccountSave('a', () => redecided, next),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(normalize).not.toHaveBeenCalled();
    expect(await prepareDaemonLegacyAccountSave('a', () => next, next)).toBe(
      hash,
    );
    expect(readFileSync(configPath(), 'utf8')).toBe(text);
  });

  it('resends an unanswered save unchanged until it is answered, and refreshes before answering', async () => {
    const instruction = jest
      .fn<Promise<unknown>, unknown[]>()
      .mockRejectedValueOnce(new Error('reply lost'))
      .mockRejectedValueOnce(
        new CanopyOperationError({ ...lease, referenceId: 'ERR-12345678' }),
      )
      .mockResolvedValueOnce({ workspaceId: 'a', written: true })
      .mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'conflict',
          message: 'changed',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        }),
      );
    const steps: string[] = [];
    const { clear } = settingsRoute(instruction, {
      afterSave: async () => {
        await new Promise((done) => setImmediate(done));
        steps.push('refreshed');
      },
    });
    const prepare = jest.fn(() => Promise.resolve('a'.repeat(64)));
    const save = (): Promise<unknown> =>
      routeWorkspacePluginDefaultsUpdate(
        {
          workspaceId: 'a',
          change: {
            kind: 'setDefaults',
            defaultPluginSelections: connectors('next'),
          },
        },
        windowCaller,
        prepare,
      );
    try {
      await expect(save()).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        },
      });
      await expect(save()).rejects.toMatchObject(
        sameKey({ referenceId: 'ERR-12345678' }),
      );
      steps.length = 0;
      expect(await save()).toMatchObject({ written: true });
      expect(steps).toEqual(['refreshed']);
      expect(prepare).toHaveBeenCalledTimes(1);
      const [first, second, third] = instruction.mock.calls;
      expect([second, third]).toEqual([first, first]);
      await expect(save()).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
    } finally {
      clear();
    }
  });

  it('keeps the first settings and account when a Cowork save is resent to an older service', async () => {
    const operation = 'core.workspace.cowork.update';
    const instruction = jest
      .fn<Promise<unknown>, unknown[]>()
      .mockRejectedValueOnce(new Error('reply lost'))
      .mockResolvedValue({ workspaceId: 'c' });
    let revision = 4;
    const { clear } = settingsRoute(instruction, {
      revisions: () => new Map([[operation, revision]]),
    });
    const save = (): Promise<unknown> =>
      routeCoworkSettingsUpdate(
        {
          workspaceId: 'c',
          settings: { description: 'x' },
          prepareSettings: (service) =>
            Promise.resolve({
              description: service.resolvesAccountMcpRefsFor ?? '',
            }),
          accountMcpRefsAccount: (client) =>
            Promise.resolve(
              (client.manifest.schemaRevisions?.get(operation) ?? 1) >= 4
                ? 'acct-1'
                : null,
            ),
        },
        windowCaller,
        refusal,
      );
    try {
      await expect(save()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      revision = 3;
      expect(await save()).toEqual({ workspaceId: 'c' });
      const [first, second] = instruction.mock.calls;
      expect(second).toEqual(first);
      expect(first).toMatchObject([
        operation,
        { settings: { description: 'acct-1' } },
        { metadata: { expectedCloudAccountId: 'acct-1' } },
      ]);
    } finally {
      clear();
    }
  });

  it('says whether a save that lost its session can be repeated', async () => {
    const instruction = jest
      .fn()
      .mockRejectedValue(new CanopyClientError(lease));
    const afterSave = jest.fn(() => Promise.resolve());
    const { route, clear } = settingsRoute(instruction, { afterSave });
    const workspaceId = 'a';
    const send = (): typeof instruction => instruction;
    const prepare = (): Promise<string> => Promise.resolve('a'.repeat(64));
    const change = {
      kind: 'setDefaults',
      defaultPluginSelections: connectors('next'),
    };
    const repeat = {
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_request' },
        details: { effects: 'none' },
      },
    };
    const checkFirst = {
      payload: {
        kind: 'unavailable',
        retry: { kind: 'after_refresh' },
        details: { effects: 'unknown' },
      },
    };
    const keyed = (idempotencyKey: string): object =>
      sameKey({ details: { idempotencyKey } });
    const retention = { workspaceId, patch: { archiveRetentionDays: 14 } };
    try {
      for (const [save, outcome] of [
        ...(
          [
            'core.worktree.update',
            'core.worktree.reorder',
            'core.workEntry.update',
            'core.workEntry.reorder',
          ] as const
        ).map(
          (operation) =>
            [
              (): Promise<unknown> =>
                route.send({ operation, workspaceId }, send),
              repeat,
            ] as const,
        ),
        [
          (): Promise<unknown> =>
            route.sendStrict(
              { operation: 'core.workEntry.create', workspaceId },
              send,
              'create',
            ),
          repeat,
        ],
        [
          (): Promise<unknown> => sendWorkspaceRetentionUpdate(retention),
          repeat,
        ],
        [
          (): Promise<unknown> =>
            sendWorkspaceRetentionUpdate({ ...retention, idempotencyKey: 'r' }),
          keyed('r'),
        ],
        [
          (): Promise<unknown> =>
            routeWorkspacePluginDefaultsUpdate(
              { workspaceId, change, idempotencyKey: 'p' },
              windowCaller,
              prepare,
            ),
          keyed('p'),
        ],
        [
          (): Promise<unknown> =>
            admitCoworkPluginDefaults(workspaceId, windowCaller)(
              change,
              prepare,
            ),
          checkFirst,
        ],
        [
          (): Promise<unknown> =>
            routeCoworkSettingsUpdate(
              {
                workspaceId,
                settings: {},
                idempotencyKey: 'c',
                prepareSettings: () => Promise.resolve({}),
              },
              windowCaller,
              refusal,
            ),
          keyed('c'),
        ],
      ] as const)
        await expect(save()).rejects.toMatchObject(outcome);

      const remove = (): Promise<unknown> =>
        route.sendStrict(
          { operation: 'core.workEntry.delete', workspaceId },
          send,
          'remove',
        );
      instruction.mockRejectedValue(new CanopyOperationError(lease));
      const unknown = await remove().catch((error: unknown) => error);
      expect(unknown).toMatchObject(checkFirst);
      expect(readErrorClassification(unknown)?.code).toBe(
        'external.state_changed',
      );
      for (const missing of [
        { ...lease, message: 'Work Entry not found.' },
        { ...lease, code: 'core.workEntry.notFound' as const },
      ]) {
        instruction.mockRejectedValue(new CanopyClientError(missing));
        await expect(remove()).rejects.toMatchObject({ payload: missing });
      }
      expect(afterSave).not.toHaveBeenCalled();
      instruction.mockRejectedValue(
        new CanopyClientError({
          ...lease,
          message: 'The client lease expired.',
          retry: { kind: 'same_idempotency_key' },
        }),
      );
      await expect(
        route.send({ operation: 'core.worktree.update', workspaceId }, send),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'after_refresh' } },
      });
      expect(afterSave).toHaveBeenCalledTimes(1);
    } finally {
      clear();
    }
  });

  it.each([
    [{ offers: false }, { kind: 'capability_unavailable' }],
    [
      { offline: true },
      { kind: 'unavailable', details: { idempotencyKey: 'key' } },
    ],
  ])('never saves in the app instead: %j', async (service, payload) => {
    const { route, clear } = settingsRoute(jest.fn(), service);
    clear();
    await expect(
      route.send(
        { operation: 'core.workspace.plugins.update', workspaceId: 'a' },
        () => {
          throw new Error('must not decide in process');
        },
        'key',
      ),
    ).rejects.toMatchObject({ payload });
  });
});

describe('connected accounts saved under their old names', () => {
  const old = { serverId: 'account:conn-1', configId: 'default' };
  const linear = { serverId: 'linear', configId: 'cfg-1' };

  beforeEach(installStore);

  function resolveOldNames(): void {
    mockResolveAccountMcpRefs = (selections): unknown => {
      const value = z
        .looseObject({
          mcpServerRefs: z
            .array(z.looseObject({ serverId: z.string() }))
            .optional(),
        })
        .optional()
        .parse(selections);
      return (
        value && {
          ...value,
          mcpServerRefs: (value.mcpServerRefs ?? []).map((ref) =>
            ref.serverId === old.serverId ? linear : ref,
          ),
        }
      );
    };
  }

  it('adding an account skips one already selected and otherwise saves the current names', async () => {
    const { text, hash } = await saveDefaults(connectors('one', [old]));
    resolveOldNames();
    const add = (
      serverId: string,
    ): ReturnType<typeof prepareLegacyMcpAccountAdd> =>
      prepareLegacyMcpAccountAdd('a', {
        kind: 'addMcpAccount',
        ref: { serverId, configId: 'cfg-2' },
        replaceConfigIds: [],
        onlyIfNoneSelected: true,
      });
    expect(await add('linear')).toEqual({
      kind: 'skipped',
      skipped: 'alreadySelected',
    });
    expect(await add('github')).toMatchObject({
      kind: 'save',
      resolved: { mcpServerRefs: [linear] },
    });

    const normalize = onNormalizeChats();
    const decide = (): Promise<string | null> =>
      prepareDaemonPluginDefaultsSave('a', (config, stored) => {
        expect(config.defaultPluginSelections?.mcpServerRefs).toEqual([linear]);
        return stored.holdsLegacyAccountMcpRefs
          ? NORMALIZE_PROJECT_CHATS
          : null;
      });
    expect(await decide()).toBe(hash);
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(readFileSync(configPath(), 'utf8')).toBe(text);
    await saveDefaults(connectors('one', [linear]));
    normalize.mockClear();
    await decide();
    expect(normalize).not.toHaveBeenCalled();

    mockResolveAccountMcpRefs = null;
    await saveDefaults(connectors('one', [old]));
    expect(await add('linear')).toEqual({ kind: 'daemon' });
  });

  it('Cowork presets keep old names for a service that resolves them and get current names for an older one', async () => {
    resolveOldNames();
    const settings = {
      defaultPresetId: 'p1',
      presets: [
        { id: 'p1', name: 'One', pluginSelections: connectors('one', [old]) },
      ],
    };
    await writeWorkspaceConfig('c', {
      version: 1,
      type: 'cowork',
      repos: [],
      cowork: settings,
      defaultPluginSelections: connectors('one', [linear]),
    });
    const normalize = onNormalizeChats();
    for (const [account, ref, updates] of [
      ['acct-1', old, 1],
      [null, linear, 0],
    ] as const) {
      normalize.mockClear();
      const prepared = await prepareCoworkSettingsDaemonSave(
        'c',
        settings,
        { stampsWorkEntryBaseline: true, resolvesAccountMcpRefsFor: account },
        'acct-1',
      );
      expect(prepared.presets?.[0]?.pluginSelections).toMatchObject({
        mcpServerRefs: [ref],
      });
      expect(normalize).toHaveBeenCalledTimes(updates);
    }
  });
});

describe('worktree records kept by the background service', () => {
  async function openLog(): Promise<void> {
    host = new W5CommitLogHost({
      dbPath: join(dir, 'w5', 'commit-log.sqlite'),
      root,
      workerEntry: WORKER,
    });
    harness = await startW5DaemonRecordHarness({ host });
  }

  it('keeps saved work, refuses while the service is down, and reports a save it may have finished', async () => {
    await installStore();
    const kill = async (): Promise<void> => {
      await connection.close();
      const worker = mockWorkers.at(-1);
      if (!worker) throw new Error('No running W5 worker');
      await worker.terminate();
    };
    const restart = async (): Promise<void> => {
      await harness.close();
      await host.shutdown();
      await openLog();
      connection = await harness.connect();
    };
    await rename('acknowledged');
    const saved = listText();
    await kill();
    await expect(rename('refused')).rejects.toMatchObject({
      name: 'WorktreeRegistryUnreadableError',
      cause: {
        name: 'W5AuthorityUnreachableError',
        certainty: 'refused',
        reason: 'lost',
      },
    });
    expect(listText()).toBe(saved);
    await restart();
    expect(await branches()).toEqual(['acknowledged', 'acknowledged']);

    const commit = host.commit.bind(host);
    jest.spyOn(host, 'commit').mockImplementationOnce(async (request) => {
      const outcome = await commit(request);
      await kill();
      return outcome;
    });
    await expect(rename('unconfirmed')).rejects.toMatchObject({
      name: 'W5AuthorityUnreachableError',
      certainty: 'outcome-unknown',
    });
    await restart();
    expect(await branches()).toEqual(['unconfirmed', 'unconfirmed']);
    await rename('independent');
    expect(await branches()).toEqual(['independent', 'independent']);
  });

  it('answers when a worktree was created without changing the list', async () => {
    await installStore();
    await rename('live');
    const before = listText();
    markWorkspaceWorktreeRecentlyRemoved('a', twoId, rowsCreatedAt);
    const commits = jest.spyOn(host, 'commit');
    expect(await getWorkspaceWorktreeCreatedAt('a', oneId)).toBe(rowsCreatedAt);
    expect(await getWorkspaceWorktreeCreatedAt('a', twoId)).toBeNull();
    expect(await isWorkspaceWorktreeCurrent('a', oneId, rowsCreatedAt)).toBe(
      true,
    );
    expect(await isWorkspaceWorktreeCurrent('a', twoId)).toBe(false);
    expect(commits).not.toHaveBeenCalled();
    expect(listText()).toBe(before);
  });

  it('refuses to save over a list it cannot read, and still replays a save already made', async () => {
    const client = await harness.connect();
    const port = createW5RecordHostPort({
      root,
      transport: w5RecordPortTransportOver((call) => call.run(client)),
    });
    const path = listPath();
    const contents = listText();
    const receipt = {
      caller: 'can-7071',
      operation: 'w5.worktree_list.write',
      idempotencyKey: 'read-fence',
      fingerprint: 'same',
    };
    const request = {
      operation: receipt.operation,
      receipt,
      advance: [],
      files: [{ path, contents, previousFingerprint: null }],
      outcome: null,
    };
    const whileUnreadable = async (
      check: () => Promise<void>,
    ): Promise<void> => {
      rmSync(path);
      mkdirSync(path);
      await expect(port.commit(request)).rejects.toBeInstanceOf(
        WorkspaceConfigUnreadableError,
      );
      await check();
      rmSync(path, { recursive: true });
    };
    await whileUnreadable(async () => {
      expect(await port.lookupReceipt(receipt)).toMatchObject({
        status: 'none',
      });
    });
    expect(await port.commit(request)).toMatchObject({ status: 'applied' });
    const answered = await port.lookupReceipt(receipt);
    await whileUnreadable(async () => {
      expect(await port.lookupReceipt(receipt)).toEqual(answered);
    });
    writeFileSync(path, contents);
    expect(await port.commit(request)).toMatchObject({ status: 'replayed' });
    expect(listText()).toBe(contents);
  });

  it('names the storage failure when its database cannot open', async () => {
    const failed = new W5CommitLogHost({
      dbPath: root,
      root,
      workerEntry: WORKER,
    });
    try {
      await expect(failed.recoveryReport()).rejects.toMatchObject({
        name: 'W5CommitLogError',
        code: 'STORAGE_UNAVAILABLE',
        underlying: { name: 'Error', code: 'ERR_SQLITE_ERROR', errcode: 14 },
      });
    } finally {
      await failed.shutdown();
    }
  });

  it.each(['recovery', 'connection', 'answer'] as const)(
    'a read abandoned while waiting for the %s leaves later reads and saves working',
    async (wait) => {
      const client = await harness.connect();
      const sends = jest.spyOn(client.connection, 'send');
      const captures = (): number =>
        sends.mock.calls.filter(
          ([frame]) =>
            'method' in frame &&
            frame.method === 'core.workspaceRecords.capture',
        ).length;
      let recoveries = 0;
      let [enter, release] = [(): void => undefined, (): void => undefined];
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      let armed = false;
      const pause = async (point: typeof wait): Promise<void> => {
        if (point !== wait || !armed) return;
        armed = false;
        enter();
        await gate;
      };
      const transport = w5RecordPortTransportOver(
        guardW5RecordPortCalls({
          owner: owner.signal,
          connect: async () => {
            await pause('connection');
            return client;
          },
        }),
      );
      const store = createW5DaemonRecordStore({
        root,
        transport: {
          ...transport,
          recovery: async () => {
            recoveries += 1;
            await pause('recovery');
            return transport.recovery();
          },
        },
      });
      restore = installW5DaemonRecordStoreForTests(store);
      const capture = host.capture.bind(host);
      jest.spyOn(host, 'capture').mockImplementation(async (request) => {
        await pause('answer');
        return capture(request);
      });
      if (wait !== 'recovery') await store.readRevisions([]);
      sends.mockClear();
      armed = true;
      const abandon = new AbortController();
      const pending = store.capture?.(
        { files: [{ kind: 'index' }], discoverWorkspaces: false },
        abandon.signal,
      );
      if (!pending) throw new Error('The store captures');
      const settled = expect(pending).rejects.toBeDefined();
      await entered;
      abandon.abort();
      release();
      await settled;
      await settleDetachedWork();
      const dispatched = wait === 'answer' ? 1 : 0;
      expect(captures()).toBe(dispatched);
      expect(owner.signal.aborted).toBe(false);
      expect(client.signal.aborted).toBe(false);
      await expect(
        store.capture?.({
          files: [{ kind: 'index' }],
          discoverWorkspaces: false,
        }),
      ).resolves.toBeDefined();
      expect(captures()).toBe(dispatched + 1);
      expect(recoveries).toBe(1);
      await rename('after');
      expect(await branches()).toEqual(['after', 'after']);
    },
  );

  it('rejects altered images and recomputes provenance for inherited bytes', async (): Promise<void> => {
    await installStore();
    await saveDefaults(connectors('installed'));
    const manifest = { kind: 'manifest', workspaceId: 'a' } as const;
    const base = await host.capture({
      files: [{ kind: 'index' }, manifest],
      discoverWorkspaces: false,
    });
    const withManifest = (image: W5FileImage): W5CaptureResult => ({
      ...base,
      files: base.files.map((file) =>
        file.kind === 'manifest' ? image : file,
      ),
    });
    const validated = validateW5RecordCaptureResult(base);
    const admitted = validated.files.find((file) => file.kind === 'manifest');
    if (admitted?.state !== 'present') throw new Error('Expected a manifest');
    const bytes = admitted.base64;
    const bad = 'The W5 record port returned a bad capture.';
    expect(Reflect.set(admitted, 'base64', 'QR==')).toBe(false);
    expect(() =>
      Object.defineProperty(admitted, 'base64', { value: 'QR==' }),
    ).toThrow(TypeError);
    expect(admitted.base64).toBe(bytes);
    for (const copy of [{ ...admitted }, structuredClone(admitted)]) {
      expect(Reflect.set(copy, 'base64', 'QR==')).toBe(true);
      expect(() => validateW5RecordCaptureResult(withManifest(copy))).toThrow(
        bad,
      );
      expect(() =>
        validateW5RecordCaptureResult(withManifest(Object.freeze(copy))),
      ).toThrow(bad);
    }
    let current = bytes;
    const getter = { enumerable: true, get: (): string => current };
    const inherited = (): W5FileImage => {
      const image = { ...manifest, state: 'present' as const };
      Object.setPrototypeOf(
        image,
        Object.freeze(Object.defineProperty({}, 'base64', getter)),
      );
      return standIn<W5FileImage>(Object.freeze(image));
    };
    const computed = Object.freeze(
      Object.defineProperty({ ...admitted }, 'base64', getter),
    );
    for (const candidate of [computed, inherited()]) {
      current = bytes;
      validateW5RecordCaptureResult(withManifest(candidate));
      current = 'QR==';
      expect(() =>
        validateW5RecordCaptureResult(withManifest(candidate)),
      ).toThrow(bad);
    }
    current = bytes;
    const classified = inherited();
    const before = classifyW5FileProvenance(withManifest(classified), manifest);
    expect(before).toEqual(classifyW5FileProvenance(base, manifest));
    current = Buffer.from('{"changed":true}').toString('base64');
    const fresh = classifyW5FileProvenance(
      withManifest({ ...admitted, base64: current }),
      manifest,
    );
    expect(fresh).not.toEqual(before);
    expect(
      classifyW5FileProvenance(withManifest(classified), manifest),
    ).toEqual(fresh);
  });

  it('refuses a damaged answer and one over the size limit', async () => {
    await installStore();
    const manifest = { kind: 'manifest', workspaceId: 'a' } as const;
    const base = await host.capture({
      files: [{ kind: 'index' }, manifest],
      discoverWorkspaces: false,
    });
    const answer = (base64: string, key = 'k'): W5CaptureResult => ({
      ...base,
      files: base.files.map((file): W5FileImage =>
        file.kind === 'manifest'
          ? { ...manifest, state: 'present', base64 }
          : file,
      ),
      log: { ...base.log, revisions: { ...base.log.revisions, [key]: 1 } },
    });
    expect(() => validateW5RecordCaptureResult(answer('QR=='))).toThrow(
      'The W5 record port returned a bad capture.',
    );
    const size = (value: W5CaptureResult): number =>
      Buffer.byteLength(JSON.stringify(value));
    const limit = CORE_WORKSPACE_RECORDS_LIMITS.resultBytes;
    const padding = 'eHh4'.repeat(Math.floor((limit - size(answer(''))) / 4));
    const key = 'k'.repeat(1 + limit - size(answer(padding)));
    expect(size(answer(padding, key))).toBe(limit);
    const validated = validateW5RecordCaptureResult(answer(padding, key));
    const reassembled = (revisionKey: string): W5CaptureResult => ({
      ...validated,
      log: {
        ...validated.log,
        revisions: { ...base.log.revisions, [revisionKey]: 1 },
      },
    });
    for (const build of [
      (name: string): W5CaptureResult => answer(padding, name),
      reassembled,
    ]) {
      validateW5RecordCaptureResult(build(key));
      let refused: unknown;
      try {
        validateW5RecordCaptureResult(build(`${key}k`));
      } catch (error) {
        refused = error;
      }
      expect(isW5CaptureLimitRefusal(refused)).toBe(true);
    }
  });
});

describe('saving over a connection opened before the app claimed the background service', () => {
  let offersClaim: boolean;
  let claimed: boolean;
  let refuseReconnect: boolean;
  let claim: jest.Mock<Promise<void>, []>;
  let sent: boolean[];
  let opened: { closed: boolean }[];
  let limits: AbortController[];
  let port: ReturnType<typeof leaseElectronW5RecordPort>;
  const stub = (spy: jest.SpyInstance): jest.SpyInstance => spy;

  beforeEach(() => {
    offersClaim = true;
    claimed = refuseReconnect = false;
    claim = jest.fn(() => {
      claimed = true;
      return Promise.resolve();
    });
    [sent, opened, limits] = [[], [], []];
    let live: Promise<object>;
    const connect = async (state: { closed: boolean }): Promise<object> => {
      const proven = claimed;
      const client = await harness.connect();
      const manifest = {
        has: (kind: 'operations', name: string): boolean =>
          name === 'core.runtime.claimOwner'
            ? offersClaim
            : name === 'core.memory.snapshot.list'
              ? proven
              : client.manifest.has(kind, name),
      };
      const instruction: typeof client.instruction = (...args) => {
        sent.push(proven);
        return client.instruction(...args);
      };
      return {
        signal: client.signal,
        client: { ...client, manifest, instruction },
        lease: { state: 'active' },
        close: (): Promise<void> => {
          state.closed = true;
          return client.close();
        },
      };
    };
    const open = (): Promise<object> => {
      if (opened.at(-1)?.closed === false) return live;
      if (refuseReconnect) {
        refuseReconnect = false;
        return Promise.reject(new Error('The reconnect failed.'));
      }
      const state = { closed: false };
      opened.push(state);
      live = connect(state);
      return live;
    };
    stub(jest.spyOn(daemonHealth, 'getElectronDaemonHealth')).mockReturnValue({
      isLatched: () => false,
      setConsumerEnabled: () => undefined,
      setAutomaticRetry: (): (() => void) => () => undefined,
      noteFallback: () => undefined,
    });
    stub(
      jest.spyOn(daemonAccess, 'getElectronDaemonFilesContext'),
    ).mockResolvedValue({ authorityId: 'w6g', canonicalDataRoot: dir });
    stub(
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections'),
    ).mockReturnValue({ get: open });
    stub(jest.spyOn(daemonOwner, 'getDaemonOwnerSession')).mockImplementation(
      (): Promise<void> => claim(),
    );
    jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    port = leaseElectronW5RecordPort();
  });
  afterEach(() => {
    port.close();
    jest.restoreAllMocks();
  });

  async function save(): Promise<void> {
    const before = readFileSync(configPath(), 'utf8');
    const contents = before.includes('"manual"')
      ? before.replace('"manual"', '"last-updated"')
      : before.replace('"last-updated"', '"manual"');
    expect(contents).not.toBe(before);
    await expect(
      port.transport.commit({
        operation: 'claim',
        outcome: null,
        files: [
          {
            target: { kind: 'manifest', workspaceId: 'a' },
            previousFingerprint: createHash('sha256')
              .update(before)
              .digest('hex'),
            contents,
          },
        ],
        advance: [{ kind: 'workspace', workspaceId: 'a' }],
      }),
    ).resolves.toMatchObject({ status: 'applied' });
    expect(readFileSync(configPath(), 'utf8')).toBe(contents);
  }
  async function until(done: () => boolean): Promise<void> {
    for (const end = Date.now() + 10_000; !done() && Date.now() < end;)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done()).toBe(true);
  }

  it('claims it at the first save only, and sends each save once over one new connection', async () => {
    await port.transport.recovery();
    expect(claim).not.toHaveBeenCalled();
    await save();
    await save();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([true, true]);
    expect(opened).toEqual([{ closed: true }, { closed: false }]);
  });

  it.each<[string, () => void, number, boolean]>([
    [
      'the claim is refused',
      (): void => {
        claim.mockRejectedValue(new Error('Refused'));
      },
      2,
      false,
    ],
    [
      'the reconnect fails',
      (): void => {
        claim.mockImplementation(() => {
          refuseReconnect = true;
          return Promise.resolve();
        });
      },
      2,
      false,
    ],
    [
      'the new connection is not trusted either',
      (): void => {
        claim.mockResolvedValue();
      },
      2,
      false,
    ],
    [
      'an older service offers no claim',
      (): void => {
        offersClaim = false;
      },
      0,
      false,
    ],
    [
      'the connection is already trusted',
      (): void => {
        claimed = true;
      },
      0,
      true,
    ],
  ])(
    'still saves, claiming at most once a minute, when %s',
    async (_name, arrange, claims, trusted) => {
      arrange();
      const now = performance.now.bind(performance);
      let later = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => now() + later);
      await save();
      await save();
      expect(claim).toHaveBeenCalledTimes(Math.min(claims, 1));
      later = 60_000;
      await save();
      expect(claim).toHaveBeenCalledTimes(claims);
      expect(sent).toEqual([trusted, trusted, trusted]);
    },
  );

  it('stops waiting for the claim at the time limit, and reconnects only once the save it let through has ended', async () => {
    const running = Promise.withResolvers<void>();
    const claiming = Promise.withResolvers<void>();
    claim.mockImplementation(async () => {
      await claiming.promise;
      claimed = true;
    });
    const commit = host.commit.bind(host);
    jest.spyOn(host, 'commit').mockImplementationOnce(async (request) => {
      await running.promise;
      return commit(request);
    });
    const saving = save();
    await until(() => limits.length === 1);
    expect(sent).toEqual([]);
    limits[0]?.abort();
    await until(() => sent.length === 1);
    claiming.resolve();
    await until(() => claimed);
    expect(opened).toEqual([{ closed: false }]);
    running.resolve();
    await saving;
    await save();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([false, true]);
    expect(opened).toEqual([{ closed: true }, { closed: false }]);
  });

  it.each(['ends', 'fails'])(
    'once claimed, holds each new call until the running read %s, and fails a cancelled one at once',
    async (how) => {
      const running = Promise.withResolvers<void>();
      const recoveryReport = host.recoveryReport.bind(host);
      const reading = jest
        .spyOn(host, 'recoveryReport')
        .mockImplementationOnce(async () => {
          await running.promise;
          if (how === 'fails') throw new Error('The read failed.');
          return recoveryReport();
        });
      const captures = jest.spyOn(host, 'capture');
      const recovery = port.transport.recovery();
      const read =
        how === 'fails'
          ? expect(recovery).rejects.toMatchObject({
              payload: {
                kind: 'internal',
                message: 'The W5 record port call failed.',
              },
            })
          : expect(recovery).resolves.toBeDefined();
      await until(() => reading.mock.calls.length === 1);
      const saving = save();
      await until(() => claimed);
      limits[0]?.abort();
      const request: W5CaptureRequest = {
        files: [{ kind: 'index' }],
        discoverWorkspaces: false,
      };
      const cancel = new AbortController();
      const failures: unknown[] = [];
      const cancelled = port.transport
        .capture(request, cancel.signal)
        .catch((error: unknown) => failures.push(error));
      const next = port.transport.capture(
        request,
        new AbortController().signal,
      );
      const nothingSent = async (): Promise<void> => {
        for (let turn = 0; turn < 50; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
        expect([sent, captures.mock.calls]).toEqual([[], []]);
        expect(opened).toEqual([{ closed: false }]);
      };
      await nothingSent();
      expect(failures).toEqual([]);
      cancel.abort();
      await cancelled;
      expect(failures).toEqual([expect.any(CanopyClientError)]);
      await nothingSent();
      running.resolve();
      await read;
      await Promise.all([saving, next]);
      expect(sent).toEqual([true]);
      expect(captures).toHaveBeenCalledTimes(1);
      expect(opened).toEqual([{ closed: true }, { closed: false }]);
    },
  );
});

it('setting recovery files aside never leaves a partial copy, whenever it stops', async () => {
  const operationId = randomUUID();
  const journal = getW5DestructiveLifecycleDir();
  const quarantine = getW5QuarantinedLifecycleDir();
  mkdirSync(journal, { recursive: true });
  const entry = (state: string): string =>
    `${JSON.stringify({
      version: 1,
      operationId,
      operation: 'worktree-delete',
      workspaceId: 'a',
      worktreeId: oneId,
      directoryIdentity: null,
      state,
      steps: [],
      ownedPaths: [],
    })}\n`;
  const copies = new Map([
    [lifecycleJournalSlotName('a', oneId), entry('recovery-required')],
    [`${operationId}.json`, entry('completed')],
  ]);
  for (const [name, contents] of copies)
    writeFileSync(join(journal, name), contents);
  const sha256 = (text: string): string =>
    createHash('sha256').update(text).digest('hex');

  const seen: { name: string; text: string }[] = [];
  const problems: string[] = [];
  const look = async (): Promise<void> => {
    for (const folder of readdirSync(quarantine))
      if (!folder.startsWith('.'))
        for (const name of readdirSync(join(quarantine, folder)))
          seen.push({
            name,
            text: readFileSync(join(quarantine, folder, name), 'utf8'),
          });
    problems.push(
      ...(await inspectSetAsideRecordFolders('a', oneId)).unreadable,
    );
  };
  const inside = (path: unknown): path is string =>
    typeof path === 'string' && path.startsWith(quarantine);
  const { writeFile, appendFile, rename: move } = fsPromises;
  let halves = 0;
  const writes = jest
    .spyOn(fsPromises, 'writeFile')
    .mockImplementation(async (path, data, options) => {
      if (!inside(path) || !(typeof data === 'string' || Buffer.isBuffer(data)))
        return writeFile(path, data, options);
      const bytes = Buffer.from(data);
      const half = Math.floor(bytes.length / 2);
      await writeFile(path, bytes.subarray(0, half), options);
      if (half) halves += 1;
      await look();
      if (half) await appendFile(path, bytes.subarray(half));
      await look();
    });
  const moves = jest
    .spyOn(fsPromises, 'rename')
    .mockImplementation(async (source, destination) => {
      if (inside(destination)) await look();
      await move(source, destination);
      if (inside(destination)) await look();
    });
  let moved: string[];
  try {
    moved = await withExclusiveLifecycleJournalAccess(async () => {
      const folder = await createSetAsideRecordFolder(
        setAsideHost(),
        {
          version: 1,
          operationId,
          workspaceId: 'a',
          worktreeId: oneId,
          revision: sha256([...copies.values()].join('')),
          copies: [...copies].map(([name, contents]) => ({
            name,
            sha256: sha256(contents),
            size: Buffer.byteLength(contents),
          })),
        },
        { renamed: false },
      );
      const paths: string[] = [];
      for (const [name, contents] of copies)
        paths.push(
          await moveReadableLifecycleJournalFileIntoRecord(
            setAsideHost(),
            folder,
            name,
            Buffer.from(contents),
            { renamed: false },
          ),
        );
      return paths;
    });
  } finally {
    writes.mockRestore();
    moves.mockRestore();
  }
  expect(moved.map((path) => basename(path))).toEqual([...copies.keys()]);
  const folder = join(quarantine, dirname(moved[0] ?? ''));
  const whole = new Map([
    ...copies,
    [
      SET_ASIDE_RECORD_FILE,
      readFileSync(join(folder, SET_ASIDE_RECORD_FILE), 'utf8'),
    ],
  ]);
  for (const [name, text] of whole)
    expect(readFileSync(join(folder, name), 'utf8')).toBe(text);
  expect(problems).toEqual([]);
  expect(
    seen.filter(({ name, text }) => text !== '' && text !== whole.get(name)),
  ).toEqual([]);
  expect(halves).toBeGreaterThan(0);
});

describe('renaming a worktree branch', () => {
  const operation = 'core.worktree.branch.rename';

  function renameClient(
    dispatch: (params: unknown) => Promise<unknown>,
  ): DaemonBranchRenameClient {
    return {
      signal: new AbortController().signal,
      manifest: { has: () => true },
      instruction: async (_name: string, params: unknown): Promise<never> =>
        standIn<never>(Object.assign({}, await dispatch(params))),
    };
  }

  function renamer(client: DaemonBranchRenameClient): {
    key: string;
    run: (request?: object) => Promise<unknown>;
    refreshed: () => number;
  } {
    let refreshed = 0;
    const route = createDaemonBranchRenameRoute({
      reachable: () => true,
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
      afterWrite: () => {
        refreshed += 1;
        return Promise.resolve();
      },
    });
    const key = randomUUID();
    return {
      key,
      run: (request) =>
        route.run({
          workspaceId: 'a',
          worktreeId: oneId,
          branchName: 'next-branch',
          _meta: { idempotencyKey: key },
          ...request,
        }),
      refreshed: () => refreshed,
    };
  }

  function throughService(
    git: () => Promise<void>,
    guard?: () => Promise<undefined>,
  ): ReturnType<typeof renamer> {
    const handler = createW5HostedBranchRenameModule({
      host,
      pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
      ...(guard && { guard }),
      branchRenameGit: { rename: git },
    }).handlers.instructions[operation];
    return renamer(
      renameClient(async (params) => {
        try {
          return await handler(params, {
            requestId: 'req-1',
            caller: { ...windowCaller, grants: ['core.worktree.write'] },
            metadata: {},
            signal: new AbortController().signal,
          });
        } catch (error) {
          throw new CanopyClientError(
            translateCanopyHandlerError(
              CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[operation],
              error,
            ).payload,
          );
        }
      }),
    );
  }

  const gitError = (
    kind: 'invalid_argument' | 'conflict' | 'failed_precondition' | 'cancelled',
    extra: object = {},
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind,
      message: 'Git refused.',
      retry: { kind: 'never' },
      ...extra,
    });

  it.each([
    [
      'the name is invalid',
      gitError('invalid_argument', { code: 'worker.git.branch.invalidName' }),
      { reason: 'invalid-branch-name' },
    ],
    [
      'the name is taken',
      gitError('conflict', { code: 'worker.git.branch.nameUnavailable' }),
      { reason: 'branch-unavailable' },
    ],
    [
      'the checkout is unavailable',
      gitError('failed_precondition', {
        code: 'worker.git.branch.scopeUnsupported',
      }),
      { reason: 'checkout-unavailable' },
    ],
    [
      'the worktree is being removed',
      gitError('failed_precondition', { details: { fence: 'held' } }),
      { payload: { kind: 'failed_precondition', details: { fence: 'held' } } },
    ],
  ])(
    'changes nothing and can be tried again when %s',
    async (_why, error, refused) => {
      const before = listText();
      const git = jest.fn(() => Promise.resolve()).mockRejectedValueOnce(error);
      const { run, refreshed } = throughService(git);
      const failure = await run().catch((caught: unknown) => caught);
      expect(failure).toMatchObject(refused);
      if ('reason' in refused && refused.reason !== 'checkout-unavailable')
        expect(readErrorClassification(failure)?.code).toBe(
          'input.not_accepted',
        );
      expect(refreshed()).toBe(0);
      expect(listText()).toBe(before);
      expect(await run()).toMatchObject({ branchName: 'next-branch' });
      expect(refreshed()).toBe(1);
      expect(listText()).toContain('next-branch');
    },
  );

  it.each([
    ['project', { workspaceId: 'gone' }, { reason: 'not-found' }],
    ['worktree', { worktreeId: randomUUID() }, { reason: 'not-found' }],
    [
      'writable project',
      { workspaceId: 'shared-container-viewer' },
      { reason: 'read-only-scope' },
    ],
    [
      'current version',
      { expectedRevision: 5 },
      { payload: { kind: 'conflict', code: 'core.worktree.revisionConflict' } },
    ],
  ])('never reaches Git without a %s', async (_missing, request, refused) => {
    const git = jest.fn(() => Promise.resolve());
    const { run, refreshed } = throughService(git);
    await expect(run(request)).rejects.toMatchObject(refused);
    expect(git).not.toHaveBeenCalled();
    expect(refreshed()).toBe(0);
  });

  it('never reaches Git when the project configuration is refused', async () => {
    const git = jest.fn(() => Promise.resolve());
    const { run, refreshed } = throughService(git, () =>
      Promise.reject(gitError('failed_precondition')),
    );
    await expect(run()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(git).not.toHaveBeenCalled();
    expect(refreshed()).toBe(0);
  });

  const withoutRow = (): string =>
    JSON.stringify({ version: 2, worktrees: [] });
  it.each<[string, () => Promise<void> | void]>([
    [
      'the worktree disappears',
      (): void => writeFileSync(listPath(), withoutRow()),
    ],
    [
      'another save lands',
      async (): Promise<void> => {
        await installStore();
        await rename('elsewhere');
      },
    ],
  ])(
    'asks for recovery when Git renamed the branch and %s',
    async (_why, meanwhile) => {
      const git = jest.fn(async () => meanwhile());
      const { run, refreshed } = throughService(git);
      const recovery = {
        payload: {
          kind: 'failed_precondition',
          code: 'core.worktree.recoveryRequired',
        },
      };
      await expect(run({ expectedRevision: 0 })).rejects.toMatchObject(
        recovery,
      );
      expect(refreshed()).toBe(1);
      await expect(run({ expectedRevision: 0 })).rejects.toMatchObject(
        recovery,
      );
      expect(git).toHaveBeenCalledTimes(1);
    },
  );

  it('says the rename may have finished when its answer is uncertain, and refreshes', async () => {
    const unknown = (idempotencyKey: string): object =>
      sameKey({
        code: 'core.worktree.branchRename.outcomeUnknown',
        details: { effects: 'unknown', idempotencyKey },
      });
    const stopped = throughService(() => Promise.reject(gitError('cancelled')));
    await expect(stopped.run()).rejects.toMatchObject(unknown(stopped.key));
    expect(stopped.refreshed()).toBe(1);
    for (const kind of [
      'internal',
      'cancelled',
      'deadline_exceeded',
      'unavailable',
    ] as const) {
      const lost = renamer(
        renameClient(() =>
          Promise.reject(
            new CanopyClientError({
              kind,
              message: 'Lost.',
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      await expect(lost.run()).rejects.toMatchObject(unknown(lost.key));
      expect(lost.refreshed()).toBe(1);
    }
  });

  async function duringOutage<T>(
    outage: 'latched' | 'host_unavailable' | 'connection_lost',
    body: () => Promise<T>,
    routed = true,
  ): Promise<T> {
    const access = await import('../../canopy-runtime/electron-daemon-access');
    const health = await import('../../canopy-runtime/electron-daemon-health');
    const { markUnreachable } =
      await import('../../canopy-runtime/electron-daemon-connection');
    const { registerDesktopDaemonBranchRenameRoute } =
      await import('../../canopy-runtime/electron-daemon-branch-rename-access');
    const noteFallback = jest.fn();
    const get = jest.fn((): Promise<never> =>
      Promise.reject(
        markUnreachable(new Error('ECONNREFUSED'), 'connection_lost'),
      ),
    );
    const spies = [
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue(
        standIn<ReturnType<typeof health.getElectronDaemonHealth>>({
          isLatched: () => outage === 'latched',
          setConsumerEnabled: () => undefined,
          noteFallback,
        }),
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          outage === 'host_unavailable'
            ? Promise.reject(new Error('daemon host setup failed'))
            : standIn(Promise.resolve({ authorityId: 'daemon-auth' })),
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue(
        standIn<ReturnType<typeof access.getElectronDaemonConnections>>({
          get,
        }),
      ),
    ];
    const unregister = registerDesktopDaemonBranchRenameRoute();
    try {
      const result = await body();
      expect(get).toHaveBeenCalledTimes(
        routed && outage === 'connection_lost' ? 1 : 0,
      );
      expect(noteFallback.mock.calls).toEqual(
        !routed || outage === 'latched'
          ? []
          : [['worktree_branch_renames', outage]],
      );
      return result;
    } finally {
      unregister();
      for (const spy of spies) spy.mockRestore();
    }
  }

  it.each(['latched', 'host_unavailable', 'connection_lost'] as const)(
    'tells the window the background service is unavailable and renames nothing (%s)',
    async (outage) => {
      const electron = await import('electron');
      const { registerWorktreeHandlers } = await import('../../ipc/worktrees');
      const lifecycle =
        await import('../../canopy-runtime/workspace-lifecycle-dispatch');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest.spyOn(electron.ipcMain, 'handle').mockImplementation(
        standIn(
          (
            channel: string,
            handler: (event: unknown, request: unknown) => Promise<unknown>,
          ) => {
            handlers.set(channel, handler);
          },
        ),
      );
      registerWorktreeHandlers(() => null, {
        dispatcher: standIn({
          instruction: async () => {
            const projection =
              lifecycle.takeWorkspaceLifecycleProjection(operation);
            if (!projection) throw new Error('unexpected instruction');
            return lifecycle.answerWorkspaceLifecycleProjection(projection);
          },
        }),
        resolveCaller: () => windowCaller,
      });
      handle.mockRestore();
      const before = listText();
      const { renameWorktreeBranch } =
        await import('../worktree-branch-rename');
      const renameCheckoutBranch = jest.fn((): Promise<void> =>
        Promise.resolve(),
      );
      const idempotencyKey = randomUUID();
      await duringOutage(outage, async (): Promise<void> => {
        await expect(
          renameWorktreeBranch(
            {
              source: 'desktop',
              workspaceId: 'a',
              worktreeId: oneId,
              newBranchName: 'renamed',
              idempotencyKey,
            },
            { renameCheckoutBranch },
            windowCaller,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { idempotencyKey, reason: outage, effects: 'none' },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(renameCheckoutBranch).not.toHaveBeenCalled();
      });
      const failure = await duringOutage(outage, () =>
        Promise.resolve(
          handlers.get(IPC_CHANNELS.worktreeRenameBranch)?.(
            { sender: { id: 1, isDestroyed: () => false } },
            { projectId: 'a', worktreeId: oneId, newBranchName: 'renamed' },
          ),
        ).catch((error: unknown) => error),
      );
      if (!(failure instanceof Error)) throw new Error('The rename succeeded');
      const shown = decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.worktreeRenameBranch,
          `${failure.name}: ${failure.message}`,
        ),
      );
      expect(shown?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(shown?.operationFailure).toEqual({
        status: 'unavailable',
        code: BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE,
        retry: { kind: 'same_idempotency_key' },
        effects: 'none',
      });
      expect(listText()).toBe(before);
    },
  );

  it.each([
    undefined,
    {
      ...windowCaller,
      principalId: 'local-desktop-agent',
      clientInstanceId: 'agent-action:1',
    },
  ])('leaves an agent or internal rename to the app itself', async (caller) => {
    const request = {
      source: 'desktop',
      workspaceId: 'a',
      worktreeId: oneId,
      newBranchName: 'renamed',
    } as const;
    expect(
      await duringOutage(
        'latched',
        () => routeWorktreeBranchRename(request, caller),
        false,
      ),
    ).toBeUndefined();
  });
});

registerW5ListFailClosedSuite();
registerPromptFileRouteSuite();
registerW5LiveStateResponderSuite();
registerW5DestructiveJournalUnreachableSuite();
registerDaemonHeldRemovalSuite();
registerWorkspaceContextDaemonOwnerSuite();
