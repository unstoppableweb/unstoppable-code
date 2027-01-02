import * as fs from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type * as Storage from '@canopy/core-runtime/storage';
import {
  isTerminalRecordEnvelope,
  TerminalRecordAuthority,
  TerminalRecordRepository,
  type TerminalRecordEnvelope,
} from '@canopy/core-runtime/node/terminal/record';
import type { TerminalRecords } from '@canopy/core-runtime/node/terminal/record/codec';
import type {
  LoadWorktreeTerminalStateResponse,
  SaveWorktreeTerminalStateRequest,
} from '@canopy/desktop-shared/types';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type * as Paths from '../../lib/paths';
import { isRecord } from '../../lib/type-guards';
import type { WorkerTerminalRecordOp } from '@canopy/protocol/canopy-core';
import {
  enqueueTerminalRecordOp,
  TerminalPersistenceStore,
} from '../persistence';
import {
  recordApplyParamsFor,
  type TerminalRecordClientPort,
} from '../record-client';
import {
  emptyTerminalRecordOutbox,
  TerminalRecordOutbox,
  type TerminalRecordScopeOutbox,
} from '../record-outbox';
import { fixture, session } from './fixtures/terminal-persistence';

let mockRoot: string;
const mockInstalls: string[] = [];
let mockBlocked: string[] = [];
let mockUnreadable: string | undefined;
let mockRefused: string[] = [];
const mockLegacy = (p: string, w: string, file: string): string =>
  join(mockRoot, 'workspaces', p, 'worktree-data', w, file);
jest.mock('../../lib/paths', () => ({
  getWorktreeTerminalStateFilePath: (p: string, w: string): string =>
    mockLegacy(p, w, 'terminal-state.json'),
  getWorktreeTerminalPresentationFilePath: (p: string, w: string): string =>
    mockLegacy(p, w, 'terminal-presentation.json'),
  getWorktreeTerminalReplayWitnessFilePath: (
    p: string,
    w: string,
    id: string,
  ): string =>
    mockLegacy(
      p,
      w,
      `terminal-replay-witness.${createHash('sha256').update(id).digest('hex')}.json`,
    ),
  getWorktreeTerminalLegacyLayout: (): 'workspaces' => 'workspaces',
  getTerminalOutboxDataRoot: (): string => mockRoot,
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
}));
jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof Storage>(
    '@canopy/core-runtime/storage',
  );
  return {
    ...actual,
    get STORAGE_OWNERSHIP(): readonly Storage.StorageOwnershipRow[] {
      return actual.STORAGE_OWNERSHIP.map((row) =>
        mockRefused.includes(row.id)
          ? { ...row, transitionOwner: 'offline' }
          : row,
      );
    },
  };
});
const mockInstall = (from: fs.PathLike, to: fs.PathLike): void => {
  if (String(from).endsWith('.tmp') && mockBlocked.includes(String(to)))
    throw Object.assign(new Error('install blocked'), { code: 'EIO' });
  if (
    String(from).endsWith('.tmp') &&
    (to === recordPath() || to === oldFile())
  )
    mockInstalls.push(String(to));
};
const mockRead = (path: unknown): void => {
  if (mockUnreadable !== undefined && path === mockUnreadable)
    throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
};
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof fs>('node:fs');
  return {
    ...actual,
    readFileSync: (
      ...args: Parameters<typeof fs.readFileSync>
    ): string | Buffer => {
      mockRead(args[0]);
      return Reflect.apply(actual.readFileSync, actual, args);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike): void => {
      mockInstall(from, to);
      actual.renameSync(from, to);
    },
  };
});
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof fsPromises>('node:fs/promises');
  return {
    ...actual,
    readFile: async (
      ...args: Parameters<typeof fsPromises.readFile>
    ): Promise<string | Buffer> => {
      mockRead(args[0]);
      return Reflect.apply(actual.readFile, actual, args);
    },
    rename: async (from: fs.PathLike, to: fs.PathLike): Promise<void> => {
      mockInstall(from, to);
      await actual.rename(from, to);
    },
  };
});

let up = true;
let applies = 0;
let applyRevision = 3;
let epoch = 0;
let authority: TerminalRecordAuthority;
const stores: TerminalPersistenceStore[] = [];
const newAuthority = (): TerminalRecordAuthority =>
  new TerminalRecordAuthority({
    repository: new TerminalRecordRepository({
      dataRoot: mockRoot,
      flushDirectorySync: () => undefined,
    }),
    installDebounceMs: 1,
  });
function recordsFor(owner: number): TerminalRecordClientPort {
  const reach = <T>(run: () => T): Promise<T> =>
    up && owner === epoch
      ? Promise.resolve().then(run)
      : Promise.reject(new Error('down'));
  return {
    available: () => Promise.resolve(up && owner === epoch),
    open: (client) => reach(() => authority.open(client)),
    historyRead: (params) => reach(() => authority.historyRead(params)),
    apply: (params) =>
      reach(() => {
        applies += 1;
        return authority.apply(recordApplyParamsFor(params, applyRevision));
      }),
    retire: (params) => reach(() => void authority.retire(params)),
    shutdown: (signal) => reach(() => void authority.shutdown(signal)),
  };
}

const oldFile = (w = 'w'): string => mockLegacy('p', w, 'terminal-state.json');
const layoutFile = (): string =>
  mockLegacy('p', 'w', 'terminal-presentation.json');
const recordPath = (): string =>
  join(mockRoot, 'terminal-records', 'p', 'w', 'record.json');
const outboxPath = (): string => join(mockRoot, 'terminal-record-outbox.json');
const text = (path: string): string => fs.readFileSync(path, 'utf8');
function seed(value: unknown = fixture(), path = oldFile()): string {
  const bytes = typeof value === 'string' ? value : JSON.stringify(value);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, bytes);
  return bytes;
}
function read(path = oldFile()): Record<string, unknown> {
  const value: unknown = JSON.parse(text(path));
  if (!isRecord(value)) throw new Error(`Expected a record at ${path}`);
  return value;
}
function readRecord(): TerminalRecordEnvelope {
  const value = read(recordPath());
  if (!isTerminalRecordEnvelope(value)) throw new Error('Expected a record');
  return value;
}
const besideRecord = (start: string): string[] =>
  fs
    .readdirSync(dirname(recordPath()))
    .filter((name) => name.startsWith(start))
    .map((name) => text(join(dirname(recordPath()), name)));
function newStore(): TerminalPersistenceStore {
  const root = mockRoot;
  const store = new TerminalPersistenceStore({
    records: recordsFor(epoch),
    outbox: new TerminalRecordOutbox(() => root),
  });
  stores.push(store);
  return store;
}
const load = (
  store: TerminalPersistenceStore,
  w = 'w',
): Promise<LoadWorktreeTerminalStateResponse> =>
  store.loadWorktreeState('p', w);
async function open(): Promise<TerminalPersistenceStore> {
  const store = newStore();
  store.start();
  await load(store);
  return store;
}
const reopened = async (w = 'w'): Promise<LoadWorktreeTerminalStateResponse> =>
  load(await open(), w);
async function save(
  store: TerminalPersistenceStore,
  patch: Partial<SaveWorktreeTerminalStateRequest>,
): Promise<void> {
  const state = await load(store);
  store.saveWorktreeState({
    ...state,
    projectId: 'p',
    worktreeId: 'w',
    ...patch,
  });
}
async function settle(store: TerminalPersistenceStore): Promise<void> {
  await store.drainAll();
  store.flushAllSync();
  await store.drainAll();
  authority.flushSync();
}
const print = (
  store: TerminalPersistenceStore,
  id: string,
  output: string | Buffer,
  w = 'w',
): void => store.appendTerminalOutput('p', w, id, Buffer.from(output));
const ids = ({ terminals }: LoadWorktreeTerminalStateResponse): string[] =>
  terminals.map((entry) => entry.session.id);
const printed = ({ terminals }: LoadWorktreeTerminalStateResponse): string[] =>
  terminals.map(({ scrollbackLines }) => scrollbackLines.join('\n'));
const lineageOf = (bytes: string): string =>
  `legacy/${createHash('sha256')
    .update(JSON.stringify(['p', 'w', Buffer.from(bytes).toString('base64')]))
    .digest('hex')}`;
const layoutOf = (lineage: string): TerminalRecords['presentation'] => ({
  version: 1,
  lineage,
  drawerCollapsed: false,
  groups: [
    {
      bindingKey: 'legacy-group/0',
      paneOrder: ['legacy-pane/0', 'legacy-pane/1'],
      focusedTerminalId: 'b',
      splitSizes: [0.25, 0.75],
    },
  ],
  activeGroupId: 'g',
  groupOrdinals: { g: 7 },
  nextGroupOrdinal: 8,
  groupCustomNames: { g: 'Development' },
});
const anyString: unknown = expect.any(String);
const migrated = (): object => {
  const { version, ...state } = fixture();
  expect(version).toBe(1);
  return {
    ...state,
    liveTerminalIds: [],
    history: { status: 'available' },
    viewToken: anyString,
  };
};
const group = (
  terminalIds: string[],
  splitSizes = terminalIds.map(() => 1 / terminalIds.length),
  id = 'g',
): SaveWorktreeTerminalStateRequest['groups'][number] => ({
  id,
  terminalIds,
  focusedTerminalId: terminalIds[0],
  splitSizes,
});
function rewriteRecord(
  change: (record: TerminalRecordEnvelope['record']) => object,
): string {
  const envelope = readRecord();
  const bytes = JSON.stringify({
    ...envelope,
    record: change(envelope.record),
  });
  authority.dispose();
  authority = newAuthority();
  return seed(bytes, recordPath());
}
const FENCE = { version: 3, movedTo: 'terminal-record-authority' };
const FLUSH_FAILED = 'Terminal record flush failed for 1 scopes.';

beforeEach(() => {
  mockRoot = fs.mkdtempSync(join(tmpdir(), 'terminal-pair-'));
  mockBlocked = [];
  mockInstalls.length = 0;
  mockUnreadable = undefined;
  mockRefused = [];
  up = true;
  applies = 0;
  applyRevision = 3;
  authority = newAuthority();
});
afterEach(() => {
  epoch += 1;
  for (const store of stores.splice(0))
    store.markAllLiveTerminalsExited('app-quit');
  authority.dispose();
  fs.rmSync(mockRoot, { recursive: true, force: true });
});

describe('terminals saved by an older version', () => {
  it('move over completely, and their old file stays whole until they have', async () => {
    const bytes = seed();
    mockBlocked = [recordPath()];
    const store = newStore();
    expect(await load(store)).toMatchObject({ terminals: fixture().terminals });
    expect(fs.existsSync(recordPath())).toBe(false);
    mockBlocked = [];
    await load(store);
    const worker = {
      bindings: [
        {
          key: 'legacy-group/0',
          groupId: 'g',
          members: [
            { key: 'legacy-pane/0', terminalId: 'a' },
            { key: 'legacy-pane/1', terminalId: 'b' },
          ],
        },
      ],
      terminals: fixture().terminals,
      terminalCustomNames: { a: 'API', b: 'Build' },
    };
    expect(readRecord()).toMatchObject({ lineage: lineageOf(bytes) });
    expect(readRecord().record).toEqual(worker);
    mockBlocked = [recordPath()];
    await expect(settle(store)).rejects.toThrow(FLUSH_FAILED);
    expect(text(oldFile())).toBe(bytes);
    mockBlocked = [oldFile()];
    await settle(store);
    expect(readRecord().record.presentation).toEqual(
      layoutOf(lineageOf(bytes)),
    );
    expect(text(oldFile())).toBe(bytes);
    mockBlocked = [];
    await load(store);
    expect(mockInstalls).toEqual([recordPath(), recordPath(), oldFile()]);
    expect(readRecord().record).toEqual({
      ...worker,
      presentation: layoutOf(lineageOf(bytes)),
    });
    expect(read()).toMatchObject({ ...FENCE, lineage: lineageOf(bytes) });
    expect(fs.existsSync(layoutFile())).toBe(false);
    expect(await reopened()).toEqual(migrated());
    up = false;
    expect(await load(newStore())).toMatchObject({
      terminals: [],
      history: { status: 'unavailable', reason: 'background_service' },
    });
  });

  it('keep what changes while they move', async () => {
    const old = fixture();
    old.groups.push(group(['a'], [1], 'h'));
    seed(old);
    mockBlocked = [oldFile()];
    const store = newStore();
    store.registerLiveSession(session('new'));
    print(store, 'new', 'before it was read');
    const { groups } = await load(store);
    expect(groups).toEqual(expect.arrayContaining(old.groups));
    const changes = {
      drawerCollapsed: true,
      groups: [
        group(['a'], [1], 'h'),
        group(['b', 'a'], [0.6, 0.4]),
        ...groups.filter(({ terminalIds }) => terminalIds.includes('new')),
      ],
      terminalCustomNames: { a: 'Renamed terminal' },
      groupCustomNames: { g: 'Renamed group' },
    };
    await save(store, changes);
    print(store, 'new', ' and after');
    mockBlocked = [];
    await settle(store);
    await load(store);
    expect(read()).toMatchObject(FENCE);
    const state = await reopened();
    expect(state).toMatchObject(changes);
    expect(printed(state)).toEqual([
      'A0',
      'B0',
      'before it was read and after',
    ]);
  });

  it.each(['being split', 'already split'])(
    'keep the layout that was saved apart when their file was %s',
    async (stage) => {
      const bytes = JSON.stringify(fixture());
      const lineage = lineageOf(bytes);
      const { terminals, terminalCustomNames } = fixture();
      seed(
        stage === 'being split'
          ? bytes
          : {
              version: 2,
              lineage,
              bindings: [
                {
                  key: 'legacy-group/0',
                  groupId: 'g',
                  members: [
                    { key: 'legacy-pane/0', terminalId: 'a' },
                    { key: 'legacy-pane/1', terminalId: 'b' },
                  ],
                },
              ],
              terminals,
              terminalCustomNames,
            },
      );
      const layout = layoutOf(lineage);
      layout.drawerCollapsed = true;
      layout.groups[0].paneOrder.reverse();
      layout.groupCustomNames.g = 'Saved apart';
      const saved = seed(layout, layoutFile());
      mockBlocked = [oldFile()];
      const store = await open();
      await settle(store);
      expect(text(layoutFile())).toBe(saved);
      expect(readRecord().record.presentation).toEqual(layout);
      mockBlocked = [];
      await load(store);
      expect(read()).toMatchObject(FENCE);
      expect(await reopened()).toMatchObject({
        drawerCollapsed: true,
        groups: [{ terminalIds: ['b', 'a'], splitSizes: [0.25, 0.75] }],
        groupCustomNames: { g: 'Saved apart' },
        terminals,
        terminalCustomNames,
      });
    },
  );

  it('are not replaced when an older version writes its file again', async () => {
    seed();
    await load(newStore());
    const { lineage } = readRecord();
    const changed = fixture();
    changed.drawerCollapsed = true;
    changed.groups[0].terminalIds.reverse();
    seed(changed);
    const store = await open();
    await settle(store);
    await load(store);
    expect(await reopened()).toMatchObject({
      groups: [{ terminalIds: ['a', 'b'] }],
      terminals: fixture().terminals,
    });
    expect(read()).toMatchObject({ ...FENCE, lineage });
  });

  it('with the same id keep their own history, also without a group, until they are forgotten', async () => {
    const old = fixture(true);
    old.terminals[0].signal = 'app-quit';
    old.terminals[1].signal = 'SIGTERM';
    old.terminals[1].session.cwd = '/another-terminal';
    seed(old);
    const store = await open();
    const release = await store.prefetchPersistedEntry('a');
    expect(store.getPersistedTerminalEntry('a')).toMatchObject({
      scrollbackLines: ['first-a'],
      signal: 'app-quit',
      session: { cwd: '/workspace' },
    });
    release();
    await settle(store);
    const next = await open();
    const { groups, terminals } = old;
    expect(await load(next)).toMatchObject({ groups, terminals });
    print(next, 'a', '!');
    await settle(next);
    expect(printed(await reopened())).toEqual([
      'first-a!',
      'second-a',
      'B0',
      'ungrouped',
    ]);
    next.forget('a');
    await settle(next);
    const left = await reopened();
    expect(ids(left)).toEqual(['b', 'u']);
    expect(left.groups).toEqual([group(['b'])]);
  });

  it('keeps the surviving binding when two groups have the same id', async () => {
    seed({
      ...fixture(),
      groups: [group(['a']), group(['b'])],
      groupOrdinals: {},
      groupCustomNames: {},
    });
    const store = await open();
    await settle(store);
    mockInstalls.length = 0;
    store.forget('a');
    await settle(store);
    expect(mockInstalls).toEqual([recordPath(), recordPath()]);
    const { bindings, presentation } = readRecord().record;
    expect(bindings).toEqual([
      {
        key: 'legacy-group/1',
        groupId: 'g',
        members: [{ key: 'legacy-pane/0', terminalId: 'b' }],
      },
    ]);
    expect(presentation?.groups).toEqual([
      {
        bindingKey: 'legacy-group/1',
        paneOrder: ['legacy-pane/0'],
        focusedTerminalId: 'b',
        splitSizes: [1],
      },
    ]);
  });

  it('keep unusual sizes and titles, but nothing of another project', async () => {
    const old = fixture();
    old.groups[0].splitSizes = [-1, 2];
    old.terminals[0].session.title = 'title';
    old.terminals.push({
      ...old.terminals[1],
      session: session('foreign', 'another-worktree'),
    });
    seed(old);
    await settle(await open());
    const state = await reopened();
    expect(ids(state)).toEqual(['a', 'b']);
    expect(state.terminals[0].session.title).toBe('title');
    expect(state.groups[0].splitSizes).toEqual([-1, 2]);
  });

  it.each(['{', JSON.stringify({ version: 1, terminals: [{}] })])(
    'are set aside, not lost, when their file is damaged: %s',
    async (bytes) => {
      seed(bytes);
      const store = await open();
      store.registerLiveSession(session('c'));
      await settle(store);
      const [aside = '{}'] = besideRecord(
        'legacy-terminal-state.json.damaged-',
      );
      const kept: unknown = JSON.parse(aside);
      expect(kept).toMatchObject({
        bytes: Buffer.from(bytes).toString('base64'),
      });
      expect(ids(await reopened())).toEqual(['c']);
    },
  );

  it('leave a damaged or unreadable layout file as it is', async () => {
    const bytes = seed();
    const layout = seed(layoutOf(lineageOf(bytes)), layoutFile());
    mockUnreadable = layoutFile();
    const store = await open();
    expect(ids(await load(store))).toEqual(['a', 'b']);
    await settle(store);
    mockUnreadable = undefined;
    expect(text(layoutFile())).toBe(layout);
    fs.rmSync(dirname(recordPath()), { recursive: true });
    authority = newAuthority();
    seed();
    seed('{', layoutFile());
    const next = await open();
    await save(next, { drawerCollapsed: true });
    await settle(next);
    expect(text(layoutFile())).toBe('{');
    expect(await reopened()).toMatchObject({ drawerCollapsed: true });
    expect(fs.readdirSync(dirname(layoutFile())).sort()).toEqual([
      'terminal-presentation.json',
      'terminal-state.json',
    ]);
  });

  it.each<[string, unknown, unknown]>([
    ['terminals', { version: 3 }, undefined],
    ['layout', undefined, { version: 2 }],
    ['layout, beside damaged terminals,', '{', { version: 2 }],
  ])(
    'are not touched when the %s came from a newer version',
    async (_case, terminals, layout) => {
      const bytes = JSON.stringify(fixture());
      const files = [
        seed(terminals ?? bytes),
        seed(layout ?? layoutOf(lineageOf(bytes)), layoutFile()),
      ];
      const store = await open();
      store.registerLiveSession(session('c'));
      await save(store, { drawerCollapsed: true });
      store.forget('c');
      print(store, 'c', 'x');
      await settle(store);
      store.markAllLiveTerminalsExited('app-quit');
      expect([text(oldFile()), text(layoutFile())]).toEqual(files);
    },
  );

  it('create nothing when there were none', async () => {
    await settle(await open());
    expect(fs.existsSync(oldFile())).toBe(false);
    seed({ version: 1 });
    const store = await open();
    await settle(store);
    expect(read()).toMatchObject(FENCE);
    await save(store, fixture());
    await settle(store);
    expect(await reopened()).toMatchObject({
      groups: [],
      terminals: [],
      terminalCustomNames: {},
    });
  });

  describe('when the app stops while they move', () => {
    let tools: string;
    beforeAll(async () => {
      tools = fs.mkdtempSync(join(tmpdir(), 'terminal-crash-'));
      const common = {
        bundle: true,
        platform: 'node',
        target: 'node24',
        logLevel: 'silent',
      } as const;
      await build({
        ...common,
        entryPoints: [
          resolve(__dirname, 'fixtures/terminal-persistence-crash.ts'),
        ],
        outfile: join(tools, 'preload.mjs'),
        format: 'esm',
      });
      await build({
        ...common,
        entryPoints: [
          resolve(__dirname, 'fixtures/terminal-persistence-child.ts'),
        ],
        outfile: join(tools, 'runner.cjs'),
        format: 'cjs',
        plugins: [
          {
            name: 'desktop-host-leaves',
            setup(builder): void {
              builder.onResolve(
                {
                  filter:
                    /^(\.\.\/lib\/(paths|main-process-logging|workspace-persistence|cowork-work-entries-file)|\.\/(record-client|main-process-logging))$/,
                },
                () => ({
                  path: resolve(
                    __dirname,
                    'fixtures/terminal-persistence-host.ts',
                  ),
                }),
              );
            },
          },
        ],
      });
    }, 30_000);
    afterAll(() => fs.rmSync(tools, { recursive: true, force: true }));
    function run(env: Record<string, string>, exit: number): void {
      const { status, error, stderr } = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(join(tools, 'preload.mjs')).href,
          join(tools, 'runner.cjs'),
        ],
        {
          env: { ...process.env, TERMINAL_TEST_ROOT: mockRoot, ...env },
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      expect({ status, error, stderr }).toEqual({
        status: exit,
        error: undefined,
        stderr: '',
      });
      authority = newAuthority();
    }

    it.each([
      'temp-write',
      'before-record',
      'after-record',
      'before-worker',
      'after-worker',
    ])('are all there after a crash at %s', async (point) => {
      const bytes = seed();
      run({ TERMINAL_CRASH_POINT: point }, 73);
      if (point === 'after-worker') expect(read()).toMatchObject(FENCE);
      else expect(text(oldFile())).toBe(bytes);
      await settle(await open());
      expect(read()).toMatchObject({ ...FENCE, lineage: lineageOf(bytes) });
      expect(await reopened()).toEqual(migrated());
    });

    it.each([
      ['before-record', '1', ['a', 'b']],
      ['after-record', '1', ['b']],
      ['before-record', '0', ['a', 'b']],
      ['after-record', '0', ['b']],
    ])(
      'are forgotten once that was saved: a crash at %s, still moving: %s',
      async (point, moving, left) => {
        seed();
        if (moving === '0') await settle(await open());
        run(
          {
            TERMINAL_CRASH_POINT: point,
            TERMINAL_FORGET: '1',
            TERMINAL_PENDING_IMPORT: moving,
          },
          73,
        );
        expect(text(join(mockRoot, 'forget-reached'))).toBe(
          moving === '1' ? 'pending-unfenced-v1' : '',
        );
        expect(ids(await reopened())).toEqual(left);
      },
      20_000,
    );

    it('keep their last output exactly once after quitting', async () => {
      const bytes = seed();
      run({ TERMINAL_PENDING_IMPORT: '1', TERMINAL_QUIT_PENDING: '1' }, 0);
      expect(text(join(mockRoot, 'quit-reached'))).toBe('pending-unfenced-v1');
      expect(text(oldFile())).toBe(bytes);
      const { outbox } = await new TerminalRecordOutbox(() => mockRoot).read();
      const sealed = outbox.scopes
        .flatMap((scope) => scope.entries)
        .filter((entry) => entry.sealed?.reason === 'app-quit');
      expect(sealed.flatMap((entry) => entry.ops)).toContainEqual(
        expect.objectContaining({
          op: 'exit',
          terminalId: 'a',
          signal: 'app-quit',
        }),
      );
      const next = await open();
      await settle(next);
      const { groups, groupCustomNames, drawerCollapsed } = fixture();
      for (const store of [next, await open()]) {
        const state = await load(store);
        expect(state).toMatchObject({
          groups,
          groupCustomNames,
          drawerCollapsed,
          liveTerminalIds: [],
        });
        expect(printed(state)).toEqual(['A0-quit-once', 'B0']);
        expect(state.terminals[0]).toMatchObject({
          signal: 'app-quit',
          exitCode: null,
        });
      }
    });
  });
});

describe('saved terminals', () => {
  async function pair(): Promise<TerminalPersistenceStore> {
    seed();
    const store = await open();
    await settle(store);
    applies = 0;
    return store;
  }
  async function onFakeClock(run: () => Promise<void>): Promise<void> {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    try {
      await run();
    } finally {
      jest.useRealTimers();
    }
  }
  async function pairOfWorktrees(): Promise<TerminalPersistenceStore> {
    const state = fixture();
    for (const entry of state.terminals) entry.session.worktreeId = 'other';
    seed(state, oldFile('other'));
    const store = await pair();
    await load(store, 'other');
    return store;
  }

  it('keep a layout change made offline or just before quitting', async () => {
    const store = await pair();
    const { bindings } = readRecord().record;
    await onFakeClock(async () => {
      await save(store, { drawerCollapsed: true });
      print(store, 'a', '!');
      store.markAllLiveTerminalsExited('app-quit');
      await jest.advanceTimersByTimeAsync(150);
    });
    expect(applies).toBe(0);
    expect(readRecord().record.presentation?.drawerCollapsed).toBe(false);
    const next = await open();
    const state = await load(next);
    expect(state).toMatchObject({ drawerCollapsed: true });
    expect(printed(state)).toEqual(['A0!', 'B0']);
    await settle(next);

    up = false;
    const offline = newStore();
    const partial = await load(offline);
    expect(partial).toMatchObject({
      drawerCollapsed: true,
      history: { status: 'unavailable' },
    });
    for (const drawerCollapsed of [false, true, false])
      offline.saveWorktreeState({
        ...partial,
        projectId: 'p',
        worktreeId: 'w',
        drawerCollapsed,
      });
    await offline.drainAll();
    offline.markAllLiveTerminalsExited('app-quit');
    up = true;
    await settle(await open());
    const { groups, drawerCollapsed } = fixture();
    expect(await reopened()).toMatchObject({ groups, drawerCollapsed });
    expect(readRecord().record.bindings).toEqual(bindings);
  });

  it('send their output together, a tenth of a second after the first of it', async () => {
    const store = await pair();
    const sent = Promise.withResolvers<void>();
    const apply = authority.apply.bind(authority);
    jest.spyOn(authority, 'apply').mockImplementation((params) => {
      sent.resolve();
      return apply(params);
    });
    await onFakeClock(async () => {
      print(store, 'a', '1');
      await jest.advanceTimersByTimeAsync(50);
      print(store, 'a', '2');
      await jest.advanceTimersByTimeAsync(49);
      expect([applies, jest.getTimerCount()]).toEqual([0, 1]);
      jest.advanceTimersByTime(1);
      expect(jest.getTimerCount()).toBe(0);
      await sent.promise;
      await settle(store);
      expect(applies).toBe(1);
      print(store, 'a', '3');
      expect(jest.getTimerCount()).toBe(1);
      store.markAllLiveTerminalsExited('app-quit');
      expect(jest.getTimerCount()).toBe(0);
    });
    expect(applies).toBe(1);
    expect(printed(await reopened())).toEqual(['A0123', 'B0']);
  });

  it('keep changes that could not be written until they can be', async () => {
    const store = await pair();
    const before = readRecord().record.presentation;
    await save(store, {
      drawerCollapsed: true,
      terminalCustomNames: { a: 'New' },
    });
    for (const blocked of [[recordPath(), outboxPath()], [recordPath()]]) {
      mockBlocked = blocked;
      await expect(settle(store)).rejects.toThrow(FLUSH_FAILED);
      expect(fs.existsSync(outboxPath())).toBe(blocked.length === 1);
      expect(readRecord().record.presentation).toEqual(before);
    }
    mockBlocked = [];
    await settle(store);
    expect(fs.existsSync(outboxPath())).toBe(false);
    expect(await reopened()).toMatchObject({
      drawerCollapsed: true,
      terminalCustomNames: { a: 'New' },
    });
  });

  it('keep the last 5000 lines and how they ended', async () => {
    const store = await pair();
    store.registerLiveSession(session('a'));
    print(store, 'a', '\n'.repeat(5001) + 'last');
    print(store, 'a', Buffer.from([0xe2]));
    store.markAllLiveTerminalsExited('app-quit');
    store.markTerminalExited('p', 'w', 'a', 9, 'SIGKILL');
    const [entry] = (await reopened()).terminals;
    expect(entry.scrollbackLines).toHaveLength(5000);
    expect(entry.scrollbackLines.at(-1)).toBe('last�');
    expect(entry).toMatchObject({ signal: 'app-quit', exitCode: null });
  });

  it.each<
    [string, (store: TerminalPersistenceStore) => unknown, string | undefined]
  >([
    [
      'its history is cleared',
      (store): Promise<void> =>
        save(store, { groups: [], forgetTerminalIds: ['a'] }),
      undefined,
    ],
    [
      'its worktree is deleted',
      (store): void => store.forgetWorktree('p', 'w'),
      undefined,
    ],
    [
      'it exits',
      (store): void => store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM'),
      'A0�',
    ],
  ])(
    'do not mix up characters of two terminals with one id when %s',
    async (_case, end, left) => {
      const store = await pairOfWorktrees();
      store.registerLiveSession(session('a'));
      store.registerLiveSession(session('a', 'other'));
      const euro = Buffer.from('€');
      const smile = Buffer.from('😀');
      print(store, 'a', euro.subarray(0, 1));
      print(store, 'a', smile.subarray(0, 2), 'other');
      await end(store);
      print(store, 'a', smile.subarray(2), 'other');
      await settle(store);
      expect(printed(await reopened('other'))).toEqual(['A0😀', 'B0']);
      const state = await reopened();
      expect(printed(state)[ids(state).indexOf('a')]).toBe(left);
    },
  );

  it('records an exit without ending the same terminal id in another project', async () => {
    seed();
    const other = fixture();
    for (const entry of other.terminals)
      entry.session.projectId = 'other-project';
    seed(other, mockLegacy('other-project', 'w', 'terminal-state.json'));
    const store = await open();
    await store.loadWorktreeState('other-project', 'w');
    const bytes = Buffer.from('😀');
    print(store, 'a', bytes.subarray(0, -1));
    store.appendTerminalOutput('other-project', 'w', 'a', bytes.subarray(0, 1));
    store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM');
    store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM');
    store.appendTerminalOutput('other-project', 'w', 'a', bytes.subarray(1));
    await settle(store);
    expect((await reopened()).terminals[0]).toMatchObject({
      scrollbackLines: ['A0�'],
      exitCode: 7,
      signal: 'SIGTERM',
    });
    const state = await newStore().loadWorktreeState('other-project', 'w');
    expect(state.terminals[0].scrollbackLines).toEqual(['A0😀']);
    store.registerLiveSession(session('a'));
    print(store, 'a', 'new');
    await settle(store);
    expect((await reopened()).terminals[0]).toMatchObject({
      scrollbackLines: ['A0�new'],
      exitCode: null,
      signal: null,
    });
  });

  it('start afresh after they exited, were forgotten or their worktree was deleted', async () => {
    const store = await pair();
    store.registerLiveSession(session('a'));
    const again = async (output: string): Promise<unknown> => {
      store.registerLiveSession(session('a'));
      print(store, 'a', output);
      await settle(store);
      return (await reopened()).terminals.find(
        (entry) => entry.session.id === 'a',
      );
    };
    print(store, 'a', Buffer.from([0xe2]));
    store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM');
    expect(await again('new')).toMatchObject({
      scrollbackLines: ['A0�new'],
      exitCode: null,
      signal: null,
    });

    print(store, 'a', Buffer.from([0xe2]));
    store.forget('a');
    store.forget('a');
    store.registerLiveSession(session('a'));
    print(store, 'a', 'lost');
    expect(await load(store)).toMatchObject({
      terminals: [{ session: { id: 'b' } }],
      liveTerminalIds: [],
    });
    store.markTerminalExited('p', 'w', 'a', 0, null);
    expect(ids(await load(store))).toEqual(['b']);
    expect(await again('X')).toMatchObject({ scrollbackLines: ['X'] });

    print(store, 'a', Buffer.from([0xe2]));
    store.forgetWorktree('p', 'w');
    const worktree = dirname(oldFile());
    fs.rmSync(worktree, { recursive: true });
    print(store, 'a', 'late');
    store.markTerminalExited('p', 'w', 'a', 0, null);
    await settle(store);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(ids(await reopened())).toEqual([]);
    expect(await again('Y')).toMatchObject({ scrollbackLines: ['Y'] });
  });

  it('are forgotten only when asked, and only in that worktree', async () => {
    const store = await pairOfWorktrees();
    store.registerLiveSession(session('a'));
    await save(store, { forgetTerminalIds: ['a'] });
    await save(store, {
      groups: [group(['b'])],
      terminalCustomNames: {},
    });
    expect(await load(store)).toMatchObject({ liveTerminalIds: ['a'] });
    await settle(store);
    const kept = await reopened();
    expect(printed(kept)).toEqual(['A0', 'B0']);
    expect(kept.terminalCustomNames).toEqual({ a: 'API' });

    await save(store, { groups: [], forgetTerminalIds: ['a'] });
    expect(await load(store)).toMatchObject({
      terminals: [{ session: { id: 'b' } }],
      liveTerminalIds: [],
    });
    await save(store, { groups: fixture().groups });
    const rebound = await load(store);
    expect(rebound).toMatchObject({ liveTerminalIds: ['a'] });
    expect(ids(rebound)).toEqual(['b', 'a']);
    await settle(store);
    expect(printed(await reopened('other'))).toEqual(['A0', 'B0']);
    store.forget('b');
    await settle(store);
    expect(ids(await reopened('other'))).toEqual(['a']);
  });

  it.each<[string, (layout: TerminalRecords['presentation']) => unknown]>([
    ['missing', (): undefined => undefined],
    ['damaged', (): string => '{'],
    [
      'of other terminals',
      (layout): object => ({ ...layout, lineage: 'other' }),
    ],
    [
      'partly gone',
      (layout): object => ({ ...layout, groups: layout.groups.slice(1) }),
    ],
    [
      'repetitive',
      (layout): object => {
        layout.groups[0].paneOrder = ['legacy-pane/1', 'legacy-pane/1', 'gone'];
        return { ...layout, groups: [...layout.groups, layout.groups[0]] };
      },
    ],
  ])('outlive a layout that is %s', async (layout, change) => {
    seed(fixture(true));
    const store = await open();
    await save(store, { drawerCollapsed: true });
    await settle(store);
    const bytes = rewriteRecord(({ presentation, ...record }) => ({
      ...record,
      presentation: change(presentation ?? layoutOf('none')),
    }));
    const next = await open();
    const state = await load(next);
    next.flushAllSync();
    if (layout === 'partly gone') expect(text(recordPath())).toBe(bytes);
    expect(printed(state)).toEqual(['first-a', 'second-a', 'B0', 'ungrouped']);
    const groups = [['a', 'a', 'b'], ['a']];
    expect(state.groups.map(({ terminalIds }) => terminalIds)).toEqual(
      layout === 'partly gone' ? groups.reverse() : groups,
    );
    expect(ids(state)).toEqual(['a', 'a', 'b', 'u']);
    expect(state.terminalCustomNames).toEqual({ a: 'API', b: 'Build' });
  });

  it('reconciles repeated and stale keys without losing distinct panes', async () => {
    await pair();
    const presentation = readRecord().record.presentation;
    if (!presentation) throw new Error('Missing layout.');
    presentation.groups[0].paneOrder = [
      'legacy-pane/1',
      'legacy-pane/1',
      'gone',
    ];
    presentation.groups.push(presentation.groups[0]);
    rewriteRecord((record) => ({ ...record, presentation }));
    expect((await reopened()).groups[0]).toMatchObject({
      terminalIds: ['b', 'a'],
      splitSizes: [0.5, 0.5],
    });
  });

  it('are set aside when their record is damaged, beside earlier damaged ones', async () => {
    await pair();
    const damaged = [
      seed('earlier', `${recordPath()}.damaged-${Date.now()}`),
      rewriteRecord((record) => ({
        ...record,
        bindings: [...record.bindings, record.bindings[0]],
      })),
    ];
    const store = await open();
    expect(ids(await load(store))).toEqual([]);
    await save(store, { drawerCollapsed: true });
    await settle(store);
    expect(besideRecord('record.json.damaged-').sort()).toEqual(damaged.sort());
    expect(readRecord().record.terminals).toEqual([]);
  });

  it('follow a live terminal that moved to another worktree', async () => {
    const live = session('moved');
    const store = await open();
    store.registerLiveSession(live);
    await settle(store);
    live.worktreeId = 'new';
    const { groups, liveTerminalIds } = await load(store, 'new');
    expect(liveTerminalIds).toEqual(['moved']);
    expect(fs.existsSync(oldFile('new'))).toBe(false);
    print(store, 'moved', 'output', 'new');
    await settle(store);
    const state = await reopened('new');
    expect(state.groups).toEqual([groups[0]]);
    expect(printed(state)).toEqual(['output']);
  });

  it('take focus only as a shell or when the script asked for it', async () => {
    const store = await open();
    store.registerLiveSession({ ...session('ignored'), kind: 'claude-code' });
    expect(ids(await load(store))).toEqual([]);
    const focused = async (
      id: string,
      fields: Partial<ReturnType<typeof session>>,
    ): Promise<string[] | undefined> => {
      store.registerLiveSession({ ...session(id), ...fields });
      const { groups, activeGroupId } = await load(store);
      return groups.find((group) => group.id === activeGroupId)?.terminalIds;
    };
    expect(await focused('script', { kind: 'script' })).toBeUndefined();
    expect(await focused('shell', { kind: 'shell' })).toEqual(['shell']);
    expect(await focused('background', { kind: 'script' })).toEqual(['shell']);
    expect(
      await focused('asked', { kind: 'script', focusOnSpawn: true }),
    ).toEqual(['asked']);
  });

  it('coalesces queued layouts without dropping the binding operation', () => {
    const layout = (drawerCollapsed: boolean): WorkerTerminalRecordOp => ({
      op: 'presentation.replace',
      presentation: {
        ...layoutOf('lineage'),
        drawerCollapsed,
      },
    });
    const collapse = (drawerCollapsed: boolean): WorkerTerminalRecordOp => ({
      op: 'presentation.collapse',
      drawerCollapsed,
    });
    const ops: WorkerTerminalRecordOp[] = [];
    for (const op of [layout(false), collapse(true), layout(true)])
      enqueueTerminalRecordOp(ops, op);
    expect(ops).toEqual([layout(true)]);
    for (const op of [collapse(false), collapse(true)])
      enqueueTerminalRecordOp(ops, op);
    expect(ops).toEqual([layout(true), collapse(true)]);
    const bind = (terminalId: string): WorkerTerminalRecordOp => ({
      op: 'layout.save',
      servedIds: [],
      referencedIds: [terminalId],
      bindings: [
        {
          key: `k-${terminalId}`,
          groupId: `g-${terminalId}`,
          members: [{ key: `m-${terminalId}`, terminalId }],
        },
      ],
      terminalCustomNames: {},
    });
    const composed: WorkerTerminalRecordOp[] = [];
    for (const op of [bind('a'), layout(false), bind('b')])
      enqueueTerminalRecordOp(composed, op);
    expect(composed.map((op) => op.op)).toEqual([
      'layout.save',
      'presentation.replace',
    ]);
  });

  it('keep names and output with a background service too old to keep the layout', async () => {
    applyRevision = 2;
    const store = await pair();
    await save(store, {
      drawerCollapsed: true,
      terminalCustomNames: { a: 'Renamed' },
    });
    await settle(store);
    expect(readRecord().record).toMatchObject({
      terminalCustomNames: { a: 'Renamed' },
    });
    expect(readRecord().record.presentation).toBeUndefined();
    applyRevision = 3;
    await save(store, { drawerCollapsed: true });
    await settle(store);
    expect(await reopened()).toMatchObject({ drawerCollapsed: true });
  });

  it('are not written by a version that no longer owns them, and are kept for the one that does', async () => {
    mockRefused = ['terminal_record', 'terminal_replay_witness'];
    const store = await open();
    store.registerLiveSession(session('a'));
    await expect(settle(store)).rejects.toThrow(FLUSH_FAILED);
    expect(fs.readdirSync(mockRoot)).not.toContain('workspaces');
    expect(fs.readdirSync(mockRoot)).not.toContain('terminal-records');
    mockRefused = [];
    await settle(store);
    expect(ids(await reopened())).toEqual(['a']);
    expect(read()).toMatchObject(FENCE);
  });

  it.each([
    ['the terminals', 'terminal_record', true, ['held']],
    ['the note that proves they are new', 'terminal_replay_witness', false, []],
  ])(
    'are queued for the next start while %s cannot be written',
    async (_case, refused, reachable, shown) => {
      mockRefused = [refused];
      up = reachable;
      const store = newStore();
      await store.recordClientFor('p', 'w');
      store.registerLiveSession(session('held'));
      print(store, 'held', 'output');
      await store.drainAll();
      store.markAllLiveTerminalsExited('app-quit');
      expect(fs.existsSync(recordPath())).toBe(false);
      const folder = dirname(oldFile());
      expect(fs.existsSync(join(mockRoot, 'workspaces'))).toBe(reachable);
      expect(
        reachable &&
          fs
            .readdirSync(folder)
            .map((name) => [
              name.replace(/[a-f0-9]{64}/, 'id'),
              read(join(folder, name)),
            ]),
      ).toEqual(
        reachable && [
          ['terminal-replay-witness.id.json', { lifetimeId: anyString }],
        ],
      );
      expect(text(outboxPath())).toContain('"output"');
      mockRefused = [];
      up = true;
      const state = await load(newStore());
      expect(ids(state)).toEqual(shown);
      expect(printed(state)).toEqual(shown.map(() => 'output'));
      if (shown.length === 0) expect(text(outboxPath())).toContain('"output"');
    },
  );
});

describe('output of a viewer that no longer keeps any', () => {
  const queued = (
    projectId: string,
    output: string,
  ): TerminalRecordScopeOutbox => ({
    client: {
      projectId,
      worktreeId: 'w',
      legacyLayout: 'app-workspaces',
      incarnation: null,
    },
    entries: [
      {
        seq: 1,
        runId: 'previous',
        ops: [{ op: 'output.append', terminalId: 'term', text: output }],
      },
    ],
  });
  const keep = queued('app-advisor', 'kept');
  const previous = {
    ...emptyTerminalRecordOutbox(),
    scopes: [keep, queued(SHARED_CONTAINER_VIEWER_PROJECT_ID, 'retired')],
    retirements: [{ projectId: 'other', requestedAt: 123 }],
  };

  it.each([
    'terminal-record-outbox.json',
    'terminal-record-outbox.run-previous.json',
    'terminal-record-outbox.run-previous.json.damaged-123',
    '..terminal-record-outbox.json.a.tmp.b.tmp',
  ])('is removed from %s at startup, and nothing else is', async (name) => {
    const path = join(mockRoot, name);
    seed(previous, path);
    const scopes = name.endsWith('.json') ? [keep] : [];
    const start = (): Promise<unknown> =>
      new TerminalRecordOutbox(() => mockRoot).read();
    if (name === 'terminal-record-outbox.json') {
      mockBlocked = [path];
      expect(await start()).toMatchObject({ outbox: { scopes } });
      expect(read(path)).toEqual(previous);
      mockBlocked = [];
    }
    const recovered = await start();
    expect(JSON.stringify(recovered)).not.toContain('retired"');
    expect(recovered).toMatchObject({ outbox: { scopes } });
    expect(read(path)).toEqual({ ...previous, scopes: [keep] });
  });

  it('is never written again', async () => {
    const outbox = new TerminalRecordOutbox(() => mockRoot);
    await outbox.write(previous);
    expect(read(outboxPath()).scopes).toEqual([keep]);
    outbox.seal(previous, null);
    expect(read(outboxPath()).scopes).toEqual([keep]);
  });
});

it('terminals are saved in the folder of their project, or of the app for its own chats', () => {
  const paths = jest.requireActual<typeof Paths>('../../lib/paths');
  for (const [project, folder] of [
    ['project', 'workspaces'],
    ['app-advisor', 'app-workspaces'],
  ]) {
    const data = join(
      paths.getDataDir(),
      folder,
      project,
      'worktree-data',
      'w',
    );
    expect([
      paths.getWorktreeTerminalStateFilePath(project, 'w'),
      paths.getWorktreeTerminalPresentationFilePath(project, 'w'),
      paths.getWorktreeTerminalLegacyLayout(project),
    ]).toEqual([
      join(data, 'terminal-state.json'),
      join(data, 'terminal-presentation.json'),
      folder,
    ]);
  }
});
