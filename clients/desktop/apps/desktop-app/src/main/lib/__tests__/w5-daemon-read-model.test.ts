import type * as LegacyStorage from './fixtures/w5-legacy-storage';
// CAN-8350 (CAN-7153 PR 2) migration golden: the daemon's workspace and
// worktree list and get over its W5 read model, on a real commit-log host,
// W5e event source and record port. A write is read straight after it
// returns, from any view; a refill that predates a later commit never serves
// its bytes; an out-of-band edit, a new workspace and a revoking or unknown
// outcome each read fresh until the cache re-arms; captures the worker cannot
// serve read live, as desktop does; listings page their first-page snapshot
// across commits; a query held between its record reads answers one view;
// failed refills back off; stopping aborts the refill in flight and starts
// no capture; and a warm repeat neither captures nor parses.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as TsxWorkerThreads from '../../ledger/__tests__/fixtures/tsx-worker-threads';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof TsxWorkerThreads
    >('../../ledger/__tests__/fixtures/tsx-worker-threads')
    .createTsxWorkerThreads(),
);
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<typeof LegacyStorage>('./fixtures/w5-legacy-storage')
    .createLegacyW5StorageMock(),
);
/** Runs after each record read a query's view makes, before the next one. */
let mockAfterRecordRead: ((filePath: string) => Promise<void>) | undefined;
jest.mock('@canopy/core-runtime/node/w5/record-image-repositories', () => {
  const actual = jest.requireActual<typeof RecordImages>(
    '@canopy/core-runtime/node/w5/record-image-repositories',
  );
  return {
    ...actual,
    createW5RecordImageReaders: (
      bindings: Parameters<typeof actual.createW5RecordImageReaders>[0],
    ): ReturnType<typeof actual.createW5RecordImageReaders> =>
      actual.createW5RecordImageReaders({
        root: bindings.root,
        store: {
          read: async (filePath) => {
            const read = await bindings.store.read(filePath);
            await mockAfterRecordRead?.(filePath);
            return read;
          },
        },
      }),
  };
});

import type * as CoreRuntime from '@canopy/core-runtime';
import type { W5CaptureFile } from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import type { W5CommitEventSource } from '@canopy/core-runtime/node/w5/commit-events';
import { fingerprintW5File } from '@canopy/core-runtime/node/w5/commit-log/fingerprint';
import type { W5Resource } from '@canopy/core-runtime/node/w5/commit-log';
import type { W5DaemonReadWork } from '@canopy/core-runtime/node/w5/daemon-read-model';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import type * as ReadHandlers from '@canopy/core-runtime/node/workspace/core-workspace-read-handlers';
import type * as ConfigNormalizer from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type * as Hooks from '@canopy/desktop-shared/hooks';
import type * as RecordImages from '@canopy/core-runtime/node/w5/record-image-repositories';
import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  startW5HostedMetadataHarness,
  type W5HostedMetadataHarness,
  type W5HostedReadsClient,
} from './fixtures/w5-hosted-metadata-harness';
import { requireW5TestConfinementAddon } from './fixtures/w5-test-confinement-addon';
import type { W5RecordPortClient } from '../w5-daemon-record-store';

jest.setTimeout(120_000);

const WORKER = join(__dirname, 'fixtures/w5-commit-log-source-worker.ts');
const GATED_WORKER = join(__dirname, 'fixtures/w5-gated-commit-log-worker.ts');
const CREATED_AT = '2026-09-01T00:00:00Z';

let dir: string;
let harness: W5HostedMetadataHarness;
let records: W5RecordPortClient;
let reads: W5HostedReadsClient;
let work: W5DaemonReadWork[];
let logged: { message: string; reason: string }[];
let stopReads: () => void;

/** The daemon's query module, built in the harness's own module registry. */
function readModules(events: W5CommitEventSource): CoreRuntime.RuntimeModule[] {
  const { createCoreWorkspaceReads } = jest.requireActual<typeof ReadHandlers>(
    '@canopy/core-runtime/node/workspace/core-workspace-read-handlers',
  );
  const { defineRuntimeModule } = jest.requireActual<typeof CoreRuntime>(
    '@canopy/core-runtime',
  );
  const { createWorkspaceConfigNormalizer } = jest.requireActual<
    typeof ConfigNormalizer
  >('@canopy/core-runtime/node/workspace/workspace-config-normalizer');
  const served = createCoreWorkspaceReads({
    events,
    authorityId: 'w5d1',
    // The daemon composes the manifest normalizer from desktop-shared's hooks (CAN-8809).
    normalizer: createWorkspaceConfigNormalizer(
      jest.requireActual<typeof Hooks>('@canopy/desktop-shared/hooks'),
    ),
    onWork: (kind) => work.push(kind),
    log: (message, { reason }) => logged.push({ message, reason }),
  });
  stopReads = (): void => served.stop();
  return [
    defineRuntimeModule({
      name: 'core.workspace.reads',
      plane: 'core',
      services: [
        {
          name: 'core.workspace.reads',
          plane: 'core',
          stop: { 4: () => served.stop() },
        },
      ],
      definitions: {
        queries: {
          'core.workspace.list': CORE_QUERY_DEFINITIONS['core.workspace.list'],
          'core.workspace.get': CORE_QUERY_DEFINITIONS['core.workspace.get'],
          'core.worktree.list': CORE_QUERY_DEFINITIONS['core.worktree.list'],
          'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'core.workspace.list': served.handlers['core.workspace.list'],
          'core.workspace.get': served.handlers['core.workspace.get'],
          'core.worktree.list': served.handlers['core.worktree.list'],
          'core.worktree.get': served.handlers['core.worktree.get'],
        },
        instructions: {},
        streams: {},
      },
    }),
  ];
}

async function start(
  options: { workerEntry?: string; requestTimeoutMs?: number } = {},
): Promise<void> {
  harness = await startW5HostedMetadataHarness({
    dbPath: join(dir, 'w5', 'commit-log.sqlite'),
    root: join(dir, 'workspaces'),
    workerEntry: options.workerEntry ?? WORKER,
    daemonOwned: ['workspace_index', 'workspace_manifest', 'worktree_list'],
    extraModules: readModules,
    ...(options.requestTimeoutMs !== undefined && {
      requestTimeoutMs: options.requestTimeoutMs,
    }),
  });
  records = await harness.connectRecords('electron-main');
  reads = await harness.connectReads('electron-main');
}

// win32 captures read through the owned-child addon, as a real daemon's do;
// without it every capture refuses and nothing is ever served.
beforeAll(requireW5TestConfinementAddon);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'w5-daemon-reads-')));
  mkdirSync(join(dir, 'workspaces'), { recursive: true });
  work = [];
  logged = [];
});

afterEach(async () => {
  mockAfterRecordRead = undefined;
  jest.restoreAllMocks();
  rmSync(join(dir, 'w5', 'write-gate'), { force: true });
  await harness.close();
  rmSync(dir, { recursive: true, force: true });
});

// --- Records ---------------------------------------------------------------

const pathOf = (file: W5CaptureFile): string =>
  'workspaceId' in file
    ? join(
        harness.root,
        file.workspaceId,
        file.kind === 'manifest' ? 'workspace.json' : 'worktrees.json',
      )
    : join(harness.root, 'index.json');

const onDisk = (file: W5CaptureFile): string | null =>
  existsSync(pathOf(file)) ? readFileSync(pathOf(file), 'utf8') : null;

const indexOf = (ids: readonly string[]): string =>
  JSON.stringify({
    version: 1,
    workspaces: ids.map((id, order) => ({
      id,
      name: `Project ${id}`,
      type: 'multi-repo',
      color: '#7C3AED',
      order,
    })),
  });

const manifestOf = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, type: 'multi-repo', repos: [], ...extra });

const worktreesOf = (ids: readonly string[]): string =>
  JSON.stringify({
    version: 1,
    worktrees: ids.map((id) => ({
      id,
      branchName: `branch-${id}`,
      createdAt: CREATED_AT,
    })),
  });

const uuid = (workspaceId: string, name: string): string =>
  deriveWorktreeUuid(workspaceId, name, CREATED_AT);

/** One record-port commit of whole files, as Electron's store sends it. */
function commit(
  files: readonly [W5CaptureFile, string | null][],
  advance: readonly W5Resource[],
  client: W5RecordPortClient = records,
): Promise<unknown> {
  return client.instruction('core.workspaceRecords.commit', {
    operation: 'core.workspace.update',
    advance: [...advance],
    files: files.map(([target, contents]) => ({
      target,
      contents,
      previousFingerprint: fingerprintW5File(onDisk(target)),
    })),
    outcome: null,
  });
}

/** A new workspace: its index row, manifest and worktree list. */
async function create(
  workspaceId: string,
  listed: readonly string[],
  worktrees: readonly string[] = ['wt-1'],
): Promise<void> {
  await commit(
    [
      [{ kind: 'index' }, indexOf(listed)],
      [{ kind: 'manifest', workspaceId }, manifestOf()],
      [{ kind: 'worktrees', workspaceId }, worktreesOf(worktrees)],
    ],
    [
      { kind: 'workspaces' },
      { kind: 'workspace', workspaceId },
      { kind: 'worktrees', workspaceId },
    ],
  );
}

const MANIFEST_A = { kind: 'manifest', workspaceId: 'a' } as const;

// --- Queries ---------------------------------------------------------------

const getA = (): Promise<{
  itemSortMode?: string;
  revision?: number;
  name: string;
}> => reads.query('core.workspace.get', { workspaceId: 'a' });

const listed = async (): Promise<string[]> =>
  (await reads.query('core.workspace.list', {})).items.map(
    (item) => item.workspaceId,
  );

/** Repeats `query` until the read model serves it; returns that answer. */
async function servedAnswer<T>(query: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const before = work.length;
    const answer = await query();
    if (work.slice(before).includes('served')) return answer;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('The read model never served the query');
}

/** What the next `query` did. */
async function workOf<T>(
  query: () => Promise<T>,
): Promise<{ answer: T; did: W5DaemonReadWork[] }> {
  const before = work.length;
  const answer = await query();
  return { answer, did: work.slice(before) };
}

const all = (): Promise<unknown[]> =>
  Promise.all([
    reads.query('core.workspace.list', {}),
    reads.query('core.workspace.get', { workspaceId: 'a' }),
    reads.query('core.worktree.list', { scope: { workspaceId: 'a' } }),
    reads.query('core.worktree.list', {}),
    reads.query('core.worktree.get', { worktreeId: uuid('a', 'wt-1') }),
    reads.query('core.worktree.get', {
      worktreeId: uuid('a', 'wt-1'),
      scope: { workspaceId: 'a' },
    }),
  ]);

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Marks the read model's own refill captures. The model records its work
 * just before it asks for a capture, and the harness hook runs synchronously
 * inside that call, so the last work names the capture.
 */
function markRefills(): Set<object> {
  const refills = new Set<object>();
  harness.hooks.beforeCapture = (request): Promise<void> => {
    if (work.at(-1) === 'refill-capture') refills.add(request);
    return Promise.resolve();
  };
  return refills;
}

type QueryPath = Extract<W5DaemonReadWork, 'served' | 'fresh-capture' | 'live'>;
const QUERY_PATHS: readonly W5DaemonReadWork[] = [
  'served',
  'fresh-capture',
  'live',
];

/** How the latest query read: from the cache, a fresh capture or live. */
const latestPath = (): W5DaemonReadWork | undefined =>
  [...work].reverse().find((kind) => QUERY_PATHS.includes(kind));

/**
 * Starts `query` until one reads by `path`, and holds that one after its
 * index read, before its manifest read.
 */
async function heldAfterIndexRead<T>(
  path: QueryPath,
  query: () => Promise<T>,
): Promise<{ answer: Promise<T>; release: () => void }> {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = (): void => undefined;
  const paused = new Promise<'paused'>((resolve) => {
    reached = (): void => resolve('paused');
  });
  mockAfterRecordRead = async (filePath): Promise<void> => {
    if (filePath !== pathOf({ kind: 'index' }) || latestPath() !== path) return;
    mockAfterRecordRead = undefined;
    reached();
    await held;
  };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const answer = query();
    const settled = answer.then(
      () => 'settled' as const,
      () => 'settled' as const,
    );
    if ((await Promise.race([paused, settled])) === 'paused')
      return { answer, release };
    await delay(5);
  }
  throw new Error(`No query read by ${path}`);
}

describe("the daemon's workspace and worktree reads (CAN-8350)", () => {
  test('a cold query captures; a warm repeat neither captures nor parses', async () => {
    await start();
    await create('a', ['a'], ['wt-1', 'wt-2']);
    const cold = await workOf(getA);
    expect(cold.did).toContain('fresh-capture');
    expect(cold.answer).toMatchObject({
      name: 'Project a',
      revision: await harness.revision({ kind: 'workspace', workspaceId: 'a' }),
    });
    await servedAnswer(listed);
    // Every shape once, so each served file is parsed once.
    const first = await all();
    const captures = harness.captures();
    const repeat = await workOf(all);
    expect(repeat.answer).toEqual(first);
    expect(harness.captures()).toBe(captures);
    expect(repeat.did).toEqual(Array.from(first, () => 'served'));
    expect(first[4]).toMatchObject({
      worktreeId: uuid('a', 'wt-1'),
      workspaceId: 'a',
    });
    expect(first[2]).toMatchObject({
      collectionRevision: await harness.revision({
        kind: 'worktrees',
        workspaceId: 'a',
      }),
    });
  });

  test('a write is read straight after it returns, whichever view committed it', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(getA);
    await commit(
      [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    const revision = await harness.revision({
      kind: 'workspace',
      workspaceId: 'a',
    });
    expect(await getA()).toMatchObject({
      itemSortMode: 'last-updated',
      revision,
    });
    // The observer runs before the decision queue releases: the next
    // commit's host call already reads the last one, from another origin.
    const other = await harness.connectRecords('other-origin');
    let during: unknown;
    harness.hooks.commit.before = async (): Promise<void> => {
      harness.hooks.commit.before = undefined;
      during = await getA();
    };
    await commit(
      [[MANIFEST_A, manifestOf({ itemSortMode: 'manual' })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
      other,
    );
    expect(during).toMatchObject({ itemSortMode: 'last-updated', revision });
    expect(await getA()).toMatchObject({ itemSortMode: 'manual' });
    expect(await servedAnswer(getA)).toMatchObject({
      itemSortMode: 'manual',
      revision: await harness.revision({ kind: 'workspace', workspaceId: 'a' }),
    });
  });

  test('a commit of unchanged bytes is read with its new revision', async () => {
    await start();
    await create('a', ['a']);
    const served = await servedAnswer(getA);
    // Nothing on disk moves, so only the observed decision can tell.
    await commit(
      [[MANIFEST_A, onDisk(MANIFEST_A)]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    const revision = await harness.revision({
      kind: 'workspace',
      workspaceId: 'a',
    });
    expect(revision).toBeGreaterThan(served.revision ?? 0);
    expect(await getA()).toMatchObject({ revision });
    expect(await servedAnswer(getA)).toMatchObject({ revision });
  });

  test('a root first created after the first query is served once it exists', async () => {
    rmSync(join(dir, 'workspaces'), { recursive: true, force: true });
    await start();
    expect(await listed()).toEqual([]);
    mkdirSync(join(dir, 'workspaces'), { recursive: true });
    await create('a', ['a']);
    expect(await servedAnswer(listed)).toEqual(['a']);
  });

  test('a refill captured before a later commit never serves its older bytes', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(getA);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => undefined;
    const refilling = new Promise<void>((resolve) => {
      reached = resolve;
    });
    harness.hooks.afterCapture = async (): Promise<void> => {
      harness.hooks.afterCapture = undefined;
      reached();
      await held;
    };
    await commit(
      [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    // The refill that commit started has captured it and waits.
    await refilling;
    await commit(
      [[MANIFEST_A, manifestOf({ alwaysShow: false })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    release();
    expect(await getA()).toMatchObject({ alwaysShow: false });
    expect(await servedAnswer(getA)).toMatchObject({
      alwaysShow: false,
      itemSortMode: 'manual',
      revision: await harness.revision({ kind: 'workspace', workspaceId: 'a' }),
    });
  });

  test('an out-of-band edit to a served file is a miss that returns its fresh bytes', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(getA);
    writeFileSync(
      pathOf(MANIFEST_A),
      manifestOf({ itemSortMode: 'last-updated' }),
    );
    const edited = await workOf(getA);
    expect(edited.did).toEqual(
      expect.arrayContaining(['stamp-miss', 'fresh-capture']),
    );
    expect(edited.answer).toMatchObject({ itemSortMode: 'last-updated' });
    expect(await servedAnswer(getA)).toMatchObject({
      itemSortMode: 'last-updated',
    });
  });

  test('a new workspace is listed at once, and served again after the broad re-arm', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(listed);
    await create('b', ['a', 'b']);
    expect(await listed()).toEqual(['a', 'b']);
    expect(await servedAnswer(listed)).toEqual(['a', 'b']);
    expect(
      await servedAnswer(() =>
        reads.query('core.worktree.get', { worktreeId: uuid('b', 'wt-1') }),
      ),
    ).toMatchObject({ workspaceId: 'b' });
  });

  test('an abandoned conflict revokes serving until a broad refill re-arms it', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(getA);
    // An edit outside the log between preflight and apply: the daemon
    // records the commit, abandons it on the clean conflict and refuses it.
    harness.hooks.commit.before = (): Promise<void> => {
      harness.hooks.commit.before = undefined;
      writeFileSync(pathOf(MANIFEST_A), manifestOf({ alwaysShow: false }));
      return Promise.resolve();
    };
    await expect(
      commit(
        [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
        [{ kind: 'workspace', workspaceId: 'a' }],
      ),
    ).rejects.toThrow();
    const after = await workOf(getA);
    expect(after.did).toContain('fresh-capture');
    expect(after.answer).toMatchObject({ alwaysShow: false });
    // Abandoned history never publishes the workspace's revision.
    expect(after.answer.revision).toBeUndefined();
    expect(await servedAnswer(getA)).toEqual(after.answer);
  });

  test('a commit whose outcome is unknown reads as recovered by the replacement worker', async () => {
    await start({ workerEntry: GATED_WORKER, requestTimeoutMs: 2_000 });
    await create('a', ['a']);
    await servedAnswer(getA);
    const gate = join(dir, 'w5', 'write-gate');
    writeFileSync(gate, '');
    await expect(
      commit(
        [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
        [{ kind: 'workspace', workspaceId: 'a' }],
      ),
    ).rejects.toThrow();
    rmSync(gate, { force: true });
    rmSync(`${gate}.reached`, { force: true });
    const after = await workOf(getA);
    expect(after.did).toContain('fresh-capture');
    expect(after.answer).toMatchObject({ itemSortMode: 'last-updated' });
    expect(await servedAnswer(getA)).toMatchObject({
      itemSortMode: 'last-updated',
      revision: await harness.revision({ kind: 'workspace', workspaceId: 'a' }),
    });
  });

  test('captures the worker cannot serve read live, as desktop does', async () => {
    await start();
    await create('a', ['a']);
    await servedAnswer(getA);
    // A manifest over the capture's byte limit.
    writeFileSync(
      pathOf(MANIFEST_A),
      manifestOf({
        itemSortMode: 'last-updated',
        padding: 'x'.repeat(9 * 1024 * 1024),
      }),
    );
    const large = await workOf(getA);
    expect(large.did).toContain('live');
    expect(large.answer).toMatchObject({ itemSortMode: 'last-updated' });
    // Live reads publish no revision: nothing captured verifies one.
    expect(large.answer.revision).toBeUndefined();
    // A workspace id the capture cannot name.
    const unnamed = await workOf(() =>
      reads
        .query('core.workspace.get', { workspaceId: 'CON' })
        .catch((error: unknown) => error),
    );
    expect(unnamed.did).toEqual(['live']);
    expect(unnamed.answer).toMatchObject({ payload: { kind: 'not_found' } });
    // An index whose bytes are not UTF-8 discovery will not follow.
    writeFileSync(pathOf(MANIFEST_A), manifestOf());
    const index = Buffer.from(indexOf(['a']).replace('Project a', 'Project ~'));
    index[index.indexOf('~')] = 0xff;
    writeFileSync(pathOf({ kind: 'index' }), index);
    const undecodable = await workOf(listed);
    expect(undecodable.did).toContain('live');
    expect(undecodable.answer).toEqual(['a']);
  });

  test('a listing pages its first-page snapshot across commits, for its caller only', async () => {
    await start();
    await create('a', ['a']);
    await create('b', ['a', 'b']);
    await servedAnswer(listed);
    const first = await reads.query('core.workspace.list', { pageSize: 1 });
    expect(first.items.map((item) => item.workspaceId)).toEqual(['a']);
    if (!first.nextCursor) throw new Error('A two-page listing continues');
    await create('c', ['c', 'a', 'b']);
    const second = await reads.query('core.workspace.list', {
      pageSize: 1,
      cursor: first.nextCursor,
    });
    expect(second.items.map((item) => item.workspaceId)).toEqual(['b']);
    expect(second.collectionRevision).toBe(first.collectionRevision);
    const stranger = await harness.connectReads('another-client');
    await expect(
      stranger.query('core.workspace.list', {
        pageSize: 1,
        cursor: first.nextCursor,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
  });

  test('stopping aborts the refill in flight, refuses earlier cursors and starts no capture of its own', async () => {
    await start();
    await create('a', ['a']);
    await create('b', ['a', 'b']);
    await servedAnswer(listed);
    const page = await reads.query('core.workspace.list', { pageSize: 1 });
    if (!page.nextCursor) throw new Error('A two-page listing continues');
    // The refill the next commit starts is held once its capture returns.
    const refills = markRefills();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refillSignal: AbortSignal | undefined;
    const refilling = new Promise<void>((resolve) => {
      harness.hooks.afterCapture = async (request, signal): Promise<void> => {
        if (!refills.has(request)) return;
        harness.hooks.afterCapture = undefined;
        refillSignal = signal;
        resolve();
        await held;
      };
    });
    await commit(
      [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    await refilling;
    expect(refillSignal?.aborted).toBe(false);
    stopReads();
    expect(refillSignal?.aborted).toBe(true);
    const captures = harness.captures();
    const workers = harness.host().workersStarted;
    const since = work.length;
    release();
    // Neither the released refill nor a decision after the stop captures.
    await commit(
      [[MANIFEST_A, manifestOf({ alwaysShow: false })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    await delay(100);
    expect(work.slice(since)).toEqual([]);
    expect(harness.captures()).toBe(captures);
    // Teardown dropped every listing.
    await expect(
      reads.query('core.workspace.list', {
        pageSize: 1,
        cursor: page.nextCursor,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    // A query still answers, from its own fresh capture alone.
    const stopped = await workOf(getA);
    expect(stopped.did.filter((kind) => kind !== 'parse')).toEqual([
      'fresh-capture',
    ]);
    expect(stopped.answer).toMatchObject({
      alwaysShow: false,
      itemSortMode: 'manual',
    });
    await delay(100);
    expect(harness.captures()).toBe(captures + 1);
    expect(harness.host().workersStarted).toBe(workers);
    // And pins no more listings.
    await expect(
      reads.query('core.workspace.list', { pageSize: 1 }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });

  test('a failing refill leaves queries on the fresh path, backs off, and serves once one succeeds', async () => {
    // Backoff reads the clock: skew it forward instead of waiting.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    await start();
    await create('a', ['a'], ['wt-1', 'wt-2']);
    let failing = true;
    let refills = 0;
    harness.hooks.beforeCapture = (): Promise<void> => {
      if (work.at(-1) !== 'refill-capture') return Promise.resolve();
      refills += 1;
      return failing
        ? Promise.reject(new Error(`No capture under ${harness.root}`))
        : Promise.resolve();
    };
    const fresh = await workOf(all);
    expect(fresh.did).not.toContain('served');
    // The first query's broad refill failed.
    await until(() => logged.length === 1, 'the first refill to fail');
    expect(refills).toBe(1);
    // Misses and decisions inside the backoff start no refill.
    for (let round = 0; round < 5; round += 1)
      expect(await all()).toEqual(fresh.answer);
    await commit(
      [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
      [{ kind: 'workspace', workspaceId: 'a' }],
    );
    expect(await getA()).toMatchObject({ itemSortMode: 'last-updated' });
    expect(
      (
        await reads.query('core.worktree.list', { scope: { workspaceId: 'a' } })
      ).items.map((item) => item.worktreeId),
    ).toEqual([uuid('a', 'wt-1'), uuid('a', 'wt-2')]);
    expect(refills).toBe(1);
    // Past the first backoff a miss retries once, and the next wait doubles.
    skew += 1_001;
    await getA();
    await until(() => logged.length === 2, 'the second refill to fail');
    skew += 1_001;
    for (let round = 0; round < 5; round += 1) await getA();
    expect(refills).toBe(2);
    // Past that wait a refill succeeds, and the cache serves again.
    failing = false;
    skew += 1_000;
    expect(await servedAnswer(getA)).toMatchObject({
      itemSortMode: 'last-updated',
      revision: await harness.revision({ kind: 'workspace', workspaceId: 'a' }),
    });
    expect(refills).toBeGreaterThan(2);
    // One line per failure, naming no host path.
    expect(logged).toEqual([
      { message: 'W5 read model refill failed', reason: 'Error' },
      { message: 'W5 read model refill failed', reason: 'Error' },
    ]);
  });

  test.each(['fresh-capture', 'served', 'live'] as const)(
    'a query held between its record reads (%s) answers one view while a commit lands',
    async (path) => {
      await start();
      await create('a', ['a']);
      const renamed = (name: string): string =>
        indexOf(['a']).replace('Project a', name);
      if (path !== 'live') {
        // Served: new images for both files, so the next served read parses them.
        if (path === 'served') await servedAnswer(getA);
        await commit(
          [
            [{ kind: 'index' }, renamed('Before')],
            [MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })],
          ],
          [{ kind: 'workspaces' }, { kind: 'workspace', workspaceId: 'a' }],
        );
      }
      if (path === 'live')
        // Over the capture's byte limit, so the query reads live.
        writeFileSync(
          pathOf(MANIFEST_A),
          manifestOf({
            itemSortMode: 'last-updated',
            padding: 'x'.repeat(9 * 1024 * 1024),
          }),
        );
      const before = {
        name: path === 'live' ? 'Project a' : 'Before',
        itemSortMode: 'last-updated',
      };
      const view = (answer: {
        name: string;
        itemSortMode?: string;
      }): object => ({
        name: answer.name,
        itemSortMode: answer.itemSortMode,
      });
      const { answer, release } = await heldAfterIndexRead(path, getA);
      const refills = markRefills();
      const refilled = new Promise<void>((resolve) => {
        harness.hooks.afterCapture = (request): Promise<void> => {
          if (refills.has(request)) resolve();
          return Promise.resolve();
        };
      });
      // Both files change while the query holds its index.
      const landing = commit(
        [
          [{ kind: 'index' }, renamed('After')],
          [MANIFEST_A, manifestOf({ alwaysShow: false })],
        ],
        [{ kind: 'workspaces' }, { kind: 'workspace', workspaceId: 'a' }],
      );
      // A live read holds the decision queue; captured reads let it land,
      // and the served one lets the refill it starts land too.
      if (path === 'live') await Promise.race([landing, delay(300)]);
      else await landing;
      if (path === 'served') {
        await refilled;
        await delay(20);
      }
      release();
      // All before the commit, or all after it; never a mix.
      expect([
        before,
        { name: 'After', itemSortMode: 'manual' },
      ]).toContainEqual(view(await answer));
      await landing;
      expect(view(await getA())).toEqual({
        name: 'After',
        itemSortMode: 'manual',
      });
    },
  );
  test('a failed rebuild after serving costs one refill and one line per backoff, however many queries miss', async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    await start();
    await create('a', ['a'], ['wt-1', 'wt-2']);
    await servedAnswer(all);
    const refills: string[] = [];
    harness.hooks.beforeCapture = (request): Promise<void> => {
      if (work.at(-1) !== 'refill-capture') return Promise.resolve();
      refills.push(request.discoverWorkspaces ? 'broad' : 'marked');
      return Promise.reject(new Error('No capture'));
    };
    // An abandoned conflict revokes serving; its broad rebuild fails.
    harness.hooks.commit.before = (): Promise<void> => {
      harness.hooks.commit.before = undefined;
      writeFileSync(pathOf(MANIFEST_A), manifestOf({ alwaysShow: false }));
      return Promise.resolve();
    };
    await expect(
      commit(
        [[MANIFEST_A, manifestOf({ itemSortMode: 'last-updated' })]],
        [{ kind: 'workspace', workspaceId: 'a' }],
      ),
    ).rejects.toThrow();
    await until(() => logged.length === 1, 'the rebuild to fail');
    // Past the backoff, six concurrent misses start one rebuild and nothing
    // beside it: no marked refill of the files the failed one left dirty.
    skew += 1_001;
    const answers = await all();
    await until(() => logged.length === 2, 'the retry to fail');
    await delay(100);
    expect(refills).toEqual(['broad', 'broad']);
    expect(logged).toHaveLength(2);
    expect(answers[1]).toMatchObject({ alwaysShow: false });
  });

  test('a failed refill logs one line, however many misses joined it', async () => {
    await start();
    await create('a', ['a'], ['wt-1', 'wt-2']);
    await servedAnswer(all);
    let refills = 0;
    harness.hooks.beforeCapture = (): Promise<void> => {
      if (work.at(-1) !== 'refill-capture') return Promise.resolve();
      refills += 1;
      return Promise.reject(new Error('No capture'));
    };
    // Out-of-band edits: every concurrent query misses on its stamps and
    // joins the same queued refill.
    writeFileSync(pathOf(MANIFEST_A), manifestOf({ alwaysShow: false }));
    writeFileSync(
      pathOf({ kind: 'worktrees', workspaceId: 'a' }),
      worktreesOf(['wt-1']),
    );
    const answers = await all();
    expect(answers[1]).toMatchObject({ alwaysShow: false });
    await until(() => refills > 0 && logged.length > 0, 'a refill to fail');
    await delay(100);
    expect(logged).toHaveLength(refills);
  });
});
