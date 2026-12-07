import { createW5RecordHostPort } from '@canopy/core-runtime/node/w5/record-port';
import { createW5CommittedReadCache } from '@canopy/core-runtime/node/w5/committed-read-cache';
import { createCanopyClient } from '@canopy/core-client';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_LIMITS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/file-store';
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
  createSetAsideRecordFolder,
  moveReadableLifecycleJournalFileIntoRecord,
} from '../w5-lifecycle-journal-quarantine';
import {
  getWorkspaceWorktreeCreatedAt,
  isWorkspaceWorktreeCurrent,
  markWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktrees,
  setWorktreeRegistryReconciler,
  updateWorkspaceWorktrees,
  writeWorkspaceConfig,
  writeWorkspaceWorktrees,
} from '../workspace-persistence';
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
        const folderName = await createSetAsideRecordFolder(record, {
          renamed: false,
        });
        const moved: string[] = [];
        for (const [name, contents] of copies)
          moved.push(
            await moveReadableLifecycleJournalFileIntoRecord(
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
