import { createW5RecordHostPort } from '@canopy/core-runtime/node/w5/record-port';
import { createW5CommittedReadCache } from '@canopy/core-runtime/node/w5/committed-read-cache';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import {
  CanopyOperationError,
  createRuntimeProfileGraph,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  translateCanopyHandlerError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { serveCanopyControlStream } from '@canopy/core-runtime/node/daemon/control-plane';
import {
  createW5HostedWorktreeSettingsModule,
  W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
  W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
  W5_HOSTED_RETENTION_OPERATIONS,
  W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import { duplexPair } from 'node:stream';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  type W5CommitLogHostPort,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import { createW5HostedBranchRenameModule } from '@canopy/core-runtime/node/w5/workspace-metadata/branch-rename-module';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_LIMITS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE,
  createDaemonBranchRenameRoute,
  routeWorktreeBranchRename,
  type DaemonBranchRenameClient,
} from '../daemon-worktree-branch-rename-route';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { WorktreeBranchRenameRefusedError } from '../worktree-branch-rename';
import { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/file-store';
import { registerPromptFileRouteSuite } from './prompt-file-route-suite';
import { registerW5ListFailClosedSuite } from './w5-list-fail-closed-suite';
import { registerW5LiveStateResponderSuite } from './w5-live-state-responder-suite';
import { registerDaemonHeldRemovalSuite } from './daemon-held-removal-suite';
import { registerW5DestructiveJournalUnreachableSuite } from './w5-destructive-journal-unreachable-suite';
import { registerWorkspaceContextDaemonOwnerSuite } from './workspace-context-daemon-owner-suite';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as AccountCatalog from '../../mcp/account-catalog';
import type * as TsxWorkerThreads from '../../ledger/__tests__/fixtures/tsx-worker-threads';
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

import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';
import {
  createW5BoundaryFixture,
  legacyWorktreeId,
} from './fixtures/w5-boundary-fixture';
import {
  byteStream,
  startW5DaemonRecordHarness,
  W5_RECORD_TEST_AUTH,
} from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
import { W5CommitLogHost } from '../../w5-commit-log/commit-log-host';
import { guardW5RecordPortCalls } from '../../canopy-runtime/w5-record-port-guard';
import { __setDesktopW5FileStoreForTests } from '../w5-commit-log-file-store';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
  w5RecordPortTransportOver,
  type W5RecordPortClient,
} from '../w5-daemon-record-store';
import { nodeW5FileStore } from '../w5-file-store';
import { __resetSidebarItemsStateForTests } from '../sidebar-items';
import {
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
} from '../paths';
import {
  inspectSetAsideRecordFolders,
  lifecycleJournalSlotName,
  SET_ASIDE_RECORD_FILE,
  withExclusiveLifecycleJournalAccess,
  type SetAsideRecord,
} from '../w5-destructive-recovery';
import {
  setAsideHost,
  createSetAsideRecordFolder,
  moveReadableLifecycleJournalFileIntoRecord,
} from '../w5-lifecycle-journal-review';
import {
  getWorkspaceWorktreeCreatedAt,
  isWorkspaceWorktreeCurrent,
  markWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktrees,
  setWorktreeRegistryReconciler,
  updateWorkspaceWorktrees,
  writeWorkspaceConfig,
  writeWorkspaceWorktrees,
  prepareDaemonLegacyAccountSave,
  prepareDaemonPluginDefaultsSave,
  setBeforeProjectPluginDefaultsChangeHandler,
  NORMALIZE_PROJECT_CHATS,
  PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED,
} from '../workspace-persistence';
import { prepareCoworkSettingsDaemonSave } from '../cowork-workspace-crud';
import {
  prepareLegacyMcpAccountAdd,
  type WorkspacePluginsChange,
} from '../workspace-plugin-defaults';
import {
  admitCoworkPluginDefaults,
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  routeCoworkSettingsUpdate,
  routeWorkspacePluginDefaultsUpdate,
  sendWorkspaceRetentionUpdate,
  type DaemonWorktreeSettingsClient,
} from '../daemon-worktree-settings-route';
import { ELECTRON_DAEMON_DEFINITIONS } from '../../canopy-runtime/electron-daemon-host';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import type {
  WorkspaceConfigFile,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type {
  W5CaptureFile,
  W5CaptureRequest,
  W5CaptureResult,
  W5FileImage,
} from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import {
  isW5CaptureLimitRefusal,
  validateW5RecordCaptureResult,
} from '@canopy/core-runtime/node/w5/record-port/capture-result';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  classifyW5FileProvenance,
  classifyW5RevisionEligibility,
} from '@canopy/core-runtime/node/w5/commit-log/eligibility';
import {
  createW5CommittedProjection,
  type W5CommittedProjection,
} from '@canopy/core-runtime/node/w5/committed-projection';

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
let sent: (keyof W5RecordPortTransport)[];

const listPath = (): string => join(root, 'a', 'worktrees.json');

function recording(transport: W5RecordPortTransport): W5RecordPortTransport {
  const record = <R>(
    method: keyof W5RecordPortTransport,
    call: () => Promise<R>,
  ): Promise<R> => {
    sent.push(method);
    return call();
  };
  return {
    capture: (request, ...args) =>
      record('capture', () => transport.capture(request, ...args)),
    recovery: () => record('recovery', () => transport.recovery()),
    commit: (request) => record('commit', () => transport.commit(request)),
    lookupReceipt: (receipt) =>
      record('lookupReceipt', () => transport.lookupReceipt(receipt)),
    listReservations: () =>
      record('listReservations', () => transport.listReservations()),
    reserve: (params) => record('reserve', () => transport.reserve(params)),
    updateReservationDiagnostics: (params) =>
      record('updateReservationDiagnostics', () =>
        transport.updateReservationDiagnostics(params),
      ),
    releaseReservation: (reservationId) =>
      record('releaseReservation', () =>
        transport.releaseReservation(reservationId),
      ),
    markReservationRecoveryRequired: (params) =>
      record('markReservationRecoveryRequired', () =>
        transport.markReservationRecoveryRequired(params),
      ),
  };
}

async function installGuardedStore(): Promise<void> {
  connection = await harness.connect();
  const store = createW5DaemonRecordStore({
    root,
    transport: recording(
      w5RecordPortTransportOver(
        guardW5RecordPortCalls({
          connect: () => Promise.resolve(connection),
          owner: owner.signal,
        }),
      ),
    ),
  });
  restore = installW5DaemonRecordStoreForTests(store);
}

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
  sent = [];
  restore = (): void => undefined;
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

function refusedResend(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: DAEMON_LEASE_REQUIRED_MESSAGE,
    referenceId: 'ERR-12345678',
    retry: { kind: 'never' },
  });
}

const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
function gate(): { readonly open: () => void; readonly wait: Promise<void> } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}
const workspaceId = 'a';
const retry = {
  payload: {
    kind: 'unavailable',
    retry: { kind: 'same_request' },
    details: { effects: 'none' },
  },
};
const keyed = (idempotencyKey: string): object => ({
  payload: {
    kind: 'unavailable',
    retry: { kind: 'same_idempotency_key' },
    details: { idempotencyKey },
  },
});
function settingsRoute(
  session: () => Promise<DaemonWorktreeSettingsClient>,
  afterSave?: () => Promise<void>,
  platform: 'win32' | 'linux' = 'linux',
): ReturnType<typeof createDaemonWorktreeSettingsRoute> {
  return createDaemonWorktreeSettingsRoute({
    platform,
    session,
    unreachableReason: () => (platform === 'win32' ? 'host_unavailable' : null),
    readWorktreeRevision: () => Promise.resolve(null),
    ...(afterSave && { afterSave }),
  });
}
const settingsSession =
  (
    instruction: DaemonWorktreeSettingsClient['instruction'],
    advertised = true,
  ) =>
  (): Promise<DaemonWorktreeSettingsClient> =>
    Promise.resolve({
      instruction,
      signal: new AbortController().signal,
      manifest: { has: () => advertised },
    });
it('guards plugin and legacy decisions against one manifest and replays only the original save', async () => {
  await installGuardedStore();
  const initial = { collectionIds: ['old'], skillRefs: [], pluginRefs: [] };
  const selections = { ...initial, collectionIds: ['next'] };
  await writeWorkspaceConfig('a', {
    version: 1,
    type: 'multi-repo',
    repos: [],
    defaultPluginSelections: initial,
  });
  const path = join(root, 'a', 'workspace.json');
  const original = readFileSync(path, 'utf8');
  const normalize = jest.fn((): Promise<void> => Promise.resolve());
  setBeforeProjectPluginDefaultsChangeHandler(normalize);
  const hash = createHash('sha256').update(original).digest('hex');
  for (const [change, required] of [
    [null, true],
    [(): null => null, false],
    [initial, false],
    [(): typeof initial => initial, false],
    [selections, true],
    [(): typeof selections => selections, true],
  ] as const) {
    normalize.mockClear();
    await expect(prepareDaemonPluginDefaultsSave('a', change)).resolves.toBe(
      hash,
    );
    expect(normalize).toHaveBeenCalledTimes(required ? 1 : 0);
  }
  expect(normalize).toHaveBeenCalledWith(
    'a',
    expect.objectContaining({ collectionIds: ['old'] }),
    undefined,
  );
  for (const change of [null, selections]) {
    normalize.mockRejectedValueOnce(new Error('private storage detail'));
    await expect(prepareDaemonPluginDefaultsSave('a', change)).rejects.toThrow(
      PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED,
    );
  }
  normalize.mockClear();
  for (const decision of [null, initial])
    await expect(
      prepareDaemonLegacyAccountSave('a', () => decision, selections),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  expect(normalize).not.toHaveBeenCalled();
  await expect(
    prepareDaemonLegacyAccountSave('a', () => selections, selections),
  ).resolves.toBe(hash);
  expect(normalize).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, 'utf8')).toBe(original);
  const instruction = jest
    .fn()
    .mockRejectedValueOnce(new Error('reply lost'))
    .mockRejectedValueOnce(refusedResend())
    .mockResolvedValue({ workspaceId: 'a', written: true });
  const session = settingsSession(instruction);
  const afterSave = jest.fn(() => Promise.resolve());
  const clear = registerDaemonWorktreeSettingsRoute(
    settingsRoute(session, afterSave, 'win32'),
  );
  const request = {
    workspaceId: 'a',
    change: { kind: 'setDefaults', defaultPluginSelections: selections },
  };
  const prepare = jest.fn(() =>
    prepareDaemonPluginDefaultsSave('a', selections),
  );
  const save = (): Promise<unknown> =>
    routeWorkspacePluginDefaultsUpdate(request, windowCaller, prepare);
  try {
    await expect(save()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      },
    });
    await expect(save()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        referenceId: 'ERR-12345678',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    await expect(save()).resolves.toMatchObject({ written: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(instruction).toHaveBeenCalledTimes(3);
    for (const call of instruction.mock.calls.slice(1))
      expect(call).toEqual(instruction.mock.calls[0]);
    instruction.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'conflict',
        message: 'changed',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      }),
    );
    await expect(save()).rejects.toMatchObject({
      payload: { kind: 'conflict' },
    });
    expect(afterSave).toHaveBeenCalledTimes(2);
  } finally {
    clear();
  }
  const update = {
    operation: 'core.workspace.plugins.update',
    workspaceId,
  } as const;
  for (const [connect, payload] of [
    [settingsSession(instruction, false), { kind: 'capability_unavailable' }],
    [
      (): Promise<never> => Promise.reject(new Error('offline')),
      { kind: 'unavailable', details: { idempotencyKey: 'original-key' } },
    ],
  ] as const) {
    await expect(
      settingsRoute(connect, undefined, 'win32').send(
        update,
        () => {
          throw new Error('in-process decision');
        },
        'original-key',
      ),
    ).rejects.toMatchObject({ payload });
  }
  const start = gate(),
    finish = gate();
  const settling = settingsRoute(
    session,
    () => {
      start.open();
      return finish.wait;
    },
    'win32',
  );
  const answered = jest.fn();
  const saving = settling
    .send(
      update,
      () => (): Promise<unknown> => Promise.resolve({ written: true }),
      'key',
    )
    .then(answered);
  await start.wait;
  expect(answered).not.toHaveBeenCalled();
  finish.open();
  await saving;
  expect(answered).toHaveBeenCalled();
});
it('reports an outage when the control plane refuses settings writes before lease acquisition', async () => {
  const authorityId = LOCAL_DESKTOP_AUTHORITY_ID;
  const runtime = createRuntimeProfileGraph({
    profile: 'core+worker',
    identity: { runtimeId: 'settings-test', hostId: 'local', authorityId },
    modules: [
      createW5HostedWorktreeSettingsModule({
        host,
        pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
      }),
    ],
    principalFor: () => 'interface',
    phaseDeadlineMs: 5_000,
  });
  await runtime.start();
  const [wire, server] = duplexPair();
  const operations = [
    ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
    ...W5_HOSTED_RETENTION_OPERATIONS,
    ...W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
    ...W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
  ];
  const caller = windowCaller;
  const session = serveCanopyControlStream({
    stream: byteStream(server),
    auth: W5_RECORD_TEST_AUTH,
    dispatcher: runtime.dispatcher,
    operations: runtime.operations,
    leaseBoundOperations: operations,
    sameKeyFencedOperations: operations,
    caller: {
      ...caller,
      clientInstanceId: 'electron-main:worktree-settings',
      grants: [
        'core.runtime.read',
        'core.worktree.write',
        'core.workspace.write',
        'core.workspace.retention.write',
        'core.workspace.plugins.write',
        'core.workspace.cowork.write',
      ],
    },
    obligations: { hold: () => (): void => undefined },
    buildVersion: 'test',
  });
  try {
    const client = await createCanopyClient({
      connection: await createCanopyFramedConnection(wire, {
        role: 'client',
        auth: W5_RECORD_TEST_AUTH,
      }),
      clientName: 'settings-test',
      clientVersion: '1',
      definitions: ELECTRON_DAEMON_DEFINITIONS,
    });
    const afterSave = jest.fn();
    const route = settingsRoute(() => Promise.resolve(client), afterSave);
    const clear = registerDaemonWorktreeSettingsRoute(route);
    try {
      const operation = 'core.worktree.reorder';
      await expect(
        route.send(
          { operation, workspaceId },
          () =>
            (peer, options): Promise<unknown> =>
              peer.instruction(
                operation,
                {
                  workspaceId,
                  activeWorktreeId: 'one',
                  overWorktreeId: 'two',
                  _meta: options.metadata,
                },
                options,
              ),
        ),
      ).rejects.toMatchObject(retry);
      const retention = { workspaceId, patch: { archiveRetentionDays: 14 } };
      await expect(
        sendWorkspaceRetentionUpdate(retention),
      ).rejects.toMatchObject(retry);
      await expect(
        sendWorkspaceRetentionUpdate({
          ...retention,
          idempotencyKey: 'forwarded',
        }),
      ).rejects.toMatchObject(keyed('forwarded'));
      const change = {
        kind: 'setDefaults',
        defaultPluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
      };
      const prepare = (): Promise<string> => Promise.resolve('a'.repeat(64));
      await expect(
        routeWorkspacePluginDefaultsUpdate(
          { workspaceId, change, idempotencyKey: 'plugins' },
          caller,
          prepare,
        ),
      ).rejects.toMatchObject(keyed('plugins'));
      await expect(
        admitCoworkPluginDefaults(workspaceId, caller)(change, prepare),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh' },
          details: { effects: 'unknown' },
        },
      });
      const settings = { description: 'Updated' };
      await expect(
        routeCoworkSettingsUpdate(
          {
            workspaceId,
            settings,
            idempotencyKey: 'cowork',
            prepareSettings: () => Promise.resolve(settings),
          },
          caller,
          (_reason, message) => new Error(message),
        ),
      ).rejects.toMatchObject(keyed('cowork'));
      expect(afterSave).not.toHaveBeenCalled();
    } finally {
      clear();
      await client.close();
    }
  } finally {
    await session.close();
    await runtime.shutdown('test');
  }
});

it('distinguishes a missing lease, a missing row and a lost answer on settings and Work Entry writes', async () => {
  const lease = {
    kind: 'not_found',
    message: DAEMON_LEASE_REQUIRED_MESSAGE,
    retry: { kind: 'never' },
  } as const;
  const instruction = jest.fn().mockRejectedValue(new CanopyClientError(lease));
  const afterSave = jest.fn();
  const route = settingsRoute(settingsSession(instruction), afterSave);
  const prepare = (): typeof instruction => instruction;
  const save = (): Promise<unknown> =>
    route.send({ operation: 'core.worktree.update', workspaceId }, prepare);
  await expect(save()).rejects.toMatchObject(retry);
  for (const operation of [
    'core.worktree.reorder',
    'core.workEntry.update',
    'core.workEntry.reorder',
  ] as const)
    await expect(
      route.send({ operation, workspaceId }, prepare),
    ).rejects.toMatchObject(retry);
  await expect(
    route.sendStrict(
      { operation: 'core.workEntry.create', workspaceId },
      prepare,
      'create',
    ),
  ).rejects.toMatchObject(retry);
  const remove = (): Promise<unknown> =>
    route.sendStrict(
      { operation: 'core.workEntry.delete', workspaceId },
      prepare,
      'remove',
    );
  instruction.mockRejectedValue(new CanopyOperationError(lease));
  const refusal = await remove().catch((error: unknown) => error);
  expect(refusal).toMatchObject({
    payload: {
      kind: 'unavailable',
      retry: { kind: 'after_refresh' },
      details: { effects: 'unknown' },
    },
  });
  expect(readErrorClassification(refusal)?.code).toBe('external.state_changed');
  for (const missing of [
    { ...lease, message: 'Work Entry not found.' },
    { ...lease, code: 'core.workEntry.notFound' as const },
  ]) {
    instruction.mockRejectedValue(new CanopyClientError(missing));
    await expect(remove()).rejects.toMatchObject({ payload: missing });
  }
  expect(instruction).toHaveBeenCalledTimes(8);
  expect(afterSave).not.toHaveBeenCalled();
  for (const message of [
    'The client lease expired.',
    DAEMON_LEASE_REQUIRED_MESSAGE,
  ]) {
    instruction.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        message,
        retry: { kind: 'same_idempotency_key' },
      }),
    );
    await expect(save()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'after_refresh' } },
    });
  }
  expect(afterSave).toHaveBeenCalledTimes(2);
});

describe('an unchanged worktree list across read cache versions (CAN-6897)', () => {
  const MANIFEST = { kind: 'manifest', workspaceId: 'a' } as const;
  const WORKSPACE = { kind: 'workspace', workspaceId: 'a' } as const;
  const CONFIG: WorkspaceConfigFile = {
    version: 1,
    type: 'multi-repo',
    repos: [],
  };
  let projection: W5CommittedProjection;
  let store: ReturnType<typeof createW5DaemonRecordStore>;

  beforeEach(async () => {
    const client = await harness.connect();
    projection = createW5CommittedProjection();
    store = createW5DaemonRecordStore({
      root,
      transport: w5RecordPortTransportOver((call) => call.run(client)),
      projection,
    });
    restore = installW5DaemonRecordStoreForTests(store);
  });

  const WORKTREES = { kind: 'worktrees', workspaceId: 'a' } as const;
  const FILES: readonly W5CaptureFile[] = [
    { kind: 'index' },
    MANIFEST,
    WORKTREES,
  ];
  const LIST: W5CaptureRequest = { files: FILES, discoverWorkspaces: false };
  const RETAINED_ROWS = 2;
  const CREATED_AT = '2026-11-01T00:00:00.000Z';

  function retainedRow(ordinal: number): WorktreeData {
    const id = `retained-${String(ordinal).padStart(3, '0')}`;
    return {
      uuid: deriveWorktreeUuid('a', id, CREATED_AT),
      displayName: id,
      branchName: `branch-${id}`,
      createdAt: CREATED_AT,
    };
  }

  async function storeCapture(
    request: W5CaptureRequest,
  ): Promise<W5CaptureResult> {
    if (!store.capture) throw new Error('The daemon-backed store captures');
    return (await store.capture(request)).capture;
  }

  async function serveList(): Promise<W5CaptureResult> {
    await projection.refill(storeCapture);
    const served = projection.serve(LIST);
    if (served.status !== 'served')
      throw new Error(`The list request was ${served.status}`);
    for (const file of FILES) classifyW5FileProvenance(served.capture, file);
    return served.capture;
  }

  function isHash(value: unknown): value is Hash {
    return (
      typeof value === 'object' &&
      value !== null &&
      'update' in value &&
      'digest' in value
    );
  }

  function watchEncoding(base64: string): {
    count: () => number;
    restore: () => void;
  } {
    const bytes = Buffer.from(base64, 'base64');
    const encode = jest.spyOn(Buffer.prototype, 'toString');
    return {
      count: () =>
        encode.mock.calls.filter(([encoding], i) => {
          const buffer: unknown = encode.mock.contexts[i];
          return (
            encoding === 'base64' &&
            Buffer.isBuffer(buffer) &&
            bytes.equals(buffer)
          );
        }).length,
      restore: () => encode.mockRestore(),
    };
  }

  async function serveRetainedList(
    image: W5FileImage & { state: 'present' },
  ): Promise<W5CaptureResult> {
    const prototype: unknown = Object.getPrototypeOf(createHash('sha256'));
    if (!isHash(prototype)) throw new Error('Expected a Hash prototype');
    const bytes = Buffer.from(image.base64, 'base64');
    const stringify = jest.spyOn(JSON, 'stringify');
    const update = jest.spyOn(prototype, 'update');
    const encoding = watchEncoding(image.base64);
    try {
      const served = await serveList();
      const holdsList = (value: unknown): boolean =>
        value === image ||
        (typeof value === 'object' &&
          value !== null &&
          'files' in value &&
          Array.isArray(value.files) &&
          value.files.includes(image));
      const serialized = stringify.mock.calls.filter(([value]) =>
        holdsList(value),
      ).length;
      const hashed = update.mock.calls.filter(
        ([data]) => Buffer.isBuffer(data) && bytes.equals(data),
      ).length;
      expect({ serialized, hashed, reencoded: encoding.count() }).toEqual({
        serialized: 0,
        hashed: 0,
        reencoded: 0,
      });
      return served;
    } finally {
      encoding.restore();
      update.mockRestore();
      stringify.mockRestore();
    }
  }

  test('a retained list has the same provenance and revision eligibility as a fresh capture', async () => {
    await writeWorkspaceConfig('a', { ...CONFIG });
    await writeWorkspaceWorktrees(
      'a',
      Array.from({ length: RETAINED_ROWS }, (_, ordinal) =>
        retainedRow(ordinal),
      ),
    );
    projection.installCapture(await storeCapture(LIST), {
      ticket: projection.ticket(),
    });
    const before = await serveList();
    const image = projection.image(WORKTREES);
    if (image?.state !== 'present')
      throw new Error('Expected the captured worktree list');
    await writeWorkspaceConfig('a', { ...CONFIG, alwaysShow: true });
    await projection.refill(storeCapture);
    const served = await serveRetainedList(image);
    expect(served.log.commitId).toBeGreaterThan(before.log.commitId);
    expect(served.files).toContain(image);
    expect(projection.image(WORKTREES)).toBe(image);
    const fresh = await storeCapture(LIST);
    for (const file of FILES)
      expect(classifyW5FileProvenance(served, file)).toEqual(
        classifyW5FileProvenance(fresh, file),
      );
    const worktree = {
      kind: 'worktree',
      workspaceId: 'a',
      worktreeId: retainedRow(0).uuid,
    } as const;
    for (const resource of [WORKSPACE, worktree])
      for (const completeness of ['complete', 'partial'] as const)
        expect(
          classifyW5RevisionEligibility(served, resource, completeness),
        ).toEqual(classifyW5RevisionEligibility(fresh, resource, completeness));
  });
  async function manifestCapture(): Promise<W5CaptureResult> {
    await writeWorkspaceConfig('a', CONFIG);
    return storeCapture({
      files: [{ kind: 'index' }, MANIFEST],
      discoverWorkspaces: false,
    });
  }
  test('refuses altered manifest images and recomputes provenance for inherited bytes', async () => {
    const base = await manifestCapture();
    const baseManifest = base.files.find((file) => file.kind === 'manifest');
    if (baseManifest?.state !== 'present')
      throw new Error('The manifest must be captured');
    const isFileImage = (value: unknown): value is W5FileImage =>
      typeof value === 'object' &&
      value !== null &&
      'kind' in value &&
      'state' in value;
    const inheriting = (read: () => string): W5FileImage => {
      const prototype = Object.freeze(
        Object.defineProperty({}, 'base64', { enumerable: true, get: read }),
      );
      const image: unknown = Object.freeze(
        Object.assign(Object.create(prototype), {
          ...MANIFEST,
          state: 'present',
        }),
      );
      if (!isFileImage(image)) throw new Error('A file image');
      return image;
    };
    const withManifest = (image: W5FileImage): W5CaptureResult => ({
      ...base,
      files: base.files.map((file) =>
        file.kind === 'manifest' ? image : file,
      ),
    });
    const validated = validateW5RecordCaptureResult(
      withManifest({ ...baseManifest }),
    );
    const admitted = validated.files.find((file) => file.kind === 'manifest');
    if (admitted?.state !== 'present')
      throw new Error('The manifest must be validated');
    const bytes = admitted.base64;
    const roundTrips = (image: W5FileImage): number => {
      const encoding = watchEncoding(bytes);
      try {
        validateW5RecordCaptureResult(withManifest(image));
        return encoding.count();
      } finally {
        encoding.restore();
      }
    };
    expect(roundTrips(admitted)).toBe(0);
    for (const copy of [{ ...admitted }, structuredClone(admitted)]) {
      expect(roundTrips(Object.freeze({ ...copy }))).toBe(1);
      expect(roundTrips(copy)).toBe(1);
    }
    expect(Reflect.set(admitted, 'base64', 'QR==')).toBe(false);
    expect(() =>
      Object.defineProperty(admitted, 'base64', { value: 'QR==' }),
    ).toThrow(TypeError);
    expect(admitted.base64).toBe(bytes);
    for (const copy of [{ ...admitted }, structuredClone(admitted)]) {
      expect(Reflect.set(copy, 'base64', 'QR==')).toBe(true);
      expect(() => validateW5RecordCaptureResult(withManifest(copy))).toThrow(
        'The W5 record port returned a bad capture.',
      );
      expect(() =>
        validateW5RecordCaptureResult(withManifest(Object.freeze(copy))),
      ).toThrow('The W5 record port returned a bad capture.');
    }
    let current = bytes;
    const computed = Object.freeze(
      Object.defineProperty({ ...admitted }, 'base64', { get: () => current }),
    );
    for (const candidate of [computed, inheriting(() => current)]) {
      current = bytes;
      expect(roundTrips(candidate)).toBe(1);
      expect(roundTrips(candidate)).toBe(1);
      current = 'QR==';
      expect(() =>
        validateW5RecordCaptureResult(withManifest(candidate)),
      ).toThrow('The W5 record port returned a bad capture.');
    }
    const changedBytes = Buffer.from('{"changed":true}').toString('base64');
    let fingerprintBytes = baseManifest.base64;
    const classified = inheriting(() => fingerprintBytes);
    const before = classifyW5FileProvenance(withManifest(classified), MANIFEST);
    expect(before).toEqual(classifyW5FileProvenance(base, MANIFEST));
    fingerprintBytes = changedBytes;
    const fresh = classifyW5FileProvenance(
      withManifest({ ...MANIFEST, state: 'present', base64: changedBytes }),
      MANIFEST,
    );
    expect(fresh).not.toEqual(before);
    expect(
      classifyW5FileProvenance(withManifest(classified), MANIFEST),
    ).toEqual(fresh);
  });

  test('the encoded-size limit refuses at exactly the record-port bound, fresh or reassembled', async () => {
    const base = await manifestCapture();
    const limit = CORE_WORKSPACE_RECORDS_LIMITS.resultBytes;
    const sized = (padding: number, key: string): W5CaptureResult => ({
      files: base.files.map((file): W5FileImage =>
        file.kind === 'manifest'
          ? {
              ...MANIFEST,
              state: 'present',
              base64: Buffer.alloc(padding, 120).toString('base64'),
            }
          : { ...file },
      ),
      discovery: base.discovery,
      log: { ...base.log, revisions: { ...base.log.revisions, [key]: 1 } },
    });
    const encoded = (value: W5CaptureResult): number =>
      Buffer.byteLength(JSON.stringify(value));
    let padding = Math.floor(((limit - encoded(sized(0, 'k'))) * 3) / 4);
    while (encoded(sized(padding, 'k')) > limit) padding -= 3;
    const key = 'k'.repeat(1 + limit - encoded(sized(padding, 'k')));
    expect(encoded(sized(padding, key))).toBe(limit);
    expect(encoded(sized(padding, `${key}k`))).toBe(limit + 1);

    const refusal = (value: W5CaptureResult): unknown => {
      try {
        validateW5RecordCaptureResult(value);
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const validated = validateW5RecordCaptureResult(sized(padding, key));
    const reassembled = (revisionKey: string): W5CaptureResult => ({
      files: validated.files,
      discovery: validated.discovery,
      log: {
        ...validated.log,
        revisions: { ...base.log.revisions, [revisionKey]: 1 },
      },
    });
    for (const build of [
      (name: string): W5CaptureResult => sized(padding, name),
      reassembled,
    ]) {
      expect(refusal(build(key))).toBeUndefined();
      expect(isW5CaptureLimitRefusal(refusal(build(key + 'k')))).toBe(true);
    }
  });
});

const rename = (branchName: string): Promise<unknown> =>
  updateWorkspaceWorktrees('a', (rows) =>
    rows.map((row) => ({ ...row, branchName })),
  );

it('keeps acknowledged A, refuses B, leaves C outcome-unknown and admits independent D after same-log restarts', async () => {
  await installGuardedStore();
  const resource = {
    kind: 'worktree',
    workspaceId: 'a',
    worktreeId: oneId,
  } as const;
  await rename('acknowledged-A');
  const revisionA = await host.revision(resource);
  expect(revisionA).toBeGreaterThan(0);
  const bytesA = readFileSync(listPath(), 'utf8');

  const kill = async (): Promise<void> => {
    await connection.close();
    const worker = mockWorkers.at(-1);
    if (!worker) throw new Error('No running W5 worker');
    await worker.terminate();
  };
  const restart = async (): Promise<void> => {
    await harness.close();
    await host.shutdown();
    host = new W5CommitLogHost({
      dbPath: join(dir, 'w5', 'commit-log.sqlite'),
      root,
      workerEntry: WORKER,
    });
    harness = await startW5DaemonRecordHarness({ host });
    connection = await harness.connect();
  };

  await kill();
  sent.length = 0;
  await expect(rename('refused-B')).rejects.toMatchObject({
    name: 'WorktreeRegistryUnreadableError',
    cause: {
      name: 'W5AuthorityUnreachableError',
      certainty: 'refused',
      reason: 'lost',
    },
  });
  expect(sent).not.toContain('commit');
  expect(readFileSync(listPath(), 'utf8')).toBe(bytesA);
  await restart();
  expect(await host.revision(resource)).toBe(revisionA);
  await expect(
    readWorkspaceWorktrees('a', { persistRemovalCleanup: false }),
  ).resolves.toEqual([
    expect.objectContaining({ branchName: 'acknowledged-A' }),
    expect.objectContaining({ branchName: 'acknowledged-A' }),
  ]);

  const commit = host.commit.bind(host);
  jest.spyOn(host, 'commit').mockImplementationOnce(async (request) => {
    const outcome = await commit(request);
    await kill();
    return outcome;
  });
  await expect(rename('unconfirmed-C')).rejects.toMatchObject({
    name: 'W5AuthorityUnreachableError',
    certainty: 'outcome-unknown',
  });
  await restart();
  const revisionC = await host.revision(resource);
  expect(revisionC).toBeGreaterThan(revisionA);
  sent.length = 0;
  await expect(rename('independent-D')).resolves.toEqual([
    expect.objectContaining({ branchName: 'independent-D' }),
    expect.objectContaining({ branchName: 'independent-D' }),
  ]);
  expect(sent[0]).toBe('recovery');
  expect(await host.revision(resource)).toBeGreaterThan(revisionC);
});

it('reads worktree created-at without writing the list', async () => {
  await installGuardedStore();
  await rename('live');
  const list = { kind: 'worktrees', workspaceId: 'a' } as const;
  const removed = {
    kind: 'worktree',
    workspaceId: 'a',
    worktreeId: twoId,
  } as const;
  const revisions = async (): Promise<number[]> => [
    await host.revision(list),
    await host.revision(removed),
  ];
  const before = await revisions();
  const bytes = readFileSync(listPath(), 'utf8');
  markWorkspaceWorktreeRecentlyRemoved('a', twoId, rowsCreatedAt);
  sent.length = 0;

  await expect(getWorkspaceWorktreeCreatedAt('a', oneId)).resolves.toBe(
    rowsCreatedAt,
  );
  await expect(getWorkspaceWorktreeCreatedAt('a', twoId)).resolves.toBeNull();
  await expect(
    isWorkspaceWorktreeCurrent('a', oneId, rowsCreatedAt),
  ).resolves.toBe(true);
  await expect(isWorkspaceWorktreeCurrent('a', twoId)).resolves.toBe(false);

  expect(sent).not.toContain('commit');
  expect(readFileSync(listPath(), 'utf8')).toBe(bytes);
  expect(await revisions()).toEqual(before);
});

it('refuses unreadable preflight without a new decision and keeps decided receipts queryable', async () => {
  const client = await harness.connect();
  const port = createW5RecordHostPort({
    root,
    transport: w5RecordPortTransportOver((call) => call.run(client)),
  });
  const path = listPath();
  const original = readFileSync(path, 'utf8');
  const request = {
    operation: 'w5.worktree_list.write',
    receipt: {
      caller: 'can-7071',
      operation: 'w5.worktree_list.write',
      idempotencyKey: 'read-fence',
      fingerprint: 'same',
    },
    advance: [],
    files: [{ path, contents: original, previousFingerprint: null }],
    outcome: null,
  };
  rmSync(path);
  mkdirSync(path);
  await expect(port.commit(request)).rejects.toBeInstanceOf(
    WorkspaceConfigUnreadableError,
  );
  expect(await host.lookupReceipt(request.receipt)).toMatchObject({
    status: 'none',
  });
  rmSync(path, { recursive: true });
  expect(await port.commit(request)).toMatchObject({ status: 'applied' });
  const receipt = await port.lookupReceipt(request.receipt);
  rmSync(path);
  mkdirSync(path);
  await expect(port.commit(request)).rejects.toMatchObject({
    name: 'WorkspaceConfigUnreadableError',
    cause: { code: 'EISDIR' },
  });
  expect(await port.lookupReceipt(request.receipt)).toEqual(receipt);
  rmSync(path, { recursive: true });
  writeFileSync(path, original);
  expect(await port.commit(request)).toMatchObject({ status: 'replayed' });
  expect(readFileSync(path, 'utf8')).toBe(original);
});

it('keeps safe SQLite startup diagnostics after a real worker open failure', async () => {
  const dbPath = join(dir, 'database-is-a-directory');
  mkdirSync(dbPath);
  const failed = new W5CommitLogHost({ dbPath, root, workerEntry: WORKER });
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

it.each(['recovery', 'client', 'response'] as const)(
  'retirement during capture %s wait preserves shared recovery, lease and fallback',
  async (wait) => {
    const client = await createCanopyClient({
      connection: await harness.serve({
        clientInstanceId: 'cache-cancellation',
        interfaceKind: 'desktop',
      }),
      clientName: 'cache-cancellation',
      clientVersion: '1',
      definitions: {
        queries: CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
        instructions: {
          ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
          'core.client.lease.acquire':
            CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'],
        },
        streams: {},
      },
    });
    await client.instruction('core.client.lease.acquire', {
      clientInstanceId: 'cache-cancellation',
      interfaceKind: 'desktop',
      label: 'Cache retirement golden',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 300_000,
      _meta: { idempotencyKey: 'cache-cancellation-lease' },
    });
    const wire = client.connection;
    const sends = jest.spyOn(wire, 'send');
    let enter = (): void => undefined;
    let release = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishRemote = (): void => undefined;
    const remoteFinished = new Promise<void>((resolve) => {
      finishRemote = resolve;
    });
    const capture = host.capture.bind(host);
    const heldCapture =
      wait === 'response'
        ? jest
            .spyOn(host, 'capture')
            .mockImplementationOnce(async (request) => {
              enter();
              await gate;
              try {
                return await capture(request);
              } finally {
                finishRemote();
              }
            })
        : undefined;
    let blocked = wait === 'recovery';
    const guarded = guardW5RecordPortCalls({
      owner: owner.signal,
      connect: async () => {
        if (wait === 'client' && blocked) {
          enter();
          await gate;
        }
        return client;
      },
    });
    const transport = w5RecordPortTransportOver(guarded);
    let recoveries = 0;
    const store = createW5DaemonRecordStore({
      root,
      transport: {
        ...transport,
        recovery: async () => {
          recoveries += 1;
          if (wait === 'recovery' && blocked) {
            enter();
            await gate;
          }
          return transport.recovery();
        },
      },
    });
    restore = installW5DaemonRecordStoreForTests(store);
    if (wait === 'client') {
      await store.readRevisions([]);
      blocked = true;
    }
    let finish = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cache = createW5CommittedReadCache({
      capture: async (request, signal) => {
        try {
          const result = await store.capture?.(request, signal);
          if (!result) throw new Error('Capture required');
          return result.capture;
        } finally {
          finish();
        }
      },
    });
    const pending = cache.refillBroad();
    try {
      await entered;
      cache.revoke(true);
      await expect(pending).resolves.toBeUndefined();
      release();
      blocked = false;
      await finished;
      if (wait === 'response') await remoteFinished;
      await settleDetachedWork();
      const captures = (): number =>
        sends.mock.calls.filter(
          ([frame]) =>
            'method' in frame &&
            frame.method === 'core.workspaceRecords.capture',
        ).length;
      const dispatched = wait === 'response' ? 1 : 0;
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
      await expect(rename('after-cache-retirement')).resolves.toEqual([
        expect.objectContaining({ branchName: 'after-cache-retirement' }),
        expect.objectContaining({ branchName: 'after-cache-retirement' }),
      ]);
      await expect(
        readWorkspaceWorktrees('a', { persistRemovalCleanup: false }),
      ).resolves.toEqual([
        expect.objectContaining({ branchName: 'after-cache-retirement' }),
        expect.objectContaining({ branchName: 'after-cache-retirement' }),
      ]);
      expect(recoveries).toBe(1);
    } finally {
      release();
      await pending.catch(() => undefined);
      heldCapture?.mockRestore();
      await client.close();
      sends.mockRestore();
    }
  },
);

describe('CAN-9200 quarantine writes at every crash point', () => {
  it('at every crash point a set-aside final name holds nothing, its empty reservation or the whole bytes', async () => {
    const operationId = randomUUID();
    const journal = getW5DestructiveLifecycleDir();
    mkdirSync(journal, { recursive: true });
    const journalCopy = (state: 'recovery-required' | 'completed'): string =>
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
      [lifecycleJournalSlotName('a', oneId), journalCopy('recovery-required')],
      [`${operationId}.json`, journalCopy('completed')],
    ]);
    for (const [name, contents] of copies)
      writeFileSync(join(journal, name), contents);
    const sha256 = (text: string): string =>
      createHash('sha256').update(text).digest('hex');
    const record: SetAsideRecord = {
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
    };
    const quarantine = getW5QuarantinedLifecycleDir();
    type Seen = {
      step: string;
      finals: Map<string, { bytes: Buffer; nlink: number }>;
      unreadable: string[];
    };
    const seen: Seen[] = [];
    const capture = async (step: string): Promise<void> => {
      const finals: Seen['finals'] = new Map();
      for (const folder of readdirSync(quarantine)) {
        if (folder.startsWith('.')) continue;
        for (const entry of readdirSync(join(quarantine, folder))) {
          const path = join(quarantine, folder, entry);
          finals.set(`${folder}/${entry}`, {
            bytes: readFileSync(path),
            nlink: lstatSync(path).nlink,
          });
        }
      }
      const { unreadable } = await inspectSetAsideRecordFolders('a', oneId);
      seen.push({ step, finals, unreadable });
    };
    const inQuarantine = (path: unknown): path is string =>
      typeof path === 'string' && path.startsWith(`${quarantine}/`);
    const writeFile = fsPromises.writeFile;
    const appendFile = fsPromises.appendFile;
    const renameFile = fsPromises.rename;
    const writeSpy = jest
      .spyOn(fsPromises, 'writeFile')
      .mockImplementation(async (path, data, options) => {
        const bytes =
          typeof data === 'string'
            ? Buffer.from(data)
            : Buffer.isBuffer(data)
              ? data
              : null;
        if (!inQuarantine(path) || bytes === null)
          return writeFile(path, data, options);
        const half = Math.floor(bytes.length / 2);
        await writeFile(path, bytes.subarray(0, half), options);
        await capture(`half of ${path}`);
        if (half < bytes.length) await appendFile(path, bytes.subarray(half));
        await capture(`after ${path}`);
      });
    const renameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (source, destination) => {
        if (!inQuarantine(destination)) return renameFile(source, destination);
        await capture(`before rename to ${destination}`);
        await renameFile(source, destination);
        await capture(`after rename to ${destination}`);
      });
    let outcome: unknown;
    try {
      outcome = await withExclusiveLifecycleJournalAccess(async () => {
        const folderName = await createSetAsideRecordFolder(
          setAsideHost(),
          record,
          {
            renamed: false,
          },
        );
        const moved: string[] = [];
        for (const [name, contents] of copies)
          moved.push(
            await moveReadableLifecycleJournalFileIntoRecord(
              setAsideHost(),
              folderName,
              name,
              Buffer.from(contents),
              { renamed: false },
            ),
          );
        return moved;
      }).catch((error: unknown) => error);
    } finally {
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }
    const [folder] = readdirSync(quarantine).filter((entry) =>
      entry.startsWith('set-aside-'),
    );
    if (!folder) throw new Error('No record folder');
    const written = readFileSync(
      join(quarantine, folder, SET_ASIDE_RECORD_FILE),
    );
    const partial: string[] = [];
    for (const { step, finals, unreadable } of seen) {
      if (unreadable.length) partial.push(`${step}: unreadable record`);
      for (const [finalName, { bytes, nlink }] of finals) {
        const [, entry = ''] = finalName.split('/');
        const whole =
          entry === SET_ASIDE_RECORD_FILE
            ? written
            : Buffer.from(copies.get(entry) ?? '');
        const reserved = bytes.length === 0 && nlink === 1;
        if (!reserved && !bytes.equals(whole))
          partial.push(`${step}: ${finalName} holds other bytes`);
      }
    }
    expect(partial).toEqual([]);
    expect(outcome).toEqual(
      [...copies.keys()].map((name) => `${folder}/${name}`),
    );
    expect(
      seen.some(({ step }) =>
        step.startsWith(`half of ${quarantine}/.set-aside-staging-`),
      ),
    ).toBe(true);
    for (const [name, contents] of copies) {
      expect(
        seen.some(
          ({ step, finals }) =>
            step.startsWith('before rename') &&
            finals.get(`${folder}/${name}`)?.bytes.length === 0,
        ),
      ).toBe(true);
      expect(readFileSync(join(quarantine, folder, name), 'utf8')).toBe(
        contents,
      );
    }
  });
});

describe('daemon worktree branch rename route refusal mapping (CAN-3820)', () => {
  const BRANCH_RENAME_OP = 'core.worktree.branch.rename';
  const W5_ROOT = '/virtual/w5';
  const WORKSPACE_ID = 'ws-branch-rename';
  const WORKTREE_ID = '11111111-1111-4111-8111-111111111111';
  const INDEX_PATH = join(W5_ROOT, 'index.json');
  const LIST_PATH = join(W5_ROOT, WORKSPACE_ID, 'worktrees.json');
  const READABLE_ENTRY = {
    id: WORKSPACE_ID,
    name: 'Test Project',
    type: 'single-repo',
    color: '#ffffff',
  };
  function makeTypedClient(
    signal: AbortSignal,
    dispatch: (params: unknown) => Promise<unknown>,
  ): DaemonBranchRenameClient {
    const instruction: DaemonBranchRenameClient['instruction'] = ((
      _name: string,
      params: unknown,
    ) => dispatch(params)) as DaemonBranchRenameClient['instruction'];
    return {
      signal,
      manifest: { has: () => true },
      instruction,
    };
  }
  async function ipcRename(): Promise<unknown> {
    const electron = await import('electron');
    const { registerWorktreeHandlers } = await import('../../ipc/worktrees');
    const lifecycle =
      await import('../../canopy-runtime/workspace-lifecycle-dispatch');
    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    const handle = jest.spyOn(electron.ipcMain, 'handle').mockImplementation(((
      channel: string,
      handler: (event: unknown, request: unknown) => Promise<unknown>,
    ) => {
      handlers.set(channel, handler);
    }) as never);

    try {
      registerWorktreeHandlers(() => null, {
        dispatcher: {
          instruction: async (operation: string) => {
            const projection = lifecycle.takeWorkspaceLifecycleProjection(
              operation as 'core.worktree.branch.rename',
            );
            if (!projection) {
              throw new Error(`unexpected instruction ${operation}`);
            }
            return lifecycle.answerWorkspaceLifecycleProjection(projection);
          },
        } as never,
        resolveCaller: () => windowCaller,
      });
    } finally {
      handle.mockRestore();
    }
    const renameBranch = handlers.get(IPC_CHANNELS.worktreeRenameBranch);
    if (!renameBranch) throw new Error('worktree:rename-branch missing');
    return renameBranch(
      { sender: { id: 1, isDestroyed: () => false } },
      {
        projectId: 'a',
        worktreeId: oneId,
        newBranchName: 'renamed-during-outage',
      },
    ).catch((error: unknown) => error);
  }
  type Outage = 'latched' | 'host_unavailable' | 'connection_lost';

  async function duringOutage<T>(
    outage: Outage,
    body: () => Promise<T>,
  ): Promise<{ result: T; connectionCalls: number; fallbacks: unknown[] }> {
    const access = await import('../../canopy-runtime/electron-daemon-access');
    const health = await import('../../canopy-runtime/electron-daemon-health');
    const { markUnreachable } =
      await import('../../canopy-runtime/electron-daemon-connection');
    const { registerDesktopDaemonBranchRenameRoute } =
      await import('../../canopy-runtime/electron-daemon-branch-rename-access');
    let connectionCalls = 0;
    const fallbacks: unknown[] = [];
    const spies: jest.SpyInstance[] = [
      jest.spyOn(health, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => outage === 'latched',
            setConsumerEnabled: () => undefined,
            noteFallback: (...args: unknown[]) => {
              fallbacks.push(args);
            },
          }) as unknown as ReturnType<typeof health.getElectronDaemonHealth>,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          outage === 'host_unavailable'
            ? Promise.reject(new Error('daemon host setup failed'))
            : (Promise.resolve({ authorityId: 'daemon-auth' }) as never),
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: () => {
              connectionCalls += 1;
              const refused = new Error('ECONNREFUSED');
              markUnreachable(refused, 'connection_lost');
              return Promise.reject(refused);
            },
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
    ];
    const unregister = registerDesktopDaemonBranchRenameRoute();
    try {
      const result = await body();
      return { result, connectionCalls, fallbacks };
    } finally {
      unregister();
      for (const spy of spies) spy.mockRestore();
    }
  }
  async function checkOutage(outage: Outage): Promise<void> {
    const { renameWorktreeBranch } = await import('../worktree-branch-rename');
    const before = readFileSync(listPath(), 'utf8');
    const request = {
      source: 'desktop',
      workspaceId: 'a',
      worktreeId: oneId,
      newBranchName: 'renamed-during-outage',
      idempotencyKey: randomUUID(),
    } as const;
    const renameCheckoutBranch = jest.fn(() => Promise.resolve());
    const windowAttempt = await duringOutage(outage, async () => {
      await expect(
        renameWorktreeBranch(request, { renameCheckoutBranch }, windowCaller),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: {
            idempotencyKey: request.idempotencyKey,
            reason: outage,
            effects: 'none',
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(renameCheckoutBranch).not.toHaveBeenCalled();
    });
    expect(windowAttempt.connectionCalls).toBe(
      outage === 'connection_lost' ? 1 : 0,
    );
    expect(windowAttempt.fallbacks).toEqual(
      outage === 'latched' ? [] : [['worktree_branch_renames', outage]],
    );
    if (outage !== 'host_unavailable') {
      const { result: rejection } = await duringOutage(outage, ipcRename);
      expect(rejection).toBeInstanceOf(Error);
      if (!(rejection instanceof Error)) return;
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.worktreeRenameBranch,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect(decoded?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(decoded?.operationFailure).toEqual({
        status: 'unavailable',
        code: BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE,
        retry: { kind: 'same_idempotency_key' },
        effects: 'none',
      });
      for (const caller of [
        undefined,
        {
          ...windowCaller,
          principalId: 'local-desktop-agent',
          clientInstanceId: 'agent-action:1',
        },
      ]) {
        const { result, connectionCalls, fallbacks } = await duringOutage(
          outage,
          () => routeWorktreeBranchRename(request, caller),
        );
        expect(result).toBeUndefined();
        expect(connectionCalls).toBe(0);
        expect(fallbacks).toEqual([]);
      }
    }
    expect(readFileSync(listPath(), 'utf8')).toBe(before);
  }
  it('maps branch rename refusals, recovery and outages across the daemon, window and IPC routes', async () => {
    const recovery = {
      kind: 'failed_precondition',
      code: 'core.worktree.recoveryRequired',
    };
    const unknown = {
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    };
    const fence = {
      kind: 'failed_precondition',
      details: { fence: 'held' },
    } as const;
    const setupError = new Error('setup failed');
    const rows = [
      ['invalidName', 'invalid-branch-name'],
      ['nameUnavailable', 'branch-unavailable'],
      ['scopeUnsupported', 'checkout-unavailable'],
      ['missing', 'not-found'],
      ['viewer', 'read-only-scope'],
      ['fenced', fence],
      ['cancel', unknown],
      ['disappeared', recovery],
      ['race', recovery],
      ['fileConflict', recovery],
      ['stale', { kind: 'conflict', code: 'core.worktree.revisionConflict' }],
      ['corrupt', { kind: 'failed_precondition', retry: { kind: 'never' } }],
      ['unselected', undefined],
      ['unadvertised', undefined],
      ['setup', setupError],
      ['internal', unknown],
      ['cancelled', unknown],
      ['deadline_exceeded', unknown],
      ['unavailable', unknown],
      ['latched', null],
      ['host_unavailable', null],
      ['connection_lost', null],
    ] as const;
    for (const [scenario, expected] of rows) {
      if (expected === null) {
        await checkOutage(scenario);
        continue;
      }
      let revision = 0;
      let commits = 0;
      let reserved = false;
      const decisions: string[] = [];
      let held: string | undefined;
      let recoveryId: string | undefined;
      let gitDone = false;
      let unfenced = false;
      const port: W5CommitLogHostPort = {
        root: W5_ROOT,
        recoveryReport: () =>
          Promise.resolve({
            applied: [],
            recoveryRequired: [],
            interruptedReservations: 0,
          }),
        revision: () => Promise.resolve(revision),
        capture: () => Promise.reject(new Error('unexpected capture')),
        reserve: (input) => {
          reserved = true;
          held = input.reservationId;
          return Promise.resolve();
        },
        lookupReceipt: () =>
          Promise.resolve(
            held
              ? { status: 'in-progress' as const, reservationId: held }
              : { status: 'none' as const },
          ),
        updateReservationDiagnostics: () => Promise.resolve(),
        releaseReservation: (id) => {
          decisions.push('release');
          if (held === id) held = undefined;
          return Promise.resolve();
        },
        markReservationRecoveryRequired: (id) => {
          decisions.push('recover');
          recoveryId = id;
          return Promise.resolve();
        },
        commit: (request) => {
          if (scenario === 'fileConflict')
            return Promise.reject(new W5FileWriteRefusedError(LIST_PATH));
          for (const item of request.expectedRevisions ?? [])
            if (item.revision !== revision)
              return Promise.reject(
                new W5RevisionConflictError(
                  'workspace',
                  item.revision,
                  revision,
                ),
              );
          return Promise.resolve({
            status: 'applied' as const,
            commitId: ++commits,
            revisions: {},
          });
        },
      };
      const fail = (
        payload: Omit<CanopyErrorPayload, 'message' | 'retry'>,
      ): never => {
        throw new CanopyOperationError({
          ...payload,
          message: scenario,
          retry: { kind: 'never' },
        });
      };
      const mod = createW5HostedBranchRenameModule({
        host: port,
        pathFlavor: 'posix',
        readFile: (path): Promise<W5FileRead> => {
          const entry = {
            uuid: WORKTREE_ID,
            displayName: 'task',
            branchName: 'main',
            createdAt: '2026-01-01T00:00:00.000Z',
          };
          if (path === INDEX_PATH)
            return Promise.resolve({
              state: 'present',
              raw: JSON.stringify({
                version: 1,
                workspaces: scenario === 'missing' ? [] : [READABLE_ENTRY],
              }),
            });
          if (path === LIST_PATH)
            return Promise.resolve({
              state: 'present',
              raw: JSON.stringify({
                version: 2,
                worktrees: scenario === 'disappeared' && gitDone ? [] : [entry],
              }),
            });
          return Promise.resolve({ state: 'absent' });
        },
        guard: () => {
          if (scenario === 'corrupt')
            fail({
              kind: 'failed_precondition',
              code: 'worker.filesystem.root.notFound',
            });
          return Promise.resolve(undefined);
        },
        branchRenameGit: {
          rename: () => {
            if (scenario === 'invalidName')
              fail({
                kind: 'invalid_argument',
                code: 'worker.git.branch.invalidName',
              });
            if (scenario === 'nameUnavailable')
              fail({
                kind: 'conflict',
                code: 'worker.git.branch.nameUnavailable',
              });
            if (scenario === 'scopeUnsupported')
              fail({
                kind: 'failed_precondition',
                code: 'worker.git.branch.scopeUnsupported',
              });
            if (scenario === 'fenced' && !unfenced) fail(fence);
            if (scenario === 'cancel') fail({ kind: 'cancelled' });
            if (scenario === 'race') revision++;
            gitDone = true;
            return Promise.resolve();
          },
        },
      });
      const definition =
        CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[BRANCH_RENAME_OP];
      const handler = mod.handlers.instructions[BRANCH_RENAME_OP];
      const controller = new AbortController();
      const handlerContext: CanopyHandlerContext = {
        requestId: 'req-1',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:worktree-branch-rename',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.worktree.write'],
        },
        metadata: {},
        signal: controller.signal,
      };
      const afterWrite = jest.fn(() => Promise.resolve());
      const lost =
        scenario === 'internal' ||
        scenario === 'cancelled' ||
        scenario === 'deadline_exceeded' ||
        scenario === 'unavailable';
      let sends = 0;
      const session = jest.fn((): Promise<DaemonBranchRenameClient> => {
        if (scenario === 'setup') return Promise.reject(setupError);
        const client = makeTypedClient(controller.signal, async (params) => {
          sends++;
          if (lost)
            throw new CanopyClientError({
              kind: scenario,
              message: scenario,
              retry: { kind: 'never' },
            });
          try {
            return await handler(params, handlerContext);
          } catch (error) {
            const wire = translateCanopyHandlerError(definition, error);
            throw new CanopyClientError(wire.payload);
          }
        });
        return Promise.resolve({
          ...client,
          manifest: { has: (): boolean => scenario !== 'unadvertised' },
        });
      });
      const route = createDaemonBranchRenameRoute({
        platform: scenario === 'unselected' ? null : 'darwin',
        reachable: () => true,
        session,
        unreachableReason: () => null,
        afterWrite,
      });
      const params = {
        workspaceId:
          scenario === 'viewer' ? 'shared-container-viewer' : WORKSPACE_ID,
        worktreeId: WORKTREE_ID,
        branchName: 'next-branch',
        ...(scenario === 'stale' || scenario === 'race'
          ? { expectedRevision: scenario === 'stale' ? 5 : 0 }
          : {}),
        _meta: { idempotencyKey: randomUUID() },
      };
      const error = await route.run(params).catch((reason: unknown) => reason);
      if (expected === undefined || expected === setupError) {
        expect(error).toBe(expected);
        if (scenario === 'unselected') expect(session).not.toHaveBeenCalled();
        expect(sends).toBe(0);
        continue;
      }
      expect(sends).toBe(1);
      if (typeof expected === 'string') {
        expect(error).toBeInstanceOf(WorktreeBranchRenameRefusedError);
        expect(error).toMatchObject({ reason: expected });
        if (scenario === 'invalidName' || scenario === 'nameUnavailable')
          expect(readErrorClassification(error)?.code).toBe(
            'input.not_accepted',
          );
      } else {
        expect(error).toBeInstanceOf(CanopyOperationError);
        expect(error).toMatchObject({
          payload: lost
            ? {
                ...unknown,
                code: 'core.worktree.branchRename.outcomeUnknown',
                details: {
                  effects: 'unknown',
                  idempotencyKey: params._meta.idempotencyKey,
                },
              }
            : expected,
        });
      }
      const recover = expected === recovery || scenario === 'cancel';
      expect(afterWrite).toHaveBeenCalledTimes(recover || lost ? 1 : 0);
      expect(reserved).toBe(
        !lost &&
          scenario !== 'missing' &&
          scenario !== 'viewer' &&
          scenario !== 'corrupt',
      );
      expect(commits).toBe(0);
      if (recover) expect(held).toBeDefined();
      else expect(held).toBeUndefined();
      expect(recoveryId).toBe(held);
      expect(decisions).toEqual(
        reserved ? [recover ? 'recover' : 'release'] : [],
      );
      if (scenario === 'fenced') {
        unfenced = true;
        await route.run(params);
        expect(commits).toBe(1);
        expect(afterWrite).toHaveBeenCalledTimes(1);
      }
    }
  });
});

describe('recommended connector use here with legacy account refs (CAN-9911)', () => {
  const legacyRef = { serverId: 'account:conn-1', configId: 'default' };
  const linear = { serverId: 'linear', configId: 'cfg-1' };
  const add = (
    serverId: string,
  ): Extract<WorkspacePluginsChange, { kind: 'addMcpAccount' }> => ({
    kind: 'addMcpAccount',
    ref: { serverId, configId: 'cfg-2' },
    replaceConfigIds: [],
    onlyIfNoneSelected: true,
  });

  afterEach(() => {
    mockResolveAccountMcpRefs = null;
  });

  it('answers a legacy ref resolving to an account already selected as skipped without writing, and saves the resolved refs only for an add', async () => {
    await installGuardedStore();
    await writeWorkspaceConfig('a', {
      version: 1,
      type: 'multi-repo',
      repos: [],
      defaultPluginSelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [legacyRef],
      },
    });
    const path = join(root, 'a', 'workspace.json');
    const original = readFileSync(path, 'utf8');
    await expect(
      prepareLegacyMcpAccountAdd('a', add('linear')),
    ).resolves.toEqual({
      kind: 'daemon',
    });
    mockResolveAccountMcpRefs = (selections): unknown => {
      const value = selections as { mcpServerRefs?: unknown[] } | undefined;
      return value === undefined
        ? value
        : {
            ...value,
            mcpServerRefs: (value.mcpServerRefs ?? []).map((ref) =>
              (ref as { serverId: string }).serverId === legacyRef.serverId
                ? linear
                : ref,
            ),
          };
    };
    await expect(
      prepareLegacyMcpAccountAdd('a', add('linear')),
    ).resolves.toEqual({
      kind: 'skipped',
      skipped: 'alreadySelected',
    });
    const saved = await prepareLegacyMcpAccountAdd('a', add('github'));
    expect(saved.kind).toBe('save');
    expect(saved.kind === 'save' && saved.resolved.mcpServerRefs).toEqual([
      linear,
    ]);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

describe('legacy account refs a newer daemon resolves (CAN-10590)', () => {
  const legacyRef = { serverId: 'account:conn-1', configId: 'default' };
  const linear = { serverId: 'linear', configId: 'cfg-1' };
  const legacy = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [legacyRef],
  };
  const mapped = { ...legacy, mcpServerRefs: [linear] };
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const resolveLegacy = (selections: unknown): unknown => {
    const value = selections as { mcpServerRefs?: unknown[] } | undefined;
    return value === undefined
      ? value
      : {
          ...value,
          mcpServerRefs: (value.mcpServerRefs ?? []).map((ref) =>
            (ref as { serverId: string }).serverId === legacyRef.serverId
              ? linear
              : ref,
          ),
        };
  };
  const session = (
    instruction: jest.Mock,
    revisions: [string, number][] = [],
  ): DaemonWorktreeSettingsClient => ({
    instruction,
    signal: new AbortController().signal,
    manifest: { has: (): boolean => true, schemaRevisions: new Map(revisions) },
  });

  afterEach(() => {
    mockResolveAccountMcpRefs = null;
  });

  it("always normalizes the chats on stored legacy refs a resolving daemon's add decides on, with the preimage of those bytes", async () => {
    await installGuardedStore();
    await writeWorkspaceConfig('a', {
      version: 1,
      type: 'multi-repo',
      repos: [],
      defaultPluginSelections: legacy,
    });
    const path = join(root, 'a', 'workspace.json');
    const original = readFileSync(path, 'utf8');
    const normalize = jest.fn((): Promise<void> => Promise.resolve());
    setBeforeProjectPluginDefaultsChangeHandler(normalize);
    const seen: boolean[] = [];
    mockResolveAccountMcpRefs = resolveLegacy;
    await expect(
      prepareDaemonPluginDefaultsSave('a', (config, stored) => {
        seen.push(stored.holdsLegacyAccountMcpRefs);
        expect(config.defaultPluginSelections?.mcpServerRefs).toEqual([linear]);
        return stored.holdsLegacyAccountMcpRefs
          ? NORMALIZE_PROJECT_CHATS
          : null;
      }),
    ).resolves.toBe(createHash('sha256').update(original).digest('hex'));
    expect(seen).toEqual([true]);
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, 'utf8')).toBe(original);
    await writeWorkspaceConfig('a', {
      version: 1,
      type: 'multi-repo',
      repos: [],
      defaultPluginSelections: mapped,
    });
    normalize.mockClear();
    await prepareDaemonPluginDefaultsSave('a', (_config, stored) => {
      seen.push(stored.holdsLegacyAccountMcpRefs);
      return null;
    });
    expect(seen).toEqual([true, false]);
    expect(normalize).not.toHaveBeenCalled();
  });

  it('leaves incoming Cowork presets raw for a resolving daemon and always normalizes on a selected legacy preset; canonicalizes them for an older daemon', async () => {
    await installGuardedStore();
    const preset = { id: 'p1', name: 'One', pluginSelections: legacy };
    await writeWorkspaceConfig('c', {
      version: 1,
      type: 'cowork',
      repos: [],
      cowork: { defaultPresetId: 'p1', presets: [preset] },
      defaultPluginSelections: mapped,
    });
    const normalize = jest.fn((): Promise<void> => Promise.resolve());
    setBeforeProjectPluginDefaultsChangeHandler(normalize);
    mockResolveAccountMcpRefs = resolveLegacy;
    const settings = { defaultPresetId: 'p1', presets: [preset] };
    const resolving = await prepareCoworkSettingsDaemonSave(
      'c',
      settings,
      {
        stampsWorkEntryBaseline: true,
        resolvesAccountMcpRefsFor: 'acct-1',
      },
      'acct-1',
    );
    expect(resolving.presets?.[0]?.pluginSelections).toMatchObject({
      mcpServerRefs: [legacyRef],
    });
    expect(normalize).toHaveBeenCalledTimes(1);
    normalize.mockClear();
    const older = await prepareCoworkSettingsDaemonSave(
      'c',
      settings,
      {
        stampsWorkEntryBaseline: true,
        resolvesAccountMcpRefsFor: null,
      },
      'acct-1',
    );
    expect(older.presets?.[0]?.pluginSelections).toMatchObject({
      mcpServerRefs: [linear],
    });
    expect(normalize).not.toHaveBeenCalled();
  });

  it('names the account on a Cowork save for a resolving daemon, and a resend to an older one keeps the first settings and account', async () => {
    const instruction = jest
      .fn<Promise<unknown>, unknown[]>()
      .mockRejectedValueOnce(new Error('reply lost'))
      .mockRejectedValueOnce(refusedResend())
      .mockResolvedValue({ workspaceId: 'c' });
    let revision = 4;
    const clear = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'darwin',
        session: () =>
          Promise.resolve(
            session(instruction, [['core.workspace.cowork.update', revision]]),
          ),
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    const prepareSettings = jest.fn(
      (daemon: { readonly resolvesAccountMcpRefsFor: string | null }) =>
        Promise.resolve({
          description: daemon.resolvesAccountMcpRefsFor ?? '',
        }),
    );
    const request = {
      workspaceId: 'c',
      settings: { description: 'x' },
      prepareSettings,
      accountMcpRefsAccount: (
        client: DaemonWorktreeSettingsClient,
      ): Promise<string | null> =>
        Promise.resolve(
          (client.manifest.schemaRevisions?.get(
            'core.workspace.cowork.update',
          ) ?? 1) >= 4
            ? 'acct-1'
            : null,
        ),
    };
    const refused = (_reason: string, message: string): Error =>
      new Error(message);
    try {
      await expect(
        routeCoworkSettingsUpdate(request, caller, refused),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      revision = 3;
      await expect(
        routeCoworkSettingsUpdate(request, caller, refused),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          referenceId: 'ERR-12345678',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      await expect(
        routeCoworkSettingsUpdate(request, caller, refused),
      ).resolves.toEqual({ workspaceId: 'c' });
      expect(prepareSettings).toHaveBeenCalledTimes(1);
      expect(prepareSettings).toHaveBeenCalledWith({
        stampsWorkEntryBaseline: true,
        resolvesAccountMcpRefsFor: 'acct-1',
      });
      expect(instruction.mock.calls[1]).toEqual(instruction.mock.calls[0]);
      expect(instruction.mock.calls[2]).toEqual(instruction.mock.calls[0]);
      expect(instruction.mock.calls[0]?.[1]).toMatchObject({
        settings: { description: 'acct-1' },
      });
      expect(instruction.mock.calls[0]?.[2]).toMatchObject({
        metadata: { expectedCloudAccountId: 'acct-1' },
      });
    } finally {
      clear();
    }
  });
});

describe('a record connection opened before the app claimed core-daemon (CAN-9912)', () => {
  interface Opened {
    readonly proven: boolean;
    readonly closed: () => boolean;
  }
  interface Daemon {
    offersClaim: boolean;
    claimed: boolean;
    claims: number;
    reads: number;
    refuseNextOpen: boolean;
    claim: () => Promise<void>;
    beforeCommit: () => Promise<void>;
    beforeRead: () => Promise<void>;
    readonly opened: Opened[];
    readonly commits: boolean[];
    readonly bounds: AbortController[];
  }

  async function settled(until: () => boolean): Promise<void> {
    for (let turn = 0; !until() && turn < 1_000; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(until()).toBe(true);
  }

  async function withRecordLease(
    set: Partial<Pick<Daemon, 'offersClaim' | 'claimed' | 'claim'>>,
    body: (daemon: Daemon, transport: W5RecordPortTransport) => Promise<void>,
  ): Promise<void> {
    const access = await import('../../canopy-runtime/electron-daemon-access');
    const health = await import('../../canopy-runtime/electron-daemon-health');
    const daemonOwner =
      await import('../../canopy-runtime/electron-daemon-owner');
    const { leaseElectronW5RecordPort } =
      await import('../../canopy-runtime/electron-w5-record-port');
    const daemon: Daemon = {
      offersClaim: true,
      claimed: false,
      claims: 0,
      reads: 0,
      refuseNextOpen: false,
      claim: () => {
        daemon.claimed = true;
        return Promise.resolve();
      },
      beforeCommit: () => Promise.resolve(),
      beforeRead: () => Promise.resolve(),
      opened: [],
      commits: [],
      bounds: [],
      ...set,
    };
    let live: { readonly session: object; readonly at: Opened } | undefined;
    const open = async (): Promise<object> => {
      if (live && !live.at.closed()) return live.session;
      if (daemon.refuseNextOpen) {
        daemon.refuseNextOpen = false;
        throw new Error('The reconnect failed.');
      }
      const client = await harness.connect();
      const proven = daemon.claimed;
      let closed = false;
      const at: Opened = { proven, closed: () => closed };
      const session = {
        signal: client.signal,
        client: {
          ...client,
          manifest: {
            has: (kind: 'operations', name: string): boolean =>
              name === 'core.runtime.claimOwner'
                ? daemon.offersClaim
                : name === 'core.memory.snapshot.list'
                  ? proven
                  : client.manifest.has(kind, name),
          },
          query: async (...args: unknown[]): Promise<unknown> => {
            daemon.reads += 1;
            await daemon.beforeRead();
            const ask: unknown = Reflect.get(client, 'query');
            if (typeof ask !== 'function') throw new Error('Expected a call');
            const result: unknown = await Reflect.apply(ask, client, args);
            return result;
          },
          instruction: async (...args: unknown[]): Promise<unknown> => {
            daemon.commits.push(proven);
            await daemon.beforeCommit();
            const send: unknown = Reflect.get(client, 'instruction');
            if (typeof send !== 'function') throw new Error('Expected a call');
            const result: unknown = await Reflect.apply(send, client, args);
            return result;
          },
        },
        lease: { state: 'active' },
        close: async (): Promise<void> => {
          closed = true;
          await client.close();
        },
      };
      daemon.opened.push(at);
      live = { session, at };
      return session;
    };
    const spies: jest.SpyInstance[] = [
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: () => false,
        setConsumerEnabled: () => undefined,
        setAutomaticRetry: () => () => undefined,
        noteFallback: () => undefined,
      } as never),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({ authorityId: 'w6g', canonicalDataRoot: dir }),
      jest
        .spyOn(access, 'getElectronDaemonConnections')
        .mockReturnValue({ get: open } as never),
      jest
        .spyOn(daemonOwner, 'getDaemonOwnerSession')
        .mockImplementation(async () => {
          daemon.claims += 1;
          await daemon.claim();
          return {} as never;
        }),
      jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const bound = new AbortController();
        daemon.bounds.push(bound);
        return bound.signal;
      }),
    ];
    const lease = leaseElectronW5RecordPort();
    try {
      await body(daemon, lease.transport);
    } finally {
      lease.close();
      for (const spy of spies) spy.mockRestore();
    }
  }

  const manifestPath = (): string => join(root, 'a', 'workspace.json');
  const onDisk = (): string => readFileSync(manifestPath(), 'utf8');
  function save(
    transport: W5RecordPortTransport,
    from: string,
    to: string,
  ): Promise<{ status: string }> {
    return transport.commit({
      operation: 'can-9912-claim',
      outcome: null,
      files: [
        {
          target: { kind: 'manifest', workspaceId: 'a' },
          previousFingerprint: createHash('sha256').update(from).digest('hex'),
          contents: to,
        },
      ],
      advance: [{ kind: 'workspace', workspaceId: 'a' }],
    });
  }
  function versions(): [string, string] {
    const first = onDisk();
    const second = first.replace(
      '"itemSortMode":"manual"',
      '"itemSortMode":"last-updated"',
    );
    expect(second).not.toBe(first);
    return [first, second];
  }

  it('claims the daemon, reconnects once and sends each save once over the proven connection', async () => {
    const [first, second] = versions();
    await withRecordLease({}, async (daemon, transport) => {
      await transport.recovery();
      expect(daemon.claims).toBe(0);
      await expect(save(transport, first, second)).resolves.toMatchObject({
        status: 'applied',
      });
      expect(onDisk()).toBe(second);
      await expect(save(transport, second, first)).resolves.toMatchObject({
        status: 'applied',
      });
      expect(onDisk()).toBe(first);
      expect(daemon.claims).toBe(1);
      expect(daemon.commits).toEqual([true, true]);
      expect(
        daemon.opened.map(({ proven, closed }) => [proven, closed()]),
      ).toEqual([
        [false, true],
        [true, false],
      ]);
    });
  });

  it('saves over the connection it has when the claim is refused, and does not claim again for the next save', async () => {
    const [first, second] = versions();
    await withRecordLease(
      { claim: () => Promise.reject(new Error('The claim was refused.')) },
      async (daemon, transport) => {
        await expect(save(transport, first, second)).resolves.toMatchObject({
          status: 'applied',
        });
        await expect(save(transport, second, first)).resolves.toMatchObject({
          status: 'applied',
        });
        expect(onDisk()).toBe(first);
        expect(daemon.claims).toBe(1);
        expect(daemon.commits).toEqual([false, false]);
        expect(daemon.opened.map(({ closed }) => closed())).toEqual([false]);
      },
    );
  });

  it('stops waiting for a slow claim, and a claim that lands during a save reconnects only after that save ends', async () => {
    const [first, second] = versions();
    const claim = gate();
    const commit = gate();
    await withRecordLease({}, async (daemon, transport) => {
      daemon.claim = async (): Promise<void> => {
        await claim.wait;
        daemon.claimed = true;
      };
      daemon.beforeCommit = (): Promise<void> => commit.wait;
      const slow = save(transport, first, second);
      await settled(() => daemon.claims === 1 && daemon.bounds.length === 1);
      expect(daemon.commits).toEqual([]);
      daemon.bounds[0]?.abort();
      await settled(() => daemon.commits.length === 1);
      claim.open();
      await settled(() => daemon.claimed);
      const next = slow.then(() => save(transport, second, first));
      expect(daemon.opened.map(({ closed }) => closed())).toEqual([false]);
      commit.open();
      await expect(slow).resolves.toMatchObject({ status: 'applied' });
      await expect(next).resolves.toMatchObject({ status: 'applied' });
      expect(onDisk()).toBe(first);
      expect(daemon.claims).toBe(1);
      expect(daemon.commits).toEqual([false, true]);
      expect(daemon.opened.map(({ closed }) => closed())).toEqual([
        true,
        false,
      ]);
    });
  });

  it('holds every new call once the claim landed, however long the running ones take, so the next save is proven', async () => {
    const [first, second] = versions();
    const read = gate();
    await withRecordLease({}, async (daemon, transport) => {
      daemon.beforeRead = (): Promise<void> => read.wait;
      const running = transport.recovery();
      await settled(() => daemon.reads === 1);
      const saving = save(transport, first, second);
      await settled(() => daemon.claimed);
      daemon.bounds[0]?.abort();
      const reading = transport.recovery();
      for (let turn = 0; turn < 50; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
      expect(daemon.reads).toBe(1);
      expect(daemon.commits).toEqual([]);
      expect(daemon.opened.map(({ closed }) => closed())).toEqual([false]);
      read.open();
      await running;
      await expect(saving).resolves.toMatchObject({ status: 'applied' });
      await reading;
      expect(onDisk()).toBe(second);
      expect(daemon.reads).toBe(2);
      expect(daemon.claims).toBe(1);
      expect(daemon.commits).toEqual([true]);
      expect(
        daemon.opened.map(({ proven, closed }) => [proven, closed()]),
      ).toEqual([
        [false, true],
        [true, false],
      ]);
    });
  });

  it('fails a cancelled read at once while it waits for the reconnect, sends nothing for it, and still waits for exactly the running calls', async () => {
    const [first, second] = versions();
    const turns = async (): Promise<void> => {
      for (let turn = 0; turn < 50; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const closed = (daemon: Daemon): boolean[] =>
      daemon.opened.map((opened) => opened.closed());
    const request: W5CaptureRequest = {
      files: [{ kind: 'index' }],
      discoverWorkspaces: false,
    };
    const now = performance.now.bind(performance);
    let later = 0;
    const clock = jest
      .spyOn(performance, 'now')
      .mockImplementation(() => now() + later);
    let read = gate();
    try {
      await withRecordLease({}, async (daemon, transport) => {
        daemon.claim = (): Promise<void> => {
          daemon.claimed = daemon.claims > 1;
          return Promise.resolve();
        };
        daemon.beforeRead = (): Promise<void> => read.wait;
        const running = transport.recovery();
        await settled(() => daemon.reads === 1);
        const saving = save(transport, first, second);
        await settled(() => daemon.claims === 1);
        const cancel = new AbortController();
        let failure: unknown;
        const cancelled = transport
          .capture(request, cancel.signal)
          .catch((error: unknown) => {
            failure = error;
          });
        const reading = transport.capture(
          request,
          new AbortController().signal,
        );
        await turns();
        expect(failure).toBeUndefined();
        cancel.abort();
        await settled(() => failure !== undefined);
        await cancelled;
        if (!(failure instanceof CanopyClientError))
          throw new Error('Expected the failure of a cancelled call');
        await turns();
        expect(daemon.reads).toBe(1);
        expect(daemon.commits).toEqual([]);
        expect(closed(daemon)).toEqual([false]);

        read.open();
        await running;
        await expect(saving).resolves.toMatchObject({ status: 'applied' });
        await reading;
        expect(daemon.reads).toBe(2);
        expect(closed(daemon)).toEqual([true, false]);
        await expect(
          transport.capture(request, cancel.signal),
        ).rejects.toMatchObject({ payload: failure.payload });

        later = 60_000;
        read = gate();
        const next = transport.recovery();
        await settled(() => daemon.reads === 4);
        const proven = save(transport, second, first);
        await settled(() => daemon.claimed);
        await turns();
        expect(closed(daemon)).toEqual([true, false]);
        read.open();
        await next;
        await expect(proven).resolves.toMatchObject({ status: 'applied' });
        expect(onDisk()).toBe(first);
        expect(daemon.commits).toEqual([false, true]);
        expect(closed(daemon)).toEqual([true, true, false]);
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('reconnects after a running call fails, and lets the waiting save go on', async () => {
    const [first, second] = versions();
    const read = gate();
    await withRecordLease({}, async (daemon, transport) => {
      daemon.beforeRead = async (): Promise<void> => {
        await read.wait;
        throw new Error('The read failed.');
      };
      const running = expect(transport.recovery()).rejects.toThrow();
      await settled(() => daemon.reads === 1);
      const saving = save(transport, first, second);
      await settled(() => daemon.claimed);
      daemon.bounds[0]?.abort();
      read.open();
      await running;
      await expect(saving).resolves.toMatchObject({ status: 'applied' });
      expect(onDisk()).toBe(second);
      expect(daemon.commits).toEqual([true]);
    });
  });

  it.each([
    ['the reconnect fails', true],
    ['the new connection still has no proof', false],
  ] as const)(
    'keeps saving and claims again after a minute when %s',
    async (_label, refuse) => {
      const [first, second] = versions();
      const now = performance.now.bind(performance);
      let later = 0;
      const clock = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => now() + later);
      try {
        await withRecordLease({}, async (daemon, transport) => {
          daemon.claim = (): Promise<void> => {
            daemon.refuseNextOpen = refuse;
            return Promise.resolve();
          };
          await expect(save(transport, first, second)).resolves.toMatchObject({
            status: 'applied',
          });
          await expect(save(transport, second, first)).resolves.toMatchObject({
            status: 'applied',
          });
          expect(daemon.claims).toBe(1);
          later = 60_000;
          await expect(save(transport, first, second)).resolves.toMatchObject({
            status: 'applied',
          });
          expect(onDisk()).toBe(second);
          expect(daemon.claims).toBe(2);
          expect(daemon.commits).toEqual([false, false, false]);
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    [
      'an older core-daemon that offers no claim',
      { offersClaim: false },
      false,
    ],
    ['a connection that already has the proof', { claimed: true }, true],
  ] as const)(
    'saves at once without claiming on %s',
    async (_label, set, proven) => {
      const [first, second] = versions();
      await withRecordLease(set, async (daemon, transport) => {
        await expect(save(transport, first, second)).resolves.toMatchObject({
          status: 'applied',
        });
        expect(onDisk()).toBe(second);
        expect(daemon.claims).toBe(0);
        expect(daemon.commits).toEqual([proven]);
        expect(daemon.opened).toHaveLength(1);
      });
    },
  );
});

registerW5ListFailClosedSuite();
registerPromptFileRouteSuite();
registerW5LiveStateResponderSuite();
registerW5DestructiveJournalUnreachableSuite();
registerDaemonHeldRemovalSuite();
registerWorkspaceContextDaemonOwnerSuite();
