import { createW5RecordHostPort } from '@canopy/core-runtime/node/w5/record-port';
import { createW5CommittedReadCache } from '@canopy/core-runtime/node/w5/committed-read-cache';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import {
  CanopyOperationError,
  translateCanopyHandlerError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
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
  DAEMON_BRANCH_RENAME_PLATFORMS,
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
import { registerW5ListFailClosedSuite } from './w5-list-fail-closed-suite';
import { registerW5LiveStateResponderSuite } from './w5-live-state-responder-suite';
import { registerW5DestructiveJournalUnreachableSuite } from './w5-destructive-journal-unreachable-suite';
// GB4 (CAN-5542) PR 1: Electron main's daemon-backed W5 store when its
// record-port connection drops, on a real commit-log worker and real files.
// The record port runs through the unreachable guard, as the production
// lease's does; the daemon side is the core-runtime authority served through
// the daemon control-stream code.
import { createHash, randomUUID } from 'node:crypto';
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
    .requireActual<
      typeof TsxWorkerThreads
    >('../../ledger/__tests__/fixtures/tsx-worker-threads')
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
  // Same array every checked writer reads, the authority's included.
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
// CAN-9911: the real account catalog, unless a case resolves legacy refs.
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
import { startW5DaemonRecordHarness } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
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
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  routeCoworkSettingsUpdate,
  routeWorkspacePluginDefaultsUpdate,
  type DaemonWorktreeSettingsClient,
} from '../daemon-worktree-settings-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as nodeCrypto from 'node:crypto';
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
/** Electron's current connection: each call resolves it, as the lease does. */
let connection: W5RecordPortClient;
/** Every record-port call Electron sent, by transport method. */
let sent: (keyof W5RecordPortTransport)[];

const listPath = (): string => join(root, 'a', 'worktrees.json');

/** `transport`, recording each call as it starts. */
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

/** Installs Electron's store over the guarded record port. */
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

it('prepares the window default-plugins save against the captured daemon image, keeps failure copy, and replays an uncertain save with its original key and preimage (CAN-9912)', async () => {
  await installGuardedStore();
  await writeWorkspaceConfig('a', {
    version: 1,
    type: 'multi-repo',
    repos: [],
    defaultPluginSelections: {
      collectionIds: ['old'],
      skillRefs: [],
      pluginRefs: [],
    },
  });
  const path = join(root, 'a', 'workspace.json');
  const original = readFileSync(path, 'utf8');
  const selections = { collectionIds: ['next'], skillRefs: [], pluginRefs: [] };
  const normalize = jest.fn((): Promise<void> => Promise.resolve());
  setBeforeProjectPluginDefaultsChangeHandler(normalize);
  const fingerprint = await prepareDaemonPluginDefaultsSave('a', selections);
  expect(fingerprint).toBe(createHash('sha256').update(original).digest('hex'));
  expect(normalize).toHaveBeenCalledWith(
    'a',
    expect.objectContaining({ collectionIds: ['old'] }),
    undefined,
  );
  expect(readFileSync(path, 'utf8')).toBe(original);
  normalize.mockRejectedValueOnce(new Error('private storage detail'));
  await expect(
    prepareDaemonPluginDefaultsSave('a', selections),
  ).rejects.toThrow(PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED);
  expect(readFileSync(path, 'utf8')).toBe(original);

  const instruction = jest
    .fn()
    .mockRejectedValueOnce(new Error('reply lost'))
    .mockResolvedValue({ workspaceId: 'a', written: true });
  const session = jest.fn(
    (): Promise<DaemonWorktreeSettingsClient> =>
      Promise.resolve({
        instruction,
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
      }),
  );
  const afterSave = jest.fn((): Promise<void> => Promise.resolve());
  const clear = registerDaemonWorktreeSettingsRoute(
    createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session,
      unreachableReason: () => 'host_unavailable',
      readWorktreeRevision: () => Promise.resolve(null),
      afterSave,
    }),
  );
  const request = {
    workspaceId: 'a',
    change: { kind: 'setDefaults', defaultPluginSelections: selections },
  };
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  } as const;
  const prepare = jest.fn(() =>
    prepareDaemonPluginDefaultsSave('a', selections),
  );
  try {
    await expect(
      routeWorkspacePluginDefaultsUpdate(
        request,
        { ...caller, grants: [] },
        prepare,
      ),
    ).rejects.toMatchObject({
      // Refresh-first advice (CAN-10276); main still holds the key.
      payload: {
        kind: 'unavailable',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      },
    });
    await expect(
      routeWorkspacePluginDefaultsUpdate(
        request,
        { ...caller, grants: [] },
        prepare,
      ),
    ).resolves.toMatchObject({ written: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]).toEqual(instruction.mock.calls[1]);
    expect(afterSave).toHaveBeenCalledTimes(2);
    const unavailable = createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session: () =>
        Promise.resolve({
          instruction,
          signal: new AbortController().signal,
          manifest: { has: (): boolean => false },
        }),
      unreachableReason: () => null,
      readWorktreeRevision: () => Promise.resolve(null),
    });
    await expect(
      unavailable.send(
        { operation: 'core.workspace.plugins.update', workspaceId: 'a' },
        () => {
          throw new Error('must not decide in process');
        },
        'key',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    let finishRefresh = (): void => undefined;
    const refreshed = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    let refreshStarted = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const settling = createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session,
      unreachableReason: () => null,
      readWorktreeRevision: () => Promise.resolve(null),
      afterSave: async () => {
        refreshStarted();
        await refreshed;
      },
    });
    let answered = false;
    const saving = settling
      .send(
        { operation: 'core.workspace.plugins.update', workspaceId: 'a' },
        () => (): Promise<unknown> => Promise.resolve({ written: true }),
        'key',
      )
      .then(() => {
        answered = true;
      });
    await started;
    expect(answered).toBe(false);
    finishRefresh();
    await saving;
    expect(answered).toBe(true);
    const route = createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session: () => Promise.reject(new Error('offline')),
      unreachableReason: () => 'host_unavailable',
      readWorktreeRevision: () => Promise.resolve(null),
    });
    await expect(
      route.send(
        { operation: 'core.workspace.plugins.update', workspaceId: 'a' },
        () => {
          throw new Error('must not decide in process');
        },
        'original-key',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { idempotencyKey: 'original-key' },
      },
    });
    instruction.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'conflict',
        message: 'changed',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      }),
    );
    await expect(
      routeWorkspacePluginDefaultsUpdate(
        request,
        { ...caller, grants: [] },
        prepare,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(afterSave).toHaveBeenCalledTimes(2);
  } finally {
    clear();
  }
});

it('distinguishes daemon-derived null from a callback no-op in prepareDaemonPluginDefaultsSave and guards legacy redecision (CAN-9911 T05)', async () => {
  await installGuardedStore();
  const initialSelections = {
    collectionIds: ['old'],
    skillRefs: [],
    pluginRefs: [],
  };
  const changedSelections = {
    collectionIds: ['next'],
    skillRefs: [],
    pluginRefs: [],
  };
  await writeWorkspaceConfig('a', {
    version: 1,
    type: 'multi-repo',
    repos: [],
    defaultPluginSelections: initialSelections,
  });
  const path = join(root, 'a', 'workspace.json');
  const original = readFileSync(path, 'utf8');
  const expectedHash = createHash('sha256').update(original).digest('hex');
  const normalize = jest.fn((): Promise<void> => Promise.resolve());
  setBeforeProjectPluginDefaultsChangeHandler(normalize);

  // Top-level literal null (T05 daemon-derived): normalizes once without writing manifest.
  await expect(prepareDaemonPluginDefaultsSave('a', null)).resolves.toBe(
    expectedHash,
  );
  expect(normalize).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, 'utf8')).toBe(original);

  // Callback returning null (useHere no-op): skips normalization.
  normalize.mockClear();
  await expect(prepareDaemonPluginDefaultsSave('a', () => null)).resolves.toBe(
    expectedHash,
  );
  expect(normalize).toHaveBeenCalledTimes(0);

  // Equal concrete selection and callback returning equal selection: skip normalization.
  await expect(
    prepareDaemonPluginDefaultsSave('a', { ...initialSelections }),
  ).resolves.toBe(expectedHash);
  await expect(
    prepareDaemonPluginDefaultsSave('a', () => ({ ...initialSelections })),
  ).resolves.toBe(expectedHash);
  expect(normalize).toHaveBeenCalledTimes(0);

  // Changed concrete and callback values: each normalizes once.
  await expect(
    prepareDaemonPluginDefaultsSave('a', changedSelections),
  ).resolves.toBe(expectedHash);
  expect(normalize).toHaveBeenCalledTimes(1);
  await expect(
    prepareDaemonPluginDefaultsSave('a', () => changedSelections),
  ).resolves.toBe(expectedHash);
  expect(normalize).toHaveBeenCalledTimes(2);

  // Failure during preparation throws and does not touch manifest.
  normalize.mockRejectedValueOnce(new Error('boom'));
  await expect(prepareDaemonPluginDefaultsSave('a', null)).rejects.toThrow(
    PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED,
  );
  expect(readFileSync(path, 'utf8')).toBe(original);

  // Legacy redecision mismatch or null refuses with conflict before normalizing.
  normalize.mockClear();
  await expect(
    prepareDaemonLegacyAccountSave('a', () => null, changedSelections),
  ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  await expect(
    prepareDaemonLegacyAccountSave(
      'a',
      () => initialSelections,
      changedSelections,
    ),
  ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  expect(normalize).toHaveBeenCalledTimes(0);

  // Matching legacy redecision normalizes once and returns captured hash.
  await expect(
    prepareDaemonLegacyAccountSave(
      'a',
      () => changedSelections,
      changedSelections,
    ),
  ).resolves.toBe(expectedHash);
  expect(normalize).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, 'utf8')).toBe(original);
});

// CAN-6897: a version bump (any own commit) reassembles each served request
// from the cache's frozen images. An image that did not change must not be
// serialized, re-encoded or hashed again to serve it, at the retained scale
// (109 rows of about 3 KB, as the reporting machine stores them). Electron's
// store feeds the committed projection over this file's real worker.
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
  const RETAINED_ROWS = 109;
  const CREATED_AT = '2026-11-01T00:00:00.000Z';

  function retainedRow(ordinal: number): WorktreeData {
    const id = `retained-${String(ordinal).padStart(3, '0')}`;
    return {
      uuid: deriveWorktreeUuid('a', id, CREATED_AT),
      displayName: id,
      branchName: `branch-${id}`,
      createdAt: CREATED_AT,
      pausedHookKeys: Array.from(
        { length: 40 },
        (_, key) => `${id}-paused-hook-${String(key).padStart(16, '0')}`,
      ),
    };
  }

  function isHash(value: unknown): value is nodeCrypto.Hash {
    return (
      typeof value === 'object' &&
      value !== null &&
      'update' in value &&
      'digest' in value
    );
  }

  async function storeCapture(
    request: W5CaptureRequest,
  ): Promise<W5CaptureResult> {
    if (!store.capture) throw new Error('The daemon-backed store captures');
    return (await store.capture(request)).capture;
  }

  /** Serves the list request and classifies each file, as a list query does. */
  async function serveList(): Promise<W5CaptureResult> {
    await projection.refill(storeCapture);
    const served = projection.serve(LIST);
    if (served.status !== 'served')
      throw new Error(`The list request was ${served.status}`);
    for (const file of FILES) classifyW5FileProvenance(served.capture, file);
    return served.capture;
  }

  /** A served retained list, then an own commit to another file. */
  async function seedThenBumpVersion(): Promise<{
    image: W5FileImage;
    bytes: number;
  }> {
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
    await serveList();
    const image = projection.image(WORKTREES);
    if (image?.state !== 'present')
      throw new Error('The worktree list must be captured');
    const bytes = Buffer.byteLength(image.base64, 'base64');
    expect(bytes).toBeGreaterThan(300 * 1024);
    await writeWorkspaceConfig('a', { ...CONFIG, alwaysShow: true });
    expect(projection.state(MANIFEST)).toBe('verifying');
    await projection.refill(storeCapture);
    expect(projection.state(MANIFEST)).toBe('current');
    expect(projection.image(WORKTREES)).toBe(image);
    return { image, bytes };
  }

  /** Whole-list work done while `serve` runs, counted by call-through spies. */
  async function listWorkDuring(
    image: W5FileImage,
    bytes: number,
    serve: () => Promise<W5CaptureResult>,
  ): Promise<{
    served: W5CaptureResult;
    work: { serialized: number; reencoded: number; hashed: number };
  }> {
    const prototype: unknown = Object.getPrototypeOf(
      nodeCrypto.createHash('sha256'),
    );
    if (!isHash(prototype)) throw new Error('A hash has a Hash prototype');
    const hashPrototype = prototype;
    const stringify = jest.spyOn(JSON, 'stringify');
    const toString = jest.spyOn(Buffer.prototype, 'toString');
    const update = jest.spyOn(hashPrototype, 'update');
    const holdsList = (value: unknown): boolean =>
      value === image ||
      (typeof value === 'object' &&
        value !== null &&
        'files' in value &&
        Array.isArray(value.files) &&
        value.files.includes(image));
    try {
      const served = await serve();
      // Counted before the spies are restored: restoring clears their calls.
      return {
        served,
        work: {
          serialized: stringify.mock.calls.filter(([value]) => holdsList(value))
            .length,
          reencoded: toString.mock.calls.filter(([encoding], index) => {
            const buffer: unknown = toString.mock.contexts[index];
            return (
              encoding === 'base64' &&
              Buffer.isBuffer(buffer) &&
              buffer.length === bytes
            );
          }).length,
          hashed: update.mock.calls.filter(
            ([data]) => Buffer.isBuffer(data) && data.length === bytes,
          ).length,
        },
      };
    } finally {
      stringify.mockRestore();
      toString.mockRestore();
      update.mockRestore();
    }
  }

  function expectServedAsFresh(
    served: W5CaptureResult,
    fresh: W5CaptureResult,
  ): void {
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
  }

  test('serving it again neither serializes nor hashes the unchanged list', async () => {
    const { image, bytes } = await seedThenBumpVersion();
    const { served, work } = await listWorkDuring(image, bytes, serveList);
    expect({ serialized: work.serialized, hashed: work.hashed }).toEqual({
      serialized: 0,
      hashed: 0,
    });
    expectServedAsFresh(served, await storeCapture(LIST));
  });

  test('serving it again does not re-encode the unchanged list', async () => {
    const { image, bytes } = await seedThenBumpVersion();
    const { served, work } = await listWorkDuring(image, bytes, serveList);
    expect(work.reencoded).toBe(0);
    expectServedAsFresh(served, await storeCapture(LIST));
  });

  /** A validated capture of the index and manifest, its admitted manifest
   * image, and the base64 round trips a validation of a capture makes. */
  async function admittedManifestSetup(): Promise<{
    withManifest: (image: unknown) => unknown;
    admitted: W5FileImage & { state: 'present' };
    roundTrips: (capture: unknown) => number;
  }> {
    await writeWorkspaceConfig('a', { ...CONFIG });
    const base = await storeCapture({
      files: [{ kind: 'index' }, MANIFEST],
      discoverWorkspaces: false,
    });
    const withManifest = (image: unknown): unknown => ({
      ...base,
      files: base.files.map((file) =>
        file.kind === 'manifest' ? image : file,
      ),
    });
    const baseManifest = base.files.find((file) => file.kind === 'manifest');
    if (baseManifest?.state !== 'present')
      throw new Error('The manifest must be captured');
    const validated = validateW5RecordCaptureResult(
      withManifest({ ...baseManifest }),
    );
    const admitted = validated.files.find((file) => file.kind === 'manifest');
    if (admitted?.state !== 'present')
      throw new Error('The manifest must be validated');
    const bytes = Buffer.byteLength(admitted.base64, 'base64');
    const roundTrips = (capture: unknown): number => {
      const toString = jest.spyOn(Buffer.prototype, 'toString');
      try {
        validateW5RecordCaptureResult(capture);
        return toString.mock.calls.filter(([encoding], index) => {
          const buffer: unknown = toString.mock.contexts[index];
          return (
            encoding === 'base64' &&
            Buffer.isBuffer(buffer) &&
            buffer.length === bytes
          );
        }).length;
      } finally {
        toString.mockRestore();
      }
    };
    return { withManifest, admitted, roundTrips };
  }

  test('only images the validator fully checked and froze skip the base64 round trip', async () => {
    const { withManifest, admitted, roundTrips } =
      await admittedManifestSetup();

    expect(Object.isFrozen(admitted)).toBe(true);
    expect(roundTrips(withManifest(admitted))).toBe(0);
    // Look-alikes the validator never admitted get the full check.
    expect(roundTrips(withManifest({ ...admitted }))).toBe(1);
    expect(roundTrips(withManifest(Object.freeze({ ...admitted })))).toBe(1);
    // A frozen image with a computed field is checked every time.
    const computed = Object.freeze(
      Object.defineProperty({ ...MANIFEST, state: 'present' }, 'base64', {
        enumerable: true,
        get: () => admitted.base64,
      }),
    );
    expect(roundTrips(withManifest(computed))).toBe(1);
    expect(roundTrips(withManifest(computed))).toBe(1);
    // New objects with changed bytes are round-tripped: 'QR==' decodes as
    // 'QQ==' does, and only the round trip refuses it.
    for (const changed of [
      { ...MANIFEST, state: 'present', base64: 'QR==' },
      Object.freeze({ ...MANIFEST, state: 'present', base64: 'QR==' }),
    ])
      expect(() =>
        validateW5RecordCaptureResult(withManifest(changed)),
      ).toThrow('The W5 record port returned a bad capture.');
  });

  test('an admitted image refuses mutation, and its structured clone gets the full check', async () => {
    const { withManifest, admitted, roundTrips } =
      await admittedManifestSetup();
    const bytes = admitted.base64;

    expect(Reflect.set(admitted, 'base64', 'QR==')).toBe(false);
    expect(() =>
      Object.defineProperty(admitted, 'base64', { value: 'QR==' }),
    ).toThrow(TypeError);
    expect(admitted.base64).toBe(bytes);
    expect(roundTrips(withManifest(admitted))).toBe(0);

    // A clone is a new object the validator never checked, frozen or not.
    expect(roundTrips(withManifest(structuredClone(admitted)))).toBe(1);
    expect(
      roundTrips(withManifest(Object.freeze(structuredClone(admitted)))),
    ).toBe(1);
  });

  /** A capture of the index and manifest, and a way to put a frozen
   * image whose bytes come from a getter on its prototype into it. */
  async function inheritedFieldSetup(): Promise<{
    base: W5CaptureResult;
    baseManifest: W5FileImage & { state: 'present' };
    inheriting: (read: () => string) => W5FileImage;
    withManifest: (image: W5FileImage) => W5CaptureResult;
  }> {
    await writeWorkspaceConfig('a', { ...CONFIG });
    const base = await storeCapture({
      files: [{ kind: 'index' }, MANIFEST],
      discoverWorkspaces: false,
    });
    const baseManifest = base.files.find((file) => file.kind === 'manifest');
    if (baseManifest?.state !== 'present')
      throw new Error('The manifest must be captured');
    const isFileImage = (value: unknown): value is W5FileImage =>
      typeof value === 'object' &&
      value !== null &&
      'kind' in value &&
      'state' in value;
    /** A frozen image whose bytes come from a getter on its prototype. */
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

    return { base, baseManifest, inheriting, withManifest };
  }

  test('an inherited field never lets an image skip the round trip', async () => {
    const { baseManifest, inheriting, withManifest } =
      await inheritedFieldSetup();
    let validatorBytes = baseManifest.base64;
    const validated = inheriting(() => validatorBytes);
    validateW5RecordCaptureResult(withManifest(validated));
    validatorBytes = 'QR==';
    expect(() =>
      validateW5RecordCaptureResult(withManifest(validated)),
    ).toThrow('The W5 record port returned a bad capture.');
  });

  test('an inherited field never lets an image reuse its fingerprint', async () => {
    const { base, baseManifest, inheriting, withManifest } =
      await inheritedFieldSetup();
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
    await writeWorkspaceConfig('a', { ...CONFIG });
    const base = await storeCapture({
      files: [{ kind: 'index' }, MANIFEST],
      discoverWorkspaces: false,
    });
    const limit = CORE_WORKSPACE_RECORDS_LIMITS.resultBytes;
    const sized = (padding: number, key: string): W5CaptureResult => ({
      files: base.files.map(
        (file): W5FileImage =>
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
    expect(refusal(sized(padding, key))).toBeUndefined();
    expect(isW5CaptureLimitRefusal(refusal(sized(padding, `${key}k`)))).toBe(
      true,
    );

    // Reassembled from images already validated and frozen, as the cache
    // serves them, the same bound holds to the byte.
    const validated = validateW5RecordCaptureResult(sized(padding, key));
    const reassembled = (revisionKey: string): W5CaptureResult => ({
      files: validated.files,
      discovery: validated.discovery,
      log: {
        ...validated.log,
        revisions: { ...base.log.revisions, [revisionKey]: 1 },
      },
    });
    expect(encoded(reassembled(key))).toBe(limit);
    expect(refusal(reassembled(key))).toBeUndefined();
    expect(isW5CaptureLimitRefusal(refusal(reassembled(`${key}k`)))).toBe(true);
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

// CAN-5489 (RR1): the created-at read filters a row this process removed
// without committing that cleanup to the daemon-owned list.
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

// CAN-7070/7071: the real framed decoder must preserve this refusal rather
// than turn unreadability into the fingerprint-conflict replay exception.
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
      // Retirement settles the cache step even while shared/remote work is blocked.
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
      // Ordinary reads do not inherit the cache's signal.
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
    // The slot copy and a history copy of one operation, as Set aside moves them.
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
    // What a crash right now would leave: every final (not dot) name in the
    // quarantine, and what the record reader makes of it.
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
    // A non-empty write lands in two halves, with a crash point between.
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
    // Both writes were caught mid-way: the record half written in staging, and
    // each copy's empty reservation before its rename.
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

  interface StatefulMockHost {
    readonly port: W5CommitLogHostPort;
    readonly stats: {
      reserves: number;
      releases: number;
      recoveryMarks: number;
      commits: number;
    };
    setRevision(revision: number): void;
    failNextCommit(error: Error): void;
  }

  function makeStatefulMockHost(initialRevision = 0): StatefulMockHost {
    let currentRevision = initialRevision;
    let nextCommitError: Error | undefined;
    const stats = { reserves: 0, releases: 0, recoveryMarks: 0, commits: 0 };
    const reservations = new Map<
      string,
      {
        id: string;
        fingerprint: string;
        state: 'in-progress' | 'recovery-required';
      }
    >();
    const receipts = new Map<
      string,
      { commitId: number; fingerprint: string; outcome: unknown }
    >();
    const keyOf = (caller: string, operation: string, key: string): string =>
      `${caller}:${operation}:${key}`;
    const port: W5CommitLogHostPort = {
      root: W5_ROOT,
      recoveryReport: () =>
        Promise.resolve({
          applied: [],
          recoveryRequired: [],
          interruptedReservations: 0,
        }),
      commit: (request) => {
        if (nextCommitError !== undefined) {
          const failure = nextCommitError;
          nextCommitError = undefined;
          return Promise.reject(failure);
        }
        for (const expected of request.expectedRevisions ?? []) {
          if (expected.revision !== currentRevision) {
            const label =
              'workspaceId' in expected.resource
                ? `${expected.resource.kind}:${expected.resource.workspaceId}`
                : expected.resource.kind;
            return Promise.reject(
              new W5RevisionConflictError(
                label,
                expected.revision,
                currentRevision,
              ),
            );
          }
        }
        stats.commits += 1;
        const commitId = stats.commits;
        if (request.receipt) {
          const k = keyOf(
            request.receipt.caller,
            request.receipt.operation,
            request.receipt.idempotencyKey,
          );
          receipts.set(k, {
            commitId,
            fingerprint: request.receipt.fingerprint,
            outcome: request.outcome,
          });
          reservations.delete(k);
        }
        return Promise.resolve({
          status: 'applied',
          commitId,
          revisions: {},
        });
      },
      lookupReceipt: (receipt) => {
        const k = keyOf(
          receipt.caller,
          receipt.operation,
          receipt.idempotencyKey,
        );
        const saved = receipts.get(k);
        if (saved) {
          return Promise.resolve(
            saved.fingerprint === receipt.fingerprint
              ? {
                  status: 'replay' as const,
                  commitId: saved.commitId,
                  outcome: saved.outcome,
                }
              : {
                  status: 'key-reused' as const,
                },
          );
        }
        const held = reservations.get(k);
        if (held) {
          if (held.fingerprint !== receipt.fingerprint) {
            return Promise.resolve({
              status: 'key-reused' as const,
            });
          }
          return Promise.resolve(
            held.state === 'recovery-required'
              ? {
                  status: 'recovery-required' as const,
                  reservationId: held.id,
                  diagnostics: null,
                }
              : {
                  status: 'in-progress' as const,
                  reservationId: held.id,
                },
          );
        }
        return Promise.resolve({ status: 'none' as const });
      },
      reserve: (input) => {
        stats.reserves += 1;
        if (input.receipt) {
          reservations.set(
            keyOf(
              input.receipt.caller,
              input.receipt.operation,
              input.receipt.idempotencyKey,
            ),
            {
              id: input.reservationId,
              fingerprint: input.receipt.fingerprint,
              state: 'in-progress',
            },
          );
        }
        return Promise.resolve();
      },
      updateReservationDiagnostics: () => Promise.resolve(),
      releaseReservation: (reservationId) => {
        stats.releases += 1;
        for (const [k, entry] of reservations) {
          if (entry.id === reservationId) reservations.delete(k);
        }
        return Promise.resolve();
      },
      markReservationRecoveryRequired: (reservationId) => {
        stats.recoveryMarks += 1;
        for (const entry of reservations.values()) {
          if (entry.id === reservationId) entry.state = 'recovery-required';
        }
        return Promise.resolve();
      },
      revision: () => Promise.resolve(currentRevision),
      capture: () => Promise.reject(new Error('capture not needed')),
    };
    return {
      port,
      stats,
      setRevision(revision) {
        currentRevision = revision;
      },
      failNextCommit(error) {
        nextCommitError = error;
      },
    };
  }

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

  async function runThroughDaemonAndRoute(options: {
    readFile: (path: string) => Promise<W5FileRead>;
    gitRename?: () => Promise<void>;
    guard?: () => Promise<(() => void) | undefined>;
    workspaceId?: string;
    worktreeId?: string;
    expectedRevision?: number;
    revisionOverride?: number;
    idempotencyKey?: string;
    host?: StatefulMockHost;
  }): Promise<{
    outcome: unknown;
    error: unknown;
    afterWriteCalls: number;
    stats: StatefulMockHost['stats'];
  }> {
    const host = options.host ?? makeStatefulMockHost(options.revisionOverride);
    const mod = createW5HostedBranchRenameModule({
      host: host.port,
      pathFlavor: 'posix',
      readFile: options.readFile,
      ...(options.guard && { guard: options.guard }),
      branchRenameGit: {
        rename: options.gitRename ?? ((): Promise<void> => Promise.resolve()),
      },
    });
    const definition =
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[BRANCH_RENAME_OP];
    const handler = mod.handlers.instructions[BRANCH_RENAME_OP];
    const controller = new AbortController();
    let afterWriteCalls = 0;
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
    const route = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () =>
        Promise.resolve(
          makeTypedClient(controller.signal, async (params) => {
            try {
              return await handler(params, handlerContext);
            } catch (error) {
              const wire = translateCanopyHandlerError(definition, error);
              throw new CanopyClientError(wire.payload);
            }
          }),
        ),
      unreachableReason: () => null,
      afterWrite: () => {
        afterWriteCalls += 1;
        return Promise.resolve();
      },
    });
    let outcome: unknown;
    let thrown: unknown;
    try {
      outcome = await route.run({
        workspaceId: options.workspaceId ?? WORKSPACE_ID,
        worktreeId: options.worktreeId ?? WORKTREE_ID,
        branchName: 'next-branch',
        ...(options.expectedRevision !== undefined && {
          expectedRevision: options.expectedRevision,
        }),
        _meta: { idempotencyKey: options.idempotencyKey ?? randomUUID() },
      });
    } catch (error) {
      thrown = error;
    }
    return { outcome, error: thrown, afterWriteCalls, stats: host.stats };
  }

  function expectRefused(
    error: unknown,
    expectedReason: WorktreeBranchRenameRefusedError['reason'],
  ): void {
    expect(error).toBeInstanceOf(WorktreeBranchRenameRefusedError);
    if (error instanceof WorktreeBranchRenameRefusedError) {
      expect(error.reason).toBe(expectedReason);
    }
  }

  function expectOperationPayload(
    error: unknown,
    expected: Partial<CanopyErrorPayload>,
  ): void {
    expect(error).toBeInstanceOf(CanopyOperationError);
    if (error instanceof CanopyOperationError) {
      expect(error.payload).toMatchObject(expected);
    }
  }

  function reader(
    indexWorkspaces: Array<Record<string, unknown>>,
    worktreeUuids: string[],
  ): (path: string) => Promise<W5FileRead> {
    const indexRaw = JSON.stringify({
      version: 1,
      workspaces: indexWorkspaces,
    });
    const listRaw = JSON.stringify({
      version: 2,
      worktrees: worktreeUuids.map((uuid) => ({
        uuid,
        displayName: 'task',
        branchName: 'main',
        createdAt: '2026-01-01T00:00:00.000Z',
      })),
    });
    return (path) => {
      if (path === INDEX_PATH)
        return Promise.resolve({ state: 'present', raw: indexRaw });
      if (path === LIST_PATH)
        return Promise.resolve({ state: 'present', raw: listRaw });
      return Promise.resolve({ state: 'absent' });
    };
  }

  it('surfaces distinct WorktreeBranchRenameRefusedError reasons end-to-end across daemon wire and desktop route', async () => {
    const invalidName = await runThroughDaemonAndRoute({
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            code: 'worker.git.branch.invalidName',
            message: 'Invalid branch name: "bad..name"',
            retry: { kind: 'never' },
          }),
        ),
    });
    expect(invalidName.afterWriteCalls).toBe(0);
    expect(invalidName.stats.releases).toBe(1);
    expect(invalidName.stats.recoveryMarks).toBe(0);
    expectRefused(invalidName.error, 'invalid-branch-name');
    expect(readErrorClassification(invalidName.error)?.code).toBe(
      'input.not_accepted',
    );

    const branchTaken = await runThroughDaemonAndRoute({
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'conflict',
            code: 'worker.git.branch.nameUnavailable',
            message: 'Branch name "main" is already in use',
            retry: {
              kind: 'after_refresh',
              resource: 'worker.git.branch.list',
            },
          }),
        ),
    });
    expect(branchTaken.afterWriteCalls).toBe(0);
    expect(branchTaken.stats.releases).toBe(1);
    expect(branchTaken.stats.recoveryMarks).toBe(0);
    expectRefused(branchTaken.error, 'branch-unavailable');
    expect(readErrorClassification(branchTaken.error)?.code).toBe(
      'input.not_accepted',
    );

    const checkoutUnavailable = await runThroughDaemonAndRoute({
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'worker.git.branch.scopeUnsupported',
            message: 'The selected scope cannot be resolved.',
            retry: { kind: 'never' },
          }),
        ),
    });
    expect(checkoutUnavailable.afterWriteCalls).toBe(0);
    expect(checkoutUnavailable.stats.releases).toBe(1);
    expect(checkoutUnavailable.stats.recoveryMarks).toBe(0);
    expectRefused(checkoutUnavailable.error, 'checkout-unavailable');

    const missingWorkspace = await runThroughDaemonAndRoute({
      readFile: reader([], []),
    });
    expect(missingWorkspace.afterWriteCalls).toBe(0);
    expect(missingWorkspace.stats.reserves).toBe(0);
    expectRefused(missingWorkspace.error, 'not-found');

    const readOnly = await runThroughDaemonAndRoute({
      readFile: reader([], []),
      workspaceId: 'shared-container-viewer',
    });
    expect(readOnly.afterWriteCalls).toBe(0);
    expect(readOnly.stats.reserves).toBe(0);
    expectRefused(readOnly.error, 'read-only-scope');

    // A mid-flight fence refusal during gitRename releases the key cleanly so
    // the exact same key succeeds once unfenced.
    const sharedHost = makeStatefulMockHost();
    const fenceKey = randomUUID();
    const fenced = await runThroughDaemonAndRoute({
      host: sharedHost,
      idempotencyKey: fenceKey,
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            message: 'This worktree is fenced.',
            details: { fence: 'held' },
            retry: { kind: 'never' },
          }),
        ),
    });
    expect(fenced.afterWriteCalls).toBe(0);
    expect(sharedHost.stats.releases).toBe(1);
    expect(sharedHost.stats.recoveryMarks).toBe(0);
    expectOperationPayload(fenced.error, {
      kind: 'failed_precondition',
      details: { fence: 'held' },
    });

    const retriedAfterUnfence = await runThroughDaemonAndRoute({
      host: sharedHost,
      idempotencyKey: fenceKey,
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
    });
    expect(retriedAfterUnfence.error).toBeUndefined();
    expect(retriedAfterUnfence.afterWriteCalls).toBe(1);
    expect(sharedHost.stats.commits).toBe(1);

    // Mid-flight cancellation during gitRename may race an already-started
    // mutation, so the reservation must stay recovery-required (never released)
    // and the route must refresh and surface same_idempotency_key.
    const cancelledHost = makeStatefulMockHost();
    const cancelled = await runThroughDaemonAndRoute({
      host: cancelledHost,
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'cancelled',
            message: 'The operation was cancelled.',
            retry: { kind: 'never' },
          }),
        ),
    });
    expect(cancelled.afterWriteCalls).toBe(1);
    expect(cancelledHost.stats.releases).toBe(0);
    expect(cancelledHost.stats.recoveryMarks).toBe(1);
    expectOperationPayload(cancelled.error, {
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    });
  });

  it('refreshes on post-git recoveryRequired and uncertain errors while preserving preflight revisionConflict', async () => {
    const controller = new AbortController();
    const rawNotFoundRoute = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () =>
        Promise.resolve(
          makeTypedClient(controller.signal, () =>
            Promise.reject(
              new CanopyClientError({
                kind: 'not_found',
                code: 'core.workspace.notFound',
                message: 'Project missing not found.',
                retry: { kind: 'never' },
              }),
            ),
          ),
        ),
      unreachableReason: () => null,
      afterWrite: () => Promise.resolve(),
    });
    await expect(
      rawNotFoundRoute.run({
        workspaceId: WORKSPACE_ID,
        worktreeId: WORKTREE_ID,
        branchName: 'next-branch',
        _meta: { idempotencyKey: randomUUID() },
      }),
    ).rejects.toMatchObject({ reason: 'not-found' });

    // Row disappears between pre-reservation admission and post-git commit →
    // recoveryRequired with afterWrite refresh and recovery-required reservation.
    let listReads = 0;
    const disappearingList = (path: string): Promise<W5FileRead> => {
      if (path === INDEX_PATH)
        return Promise.resolve({
          state: 'present',
          raw: JSON.stringify({ version: 1, workspaces: [READABLE_ENTRY] }),
        });
      if (path === LIST_PATH) {
        listReads += 1;
        return Promise.resolve({
          state: 'present',
          raw: JSON.stringify({
            version: 2,
            worktrees:
              listReads === 1
                ? [
                    {
                      uuid: WORKTREE_ID,
                      displayName: 'task',
                      branchName: 'main',
                      createdAt: '2026-01-01T00:00:00.000Z',
                    },
                  ]
                : [],
          }),
        });
      }
      return Promise.resolve({ state: 'absent' });
    };
    const missingAfterGit = await runThroughDaemonAndRoute({
      readFile: disappearingList,
    });
    expect(missingAfterGit.afterWriteCalls).toBe(1);
    expect(missingAfterGit.stats.recoveryMarks).toBe(1);
    expectOperationPayload(missingAfterGit.error, {
      kind: 'failed_precondition',
      code: 'core.worktree.recoveryRequired',
    });

    // Preflight expectedRevision conflict before Git → revisionConflict, no afterWrite, key released.
    const staleRevision = await runThroughDaemonAndRoute({
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      expectedRevision: 5,
      revisionOverride: 0,
    });
    expect(staleRevision.afterWriteCalls).toBe(0);
    expect(staleRevision.stats.releases).toBe(1);
    expect(staleRevision.stats.recoveryMarks).toBe(0);
    expectOperationPayload(staleRevision.error, {
      kind: 'conflict',
      code: 'core.worktree.revisionConflict',
    });

    // Post-Git expectedRevision race (revision advances while Git runs) →
    // recoveryRequired, afterWrite runs, reservation marked recovery-required.
    const raceHost = makeStatefulMockHost(0);
    const postGitRace = await runThroughDaemonAndRoute({
      host: raceHost,
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      expectedRevision: 0,
      gitRename: () => {
        raceHost.setRevision(1);
        return Promise.resolve();
      },
    });
    expect(postGitRace.afterWriteCalls).toBe(1);
    expect(postGitRace.stats.recoveryMarks).toBe(1);
    expectOperationPayload(postGitRace.error, {
      kind: 'failed_precondition',
      code: 'core.worktree.recoveryRequired',
    });

    // Post-Git concurrent worktrees.json write (W5FileWriteRefusedError) →
    // recoveryRequired (not pre-effect revisionConflict), afterWrite runs,
    // reservation marked recovery-required.
    const fileConflictHost = makeStatefulMockHost(0);
    const postGitFileConflict = await runThroughDaemonAndRoute({
      host: fileConflictHost,
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      gitRename: () => {
        fileConflictHost.failNextCommit(
          new W5FileWriteRefusedError(
            `${W5_ROOT}/workspaces/${WORKSPACE_ID}/worktrees.json`,
          ),
        );
        return Promise.resolve();
      },
    });
    expect(postGitFileConflict.afterWriteCalls).toBe(1);
    expect(postGitFileConflict.stats.recoveryMarks).toBe(1);
    expectOperationPayload(postGitFileConflict.error, {
      kind: 'failed_precondition',
      code: 'core.worktree.recoveryRequired',
    });

    // Undeclared worker.filesystem.* error from guard (e.g. corrupt workspace.json)
    // is conformed onto the core wire so it stays a definite pre-effect refusal
    // instead of degrading into internal / mayHaveCompleted.
    const corruptWorkspaceGuard = await runThroughDaemonAndRoute({
      readFile: reader([READABLE_ENTRY], [WORKTREE_ID]),
      guard: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'worker.filesystem.root.notFound',
            message: 'Workspace configuration is invalid.',
            retry: { kind: 'never' },
          }),
        ),
    });
    expect(corruptWorkspaceGuard.afterWriteCalls).toBe(0);
    expect(corruptWorkspaceGuard.stats.reserves).toBe(0);
    expectOperationPayload(corruptWorkspaceGuard.error, {
      kind: 'failed_precondition',
      retry: { kind: 'never' },
    });

    // Route pre-send in-process answers return undefined (an unselected host
    // or a missing manifest operation). A latched daemon or one found
    // unreachable before the send fails closed with `unavailable` and the
    // request's key (CAN-9913 PR 7.11e). Windows is selected since CAN-9905.
    expect(DAEMON_BRANCH_RENAME_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const sampleParams = {
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      branchName: 'next-branch',
      _meta: { idempotencyKey: randomUUID() },
    };
    let unselectedSessionCalls = 0;
    const unselectedRoute = createDaemonBranchRenameRoute({
      platform: null,
      session: () => {
        unselectedSessionCalls += 1;
        return Promise.reject(
          new Error('should not contact daemon on an unselected host'),
        );
      },
      unreachableReason: () => null,
      afterWrite: () => Promise.resolve(),
    });
    expect(await unselectedRoute.run(sampleParams)).toBeUndefined();
    expect(unselectedSessionCalls).toBe(0);

    let latchedSessionCalls = 0;
    let latchedAfterWrite = 0;
    const latchedRoute = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => false,
      session: () => {
        latchedSessionCalls += 1;
        return Promise.reject(new Error('should not contact a latched daemon'));
      },
      unreachableReason: () => null,
      afterWrite: () => {
        latchedAfterWrite += 1;
        return Promise.resolve();
      },
    });
    let latchedError: unknown;
    try {
      await latchedRoute.run(sampleParams);
    } catch (error) {
      latchedError = error;
    }
    expectOperationPayload(latchedError, {
      kind: 'unavailable',
      details: {
        idempotencyKey: sampleParams._meta.idempotencyKey,
        reason: 'latched',
      },
      retry: { kind: 'same_idempotency_key' },
    });
    expect(latchedSessionCalls).toBe(0);
    expect(latchedAfterWrite).toBe(0);

    const fallbackReasons: string[] = [];
    let unreachableAfterWrite = 0;
    const unreachableRoute = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () => Promise.reject(new Error('ENOENT')),
      unreachableReason: () => 'host_unavailable',
      onFallback: (reason) => {
        fallbackReasons.push(reason);
      },
      afterWrite: () => {
        unreachableAfterWrite += 1;
        return Promise.resolve();
      },
    });
    let unreachableError: unknown;
    try {
      await unreachableRoute.run(sampleParams);
    } catch (error) {
      unreachableError = error;
    }
    expectOperationPayload(unreachableError, {
      kind: 'unavailable',
      details: {
        idempotencyKey: sampleParams._meta.idempotencyKey,
        reason: 'host_unavailable',
      },
      retry: { kind: 'same_idempotency_key' },
    });
    expect(fallbackReasons).toEqual(['host_unavailable']);
    expect(unreachableAfterWrite).toBe(0);

    // A session error that is not a known unreachable daemon propagates as is.
    const unknownError = new Error('session setup failed');
    const unknownRoute = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () => Promise.reject(unknownError),
      unreachableReason: () => null,
      afterWrite: () => Promise.resolve(),
    });
    await expect(unknownRoute.run(sampleParams)).rejects.toBe(unknownError);

    const unadvertisedRoute = createDaemonBranchRenameRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () =>
        Promise.resolve({
          signal: controller.signal,
          manifest: { has: () => false },
          instruction: makeTypedClient(controller.signal, () =>
            Promise.reject(new Error('should not dispatch')),
          ).instruction,
        }),
      unreachableReason: () => null,
      afterWrite: () => Promise.resolve(),
    });
    expect(await unadvertisedRoute.run(sampleParams)).toBeUndefined();

    // Uncertain wire errors (internal, cancelled, deadline_exceeded, unavailable)
    // refresh via afterWrite and surface mayHaveCompleted with same_idempotency_key.
    for (const kind of [
      'internal',
      'cancelled',
      'deadline_exceeded',
      'unavailable',
    ] as const) {
      let uncertainAfterWrite = 0;
      const uncertainRoute = createDaemonBranchRenameRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () =>
          Promise.resolve(
            makeTypedClient(controller.signal, () =>
              Promise.reject(
                new CanopyClientError({
                  kind,
                  message: `Simulated ${kind}`,
                  retry: { kind: 'never' },
                }),
              ),
            ),
          ),
        unreachableReason: () => null,
        afterWrite: () => {
          uncertainAfterWrite += 1;
          return Promise.resolve();
        },
      });
      let caught: unknown;
      try {
        await uncertainRoute.run({
          workspaceId: WORKSPACE_ID,
          worktreeId: WORKTREE_ID,
          branchName: 'next-branch',
          _meta: { idempotencyKey: randomUUID() },
        });
      } catch (error) {
        caught = error;
      }
      expect(uncertainAfterWrite).toBe(1);
      // CAN-10399: coded, so the IPC boundary presents "may have finished".
      expectOperationPayload(caught, {
        kind: 'unavailable',
        code: 'core.worktree.branchRename.outcomeUnknown',
        details: { effects: 'unknown' },
        retry: { kind: 'same_idempotency_key' },
      });
    }
  });
});

describe('recommended connector use here with legacy account refs (CAN-9911)', () => {
  // Main decides a recommended connector's add on its resolved read when
  // stored legacy account refs resolve, as its own add did: a skip writes
  // nothing and never reads as unresolved; an add saves the resolved refs.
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
    // Without the account list the ref stays legacy: the daemon decides.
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
  // A daemon advertising the operation's revision resolves legacy
  // `account:` refs from its own list for the account main names; main then
  // sends them raw and always normalizes the chats on them. An older daemon,
  // or main reading the list in process, keeps main's canonicalization.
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
    // Main's list maps the ref, so its own decision would skip: the stored
    // bytes still hold it, and the daemon's list may decide otherwise.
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
    // Without a stored legacy ref, the callback decides as before.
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
    // Main's list maps the preset to the stored defaults: today's rule sees
    // no change. A resolving daemon compares the stored raw preset with the
    // one its list maps, so main normalizes whatever it predicts.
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
    // Stored raw (legacy) against main's canonical next: the preset changed,
    // and the mapped stored defaults equal it, so no normalization.
    expect(normalize).not.toHaveBeenCalled();
  });

  it('names the account on a Cowork save for a resolving daemon, and a resend to an older one keeps the first settings and account', async () => {
    const instruction = jest
      .fn<Promise<unknown>, unknown[]>()
      .mockRejectedValueOnce(new Error('reply lost'))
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
      ).resolves.toEqual({ workspaceId: 'c' });
      expect(prepareSettings).toHaveBeenCalledTimes(1);
      expect(prepareSettings).toHaveBeenCalledWith({
        stampsWorkEntryBaseline: true,
        resolvesAccountMcpRefsFor: 'acct-1',
      });
      expect(instruction.mock.calls[1]).toEqual(instruction.mock.calls[0]);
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

describe('worktree branch rename fails closed on a daemon outage (CAN-9913 PR 7.11e)', () => {
  // Ruling 17:00 option (b): the local window's own rename, through the
  // command behind `worktree:rename-branch` and main's production route
  // registration, refuses as `unavailable` when the daemon is latched or found
  // unreachable before the send (host setup or connection), and nothing runs
  // in process: no Git effect, no list write, no list effects. Callers the
  // route never sends (a Remote Control bridge, an agent action) keep their
  // in-process rename.
  const windowCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };

  type Outage = 'latched' | 'host_unavailable' | 'connection_lost';

  /**
   * Runs `body` with main's production route registered while the daemon has
   * `outage`, counting connection attempts and noted fallbacks.
   */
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

  async function renameDuringOutage(outage: Outage): Promise<{
    error: unknown;
    idempotencyKey: string;
    gitCalls: number;
    connectionCalls: number;
    fallbacks: unknown[];
  }> {
    const { renameWorktreeBranch } = await import('../worktree-branch-rename');
    let gitCalls = 0;
    const idempotencyKey = randomUUID();
    const {
      result: error,
      connectionCalls,
      fallbacks,
    } = await duringOutage(outage, async (): Promise<unknown> => {
      try {
        await renameWorktreeBranch(
          {
            source: 'desktop',
            workspaceId: 'a',
            worktreeId: oneId,
            newBranchName: 'renamed-during-outage',
            idempotencyKey,
          },
          {
            renameCheckoutBranch: () => {
              gitCalls += 1;
              return Promise.resolve();
            },
          },
          windowCaller,
        );
        return undefined;
      } catch (caught) {
        return caught;
      }
    });
    return { error, idempotencyKey, gitCalls, connectionCalls, fallbacks };
  }

  it.each(['latched', 'host_unavailable', 'connection_lost'] as const)(
    'refuses the window rename as unavailable with its key and renames nothing in process when the daemon is %s',
    async (outage) => {
      const before = readFileSync(listPath(), 'utf8');
      const { error, idempotencyKey, gitCalls, connectionCalls, fallbacks } =
        await renameDuringOutage(outage);
      expect(error).toBeInstanceOf(CanopyOperationError);
      if (!(error instanceof CanopyOperationError)) return;
      expect(error.payload).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey, reason: outage },
        retry: { kind: 'same_idempotency_key' },
      });
      // Never a may-have-completed refusal: nothing was sent.
      expect(error.payload.message).not.toMatch(/may have completed/);
      expect(gitCalls).toBe(0);
      expect(readFileSync(listPath(), 'utf8')).toBe(before);
      // A latched daemon is never asked; an unreachable one is noted once.
      expect(connectionCalls).toBe(outage === 'connection_lost' ? 1 : 0);
      expect(fallbacks).toEqual(
        outage === 'latched' ? [] : [['worktree_branch_renames', outage]],
      );
    },
  );

  it.each(['latched', 'connection_lost'] as const)(
    'shows the renderer background_service_unavailable through worktree:rename-branch, never app.unexpected, when the daemon is %s',
    async (outage) => {
      const electron = await import('electron');
      const { registerWorktreeHandlers } = await import('../../ipc/worktrees');
      const lifecycle =
        await import('../../canopy-runtime/workspace-lifecycle-dispatch');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never);
      const otherInstructions: string[] = [];
      try {
        registerWorktreeHandlers(() => null, {
          // The channel's projection runs its host request, as the registered
          // operation's handler does.
          dispatcher: {
            instruction: async (operation: string) => {
              const projection = lifecycle.takeWorkspaceLifecycleProjection(
                operation as 'core.worktree.branch.rename',
              );
              if (!projection) {
                otherInstructions.push(operation);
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
      const before = readFileSync(listPath(), 'utf8');
      const { result: rejection } = await duringOutage(outage, () =>
        renameBranch(
          { sender: { id: 1, isDestroyed: () => false } },
          {
            projectId: 'a',
            worktreeId: oneId,
            newBranchName: 'renamed-during-outage',
          },
        ).then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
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
      expect(otherInstructions).toEqual([]);
      expect(readFileSync(listPath(), 'utf8')).toBe(before);
    },
  );

  it('leaves a non-window caller to its in-process rename during an outage without contacting the daemon', async () => {
    const callers: (CanopyCallerDescriptor | undefined)[] = [
      undefined,
      {
        ...windowCaller,
        principalId: 'local-desktop-agent',
        clientInstanceId: 'agent-action:1',
      },
    ];
    for (const outage of ['latched', 'connection_lost'] as const) {
      for (const caller of callers) {
        const { result, connectionCalls, fallbacks } = await duringOutage(
          outage,
          () =>
            routeWorktreeBranchRename(
              {
                source: 'desktop',
                workspaceId: 'a',
                worktreeId: oneId,
                newBranchName: 'renamed-during-outage',
              },
              caller,
            ),
        );
        // Undefined sends the rename to its unchanged in-process path.
        expect(result).toBeUndefined();
        expect(connectionCalls).toBe(0);
        expect(fallbacks).toEqual([]);
      }
    }
  });
});

// CAN-9912 L6 D3-1: W5 list and get reads fail closed, no in-process fallback.
registerW5ListFailClosedSuite();
// CAN-9912 D3-2: main answers the daemon's live-state requests.
registerW5LiveStateResponderSuite();
registerW5DestructiveJournalUnreachableSuite();
