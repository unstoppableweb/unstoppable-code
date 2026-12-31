import * as fs from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type * as Storage from '@canopy/core-runtime/storage';
import {
  isTerminalRecordEnvelope,
  TerminalRecordAuthority,
  TerminalRecordRepository,
  type TerminalRecordEnvelope,
} from '@canopy/core-runtime/node/terminal/record';
import type {
  LoadWorktreeTerminalStateResponse,
  SaveWorktreeTerminalStateRequest,
} from '@canopy/desktop-shared/types';
import type { WorkerTerminalRecordOp } from '@canopy/protocol/canopy-core';
import type * as Paths from '../../lib/paths';
import { isRecord } from '../../lib/type-guards';
import {
  isPresentationFile,
  type TerminalRecords,
} from '@canopy/core-runtime/node/terminal/record/codec';
import {
  enqueueTerminalRecordOp,
  TerminalPersistenceStore,
} from '../persistence';
import {
  recordApplyParamsFor,
  type TerminalRecordClientPort,
} from '../record-client';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  emptyTerminalRecordOutbox,
  TerminalRecordOutbox,
  type TerminalRecordScopeOutbox,
} from '../record-outbox';
import { fixture, session } from './fixtures/terminal-persistence';

let mockRoot: string;
let mockFailure: string | undefined;
let mockFailures: string[] = [];
let mockReadFailure: string | undefined;
let mockRefuse: string | undefined;
let mockRefuseWitness = true;
let mockEvents: string[] = [];
const mockLegacy = (root: string, p: string, w: string, file: string): string =>
  join(root, 'workspaces', p, 'worktree-data', w, file);
jest.mock('../../lib/paths', () => ({
  getWorktreeTerminalStateFilePath: (p: string, w: string): string =>
    mockLegacy(mockRoot, p, w, 'terminal-state.json'),
  getWorktreeTerminalPresentationFilePath: (p: string, w: string): string =>
    mockLegacy(mockRoot, p, w, 'terminal-presentation.json'),
  getWorktreeTerminalReplayWitnessFilePath: (
    p: string,
    w: string,
    id: string,
  ): string =>
    mockLegacy(
      mockRoot,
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
      return mockRefuse
        ? actual.STORAGE_OWNERSHIP.map((row) =>
            row.id === mockRefuse ||
            (mockRefuseWitness &&
              mockRefuse === 'terminal_record' &&
              row.id === 'terminal_replay_witness')
              ? { ...row, transitionOwner: 'offline' }
              : row,
          )
        : actual.STORAGE_OWNERSHIP;
    },
  };
});
const mockInstall = (from: string, to: string): void => {
  if (!to.includes('.damaged-') && from.endsWith('.tmp')) {
    if (to === mockFailure || mockFailures.includes(to))
      throw Object.assign(new Error('install blocked'), { code: 'EIO' });
  }
};
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof fs>('node:fs');
  return {
    ...actual,
    readFileSync: (
      ...args: Parameters<typeof fs.readFileSync>
    ): string | Buffer => {
      if (String(args[0]) === mockReadFailure)
        throw Object.assign(new Error('injected read'), { code: 'EACCES' });
      return Reflect.apply(actual.readFileSync, actual, args);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike): void => {
      mockInstall(String(from), String(to));
      actual.renameSync(from, to);
      if (String(from).endsWith('.tmp')) mockEvents.push(basename(String(to)));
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
      if (typeof args[0] === 'string' && args[0] === mockReadFailure)
        throw Object.assign(new Error('injected read'), { code: 'EACCES' });
      return Reflect.apply(actual.readFile, actual, args);
    },
    rename: async (from: fs.PathLike, to: fs.PathLike): Promise<void> => {
      mockInstall(String(from), String(to));
      await actual.rename(from, to);
      if (String(from).endsWith('.tmp')) mockEvents.push(basename(String(to)));
    },
  };
});

const ORDERED = new Set([
  'record.json',
  'terminal-presentation.json',
  'terminal-state.json',
]);

let up = true;
let authority: TerminalRecordAuthority;
let applyRevision = 3;
function newAuthority(): TerminalRecordAuthority {
  return new TerminalRecordAuthority({
    repository: new TerminalRecordRepository({
      dataRoot: mockRoot,
      flushDirectorySync: () => undefined,
    }),
    installDebounceMs: 1,
  });
}
let epoch = 0;
const stores: TerminalPersistenceStore[] = [];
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
      reach(() => authority.apply(recordApplyParamsFor(params, applyRevision))),
    retire: (params) =>
      reach(() => {
        authority.retire(params);
      }),
    shutdown: (signal) =>
      reach(() => {
        authority.shutdown(signal);
      }),
  };
}

const workerPath = (w = 'w', p = 'p'): string =>
  mockLegacy(mockRoot, p, w, 'terminal-state.json');
const presentationPath = (w = 'w', p = 'p'): string =>
  mockLegacy(mockRoot, p, w, 'terminal-presentation.json');
const recordPath = (w = 'w', p = 'p'): string =>
  join(mockRoot, 'terminal-records', p, w, 'record.json');
function seed(value: unknown = fixture(), path = workerPath()): string {
  const bytes = typeof value === 'string' ? value : JSON.stringify(value);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, bytes);
  return bytes;
}
function read(path = workerPath()): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!isRecord(value)) throw new Error(`Expected record at ${path}`);
  return value;
}
function readRecord(w = 'w', p = 'p'): TerminalRecordEnvelope {
  const value = read(recordPath(w, p));
  if (!isTerminalRecordEnvelope(value)) throw new Error('Expected a record');
  return value;
}
function readWorker(w = 'w'): TerminalRecords['worker'] {
  const { lineage, record } = readRecord(w);
  const worker = { ...record };
  delete worker.presentation;
  return { version: 2, lineage, ...worker };
}
function readPresentation(w = 'w'): TerminalRecords['presentation'] {
  const value = readRecord(w).record.presentation;
  if (!isPresentationFile(value)) throw new Error('Expected presentation v1');
  return value;
}
function seedRecordPresentation(presentation: unknown): void {
  const envelope: Record<string, unknown> = { ...readRecord() };
  const record: Record<string, unknown> = { ...readRecord().record };
  if (presentation === undefined) delete record.presentation;
  else record.presentation = presentation;
  envelope.record = record;
  seed(envelope, recordPath());
  authority.dispose();
  authority = newAuthority();
}
function newStore(): TerminalPersistenceStore {
  const root = mockRoot;
  const store = new TerminalPersistenceStore({
    records: recordsFor(epoch),
    outbox: new TerminalRecordOutbox(() => root),
  });
  stores.push(store);
  return store;
}
function load(
  store: TerminalPersistenceStore,
  w = 'w',
  p = 'p',
): Promise<LoadWorktreeTerminalStateResponse> {
  return store.loadWorktreeState(p, w);
}
function expectMigrated(
  response: LoadWorktreeTerminalStateResponse,
  duplicates = false,
): void {
  const { viewToken, ...layout } = response;
  expect(typeof viewToken).toBe('string');
  const expected: Record<string, unknown> = { ...fixture(duplicates) };
  delete expected.version;
  expect(layout).toEqual({
    ...expected,
    liveTerminalIds: [],
    history: { status: 'available' },
  });
}
async function save(
  store: TerminalPersistenceStore,
  patch: Partial<SaveWorktreeTerminalStateRequest> = {},
  w = 'w',
): Promise<void> {
  store.saveWorktreeState({
    ...(await load(store, w)),
    projectId: 'p',
    worktreeId: w,
    ...patch,
  });
}
async function settle(store: TerminalPersistenceStore): Promise<void> {
  await store.drainAll();
  store.flushAllSync();
  await store.drainAll();
  authority.flushSync();
}
async function open(w = 'w'): Promise<TerminalPersistenceStore> {
  const store = newStore();
  store.start();
  await load(store, w);
  return store;
}
const restart = async (): Promise<LoadWorktreeTerminalStateResponse> =>
  load(await open());
const bytesOf = (path = workerPath()): string => fs.readFileSync(path, 'utf8');
const ids = (state: LoadWorktreeTerminalStateResponse): string[] =>
  state.terminals.map((t) => t.session.id);
const single = (
  id: string,
): LoadWorktreeTerminalStateResponse['groups'][number] => ({
  id: 'g',
  terminalIds: [id],
  focusedTerminalId: id,
  splitSizes: [1],
});

function installs(): string[] {
  return mockEvents.filter((name) => ORDERED.has(name));
}
async function pair(): Promise<TerminalPersistenceStore> {
  seed();
  const store = await open();
  await settle(store);
  mockEvents = [];
  return store;
}
function expectedLineage(bytes: string, worktreeId = 'w'): string {
  return `legacy/${createHash('sha256')
    .update(
      JSON.stringify(['p', worktreeId, Buffer.from(bytes).toString('base64')]),
    )
    .digest('hex')}`;
}
function expectedPresentation(
  lineage: string,
): TerminalRecords['presentation'] {
  return {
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
  };
}
function expectedWorker(lineage: string): TerminalRecords['worker'] {
  return {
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
    terminals: fixture().terminals,
    terminalCustomNames: { a: 'API', b: 'Build' },
  };
}
const FENCE = { version: 3, movedTo: 'terminal-record-authority' };

beforeEach(() => {
  mockRoot = fs.mkdtempSync(join(tmpdir(), 'terminal-pair-'));
  mockFailure = undefined;
  mockFailures = [];
  mockReadFailure = undefined;
  mockRefuse = undefined;
  mockRefuseWitness = true;
  mockEvents = [];
  up = true;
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

it.each(['worker', 'layout', 'fence'])(
  'R1/R2 preserves v1 until the %s install succeeds and fences last',
  async (stage) => {
    const bytes = seed();
    const lineage = expectedLineage(bytes);
    const store = newStore();
    if (stage === 'worker') mockFailure = recordPath();
    const state = await load(store);
    expect(bytesOf()).toBe(bytes);
    expect(fs.existsSync(presentationPath())).toBe(false);
    if (stage === 'worker') {
      expect(state.terminals).toEqual(fixture().terminals);
      expect(fs.existsSync(recordPath())).toBe(false);
    } else {
      expect(readWorker()).toEqual(expectedWorker(lineage));
      expect(readRecord().record.presentation).toBeUndefined();
      if (stage === 'layout') {
        mockFailure = recordPath();
        await expect(settle(store)).rejects.toThrow();
      } else {
        mockFailure = workerPath();
        await settle(store);
        await load(store);
        expect(readPresentation()).toEqual(expectedPresentation(lineage));
      }
      expect(bytesOf()).toBe(bytes);
    }
    mockFailure = undefined;
    mockEvents = [];
    if (stage !== 'layout') await load(store);
    if (stage !== 'fence') await settle(store);
    const records = stage === 'worker' ? 2 : stage === 'layout' ? 1 : 0;
    expect(installs()).toEqual([
      ...Array.from({ length: records }, () => 'record.json'),
      'terminal-state.json',
    ]);
    expect(readWorker()).toEqual(expectedWorker(lineage));
    expect(readPresentation()).toEqual(expectedPresentation(lineage));
    expect(read()).toMatchObject({ ...FENCE, lineage });
    expect(fs.existsSync(presentationPath())).toBe(false);
    if (stage === 'fence') expectMigrated(await restart());
  },
);

it.each([false, true])(
  'R2 write-first v1 migration retains geometry before fencing (install failure: %s)',
  async (installFailure) => {
    const bytes = seed();
    const store = newStore();
    if (installFailure) mockFailure = recordPath();
    store.registerLiveSession(session('writer'));
    store.appendTerminalOutput('p', 'w', 'writer', Buffer.from('first write'));
    if (installFailure) {
      await expect(settle(store)).rejects.toThrow();
      expect(bytesOf()).toBe(bytes);
      mockFailure = undefined;
    }
    await settle(store);
    store.appendTerminalOutput('p', 'w', 'writer', Buffer.from(' again'));
    await settle(store);
    expect(readPresentation()).toEqual(
      expectedPresentation(expectedLineage(bytes)),
    );
    expect(read()).toMatchObject(FENCE);
    const loaded = await restart();
    const expected = fixture();
    expect(loaded.groups.find((group) => group.id === 'g')).toEqual(
      expected.groups[0],
    );
    expect(loaded.groupCustomNames).toEqual(expected.groupCustomNames);
    expect(loaded.activeGroupId).toBe(expected.activeGroupId);
  },
);

it('R11: quit seals a pending layout change into the outbox and cancels its debounce; the next run applies it', async () => {
  const store = await pair();
  const apply = jest.spyOn(authority, 'apply');
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  try {
    await save(store, { drawerCollapsed: true });
    store.markAllLiveTerminalsExited('app-quit');
    await jest.advanceTimersByTimeAsync(150);
    expect(apply).not.toHaveBeenCalled();
    expect(installs()).toEqual([]);
  } finally {
    jest.useRealTimers();
    apply.mockRestore();
  }
  expect(readPresentation().drawerCollapsed).toBe(false);
  const next = await open();
  expect((await load(next)).drawerCollapsed).toBe(true);
  await settle(next);
  expect(readPresentation().drawerCollapsed).toBe(true);
});

it('R9 partial collapse survives an offline restart without replacing saved geometry or authority membership', async () => {
  seed({ ...fixture(), drawerCollapsed: true });
  const original = await open();
  await settle(original);
  const presentation = readPresentation();
  const bindings = structuredClone(readRecord().record.bindings);
  const fence = bytesOf();
  up = false;
  const offline = newStore();
  const partial = await load(offline);
  expect(partial.history?.status).toBe('unavailable');
  expect(partial.drawerCollapsed).toBe(presentation.drawerCollapsed);
  offline.saveWorktreeState({
    ...partial,
    projectId: 'p',
    worktreeId: 'w',
    drawerCollapsed: !partial.drawerCollapsed,
  });
  await offline.drainAll();
  offline.markAllLiveTerminalsExited('app-quit');
  expect(readPresentation()).toEqual(presentation);
  expect(bytesOf()).toBe(fence);
  up = true;
  const next = newStore();
  next.start();
  const restarted = await load(next);
  expect(restarted.drawerCollapsed).toBe(!partial.drawerCollapsed);
  await settle(next);
  expect(readRecord().record.bindings).toEqual(bindings);
  expect(readPresentation()).toEqual({
    ...presentation,
    drawerCollapsed: !partial.drawerCollapsed,
  });
});

it('load-live merge marks both records pending without scheduling an ordinary write', async () => {
  const live = session('moved');
  const store = await open();
  store.registerLiveSession(live);
  await settle(store);
  live.worktreeId = 'new';
  const state = await load(store, 'new');
  const group = state.groups[0];
  expect(state.liveTerminalIds).toEqual(['moved']);
  expect(fs.existsSync(workerPath('new'))).toBe(false);
  store.appendTerminalOutput(
    'p',
    'new',
    'moved',
    Buffer.from('load merge output'),
  );
  await settle(store);
  const restored = await load(newStore(), 'new');
  expect(restored.groups).toEqual([group]);
  expect(restored.terminals[0].scrollbackLines).toEqual(['load merge output']);
  expect(read(workerPath('new'))).toMatchObject(FENCE);
});

it('canonical helpers keep both records together in ordinary and permanently app-managed worktree data', () => {
  const paths = jest.requireActual<typeof Paths>('../../lib/paths');
  for (const scope of ['ordinary-workspace', 'app-advisor']) {
    const expectedRoot =
      scope === 'app-advisor' ? 'app-workspaces' : 'workspaces';
    expect(paths.getWorktreeDataDir(scope, 'w')).toBe(
      join(paths.getDataDir(), expectedRoot, scope, 'worktree-data', 'w'),
    );
    expect(paths.getWorktreeTerminalStateFilePath(scope, 'w')).toBe(
      join(paths.getWorktreeDataDir(scope, 'w'), 'terminal-state.json'),
    );
    expect(paths.getWorktreeTerminalPresentationFilePath(scope, 'w')).toBe(
      join(paths.getWorktreeDataDir(scope, 'w'), 'terminal-presentation.json'),
    );
    expect(paths.getWorktreeTerminalLegacyLayout(scope)).toBe(expectedRoot);
  }
});

it('R15 keeps scoped sessions intact while changing pane order, focus, sizes and names', async () => {
  const f = fixture();
  f.groups[0].splitSizes = [-1, 2];
  f.terminals[0].session.title = 'title';
  f.terminals.push({
    ...f.terminals[1],
    session: session('foreign', 'foreign-scope'),
  });
  f.groups.push({
    id: 'h',
    terminalIds: ['a'],
    focusedTerminalId: 'a',
    splitSizes: [1],
  });
  seed(f);
  const store = await open();
  await settle(store);
  const worker = readWorker();
  const loaded = await restart();
  expect(loaded.groups[0].splitSizes).toEqual([-1, 2]);
  expect(loaded.terminals).toHaveLength(2);
  expect(loaded.terminals[0].session.title).toBe('title');
  const groups = [
    loaded.groups[1],
    {
      ...loaded.groups[0],
      terminalIds: ['b', 'a'],
      focusedTerminalId: 'a',
      splitSizes: [0.8, 0.2],
    },
  ];
  const groupCustomNames = { g: 'Layout name' };
  mockEvents = [];
  await save(store, {
    groups,
    groupCustomNames,
    terminalCustomNames: { b: 'Build', a: 'API' },
  });
  await settle(store);
  expect(installs()).toEqual(['record.json']);
  expect(readWorker()).toEqual(worker);
  expect(await restart()).toMatchObject({
    groups,
    groupCustomNames,
    terminalCustomNames: { a: 'API', b: 'Build' },
  });
});

it('R3: pending migration commits the latest names and layout before worker', async () => {
  seed();
  const store = newStore();
  mockFailure = workerPath();
  await load(store);
  const updated = {
    drawerCollapsed: true,
    groups: [
      {
        id: 'g',
        terminalIds: ['b', 'a'],
        focusedTerminalId: 'a',
        splitSizes: [0.6, 0.4],
      },
    ],
    terminalCustomNames: { a: 'Changed terminal' },
    groupCustomNames: { g: 'Changed group' },
  };
  await save(store, updated);
  mockFailure = undefined;
  mockEvents = [];
  await settle(store);
  await load(store);
  expect(installs()).toEqual([
    'record.json',
    'record.json',
    'terminal-state.json',
  ]);
  expect(await restart()).toMatchObject(updated);
});

it('R4: registration and output during pending migration survive retry', async () => {
  seed();
  const store = newStore();
  mockFailure = workerPath();
  await load(store);
  store.registerLiveSession(session('c'));
  store.appendTerminalOutput('p', 'w', 'c', Buffer.from('new output'));
  const group = (await load(store)).groups.find((g) =>
    g.terminalIds.includes('c'),
  );
  mockFailure = undefined;
  await settle(store);
  const restored = await restart();
  expect(restored.groups).toContainEqual(group);
  expect(
    restored.terminals.find((t) => t.session.id === 'c')?.scrollbackLines,
  ).toEqual(['new output']);
});

it('R5/R5b: repeated forget suppresses a live lifetime; exit clears suppression without resurrecting history', async () => {
  seed();
  const store = await open();
  store.registerLiveSession(session('a'));
  mockFailure = recordPath();
  await expect(settle(store)).rejects.toThrow(
    'Terminal record flush failed for 1 scopes.',
  );
  store.forget('a');
  store.forget('a');
  store.registerLiveSession(session('a'));
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from('lost'));
  expect(ids(await load(store))).toEqual(['b']);
  expect((await load(store)).liveTerminalIds).toEqual([]);
  mockFailure = undefined;
  await settle(store);
  expect(ids(await restart())).toEqual(['b']);
  store.markTerminalExited('p', 'w', 'a', 0, null);
  expect(ids(await load(store))).toEqual(['b']);
  store.registerLiveSession(session('a'));
  expect((await load(store)).liveTerminalIds).toEqual(['a']);
});

it('R6: matching partial presentation is adopted', async () => {
  const bytes = seed();
  const p = expectedPresentation(expectedLineage(bytes));
  p.drawerCollapsed = true;
  p.groups[0].paneOrder.reverse();
  p.groups[0].focusedTerminalId = 'a';
  p.groups[0].splitSizes = [0.6, 0.4];
  p.groupCustomNames.g = 'Existing layout';
  const pbytes = seed(p, presentationPath());
  const store = newStore();
  mockFailure = workerPath();
  await load(store);
  await settle(store);
  expect(bytesOf(presentationPath())).toBe(pbytes);
  expect(readPresentation()).toEqual(p);
  mockFailure = undefined;
  await load(store);
  expect(read()).toMatchObject(FENCE);
  expect(await restart()).toMatchObject({
    drawerCollapsed: true,
    groups: [{ terminalIds: ['b', 'a'], splitSizes: [0.6, 0.4] }],
    groupCustomNames: { g: 'Existing layout' },
  });
});

it('R7: duplicate public IDs, pane occurrences and ungrouped payloads survive; output is first-match and forget removes all matches', async () => {
  seed(fixture(true));
  const store = newStore();
  expectMigrated(await load(store), true);
  await settle(store);
  const restarted = await open();
  expectMigrated(await load(restarted), true);
  restarted.appendTerminalOutput('p', 'w', 'a', Buffer.from('!'));
  await settle(restarted);
  expect((await restart()).terminals.map((t) => t.scrollbackLines)).toEqual([
    ['first-a!'],
    ['second-a'],
    ['B0'],
    ['ungrouped'],
  ]);
  restarted.forget('a');
  await settle(restarted);
  const after = await restart();
  expect(ids(after)).toEqual(['b', 'u']);
  expect(after.groups).toEqual([single('b')]);
});

it('forget preserves a surviving equal-ID binding and publishes removal of an unnamed inactive occurrence', async () => {
  const f = fixture();
  f.groups = [single('a'), single('b')];
  f.groupOrdinals = {};
  f.groupCustomNames = {};
  seed(f);
  const store = await open();
  await settle(store);
  mockEvents = [];
  store.forget('a');
  await settle(store);
  expect(installs()).toEqual(['record.json', 'record.json']);
  expect(readWorker().bindings).toEqual([
    {
      key: 'legacy-group/1',
      groupId: 'g',
      members: [{ key: 'legacy-pane/0', terminalId: 'b' }],
    },
  ]);
  expect(readPresentation().groups).toEqual([
    {
      bindingKey: 'legacy-group/1',
      paneOrder: ['legacy-pane/0'],
      focusedTerminalId: 'b',
      splitSizes: [1],
    },
  ]);
});

it('R8: a layout queued behind names reaches the record only with them, through the outbox when the record fails', async () => {
  const store = await pair();
  const before = readPresentation();
  const outbox = join(mockRoot, 'terminal-record-outbox.json');
  await save(store, {
    drawerCollapsed: true,
    terminalCustomNames: { a: 'New' },
  });
  mockFailures = [recordPath(), outbox];
  await expect(settle(store)).rejects.toThrow(
    'Terminal record flush failed for 1 scopes.',
  );
  expect(readPresentation()).toEqual(before);
  mockFailures = [recordPath()];
  await expect(settle(store)).rejects.toThrow(
    'Terminal record flush failed for 1 scopes.',
  );
  expect(fs.existsSync(outbox)).toBe(true);
  expect(readPresentation()).toEqual(before);
  mockFailures = [];
  mockEvents = [];
  await settle(store);
  expect(new Set(installs())).toEqual(new Set(['record.json']));
  expect(readWorker().terminalCustomNames).toEqual({ a: 'New' });
  expect(readPresentation().drawerCollapsed).toBe(true);
  expect(fs.existsSync(outbox)).toBe(false);
  expect(fs.existsSync(presentationPath())).toBe(false);
});

it('R9/R10: a committed forget survives the layout that showed it, and a later settle rewrites nothing', async () => {
  const store = await pair();
  store.forget('a');
  await settle(store);
  const reopened = await restart();
  expect(ids(reopened)).toEqual(['b']);
  expect(reopened.groups[0].terminalIds).toEqual(['b']);
  mockEvents = [];
  await settle(store);
  expect(installs()).toEqual([]);
});

it('R11: 100ms coalescing and synchronous quit cancel the timer', async () => {
  const store = await pair();
  const applyRecord = authority.apply.bind(authority);
  const apply = jest.spyOn(authority, 'apply');
  const firstApply = new Promise<void>((resolve) => {
    apply.mockImplementationOnce((params) => {
      resolve();
      return applyRecord(params);
    });
  });
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  try {
    store.appendTerminalOutput('p', 'w', 'a', Buffer.from('1'));
    await jest.advanceTimersByTimeAsync(50);
    store.appendTerminalOutput('p', 'w', 'a', Buffer.from('2'));
    await jest.advanceTimersByTimeAsync(49);
    expect(apply).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(1);
    expect(jest.getTimerCount()).toBe(0);
    await firstApply;
    await settle(store);
    expect(apply).toHaveBeenCalledTimes(1);
    store.appendTerminalOutput('p', 'w', 'a', Buffer.from('3'));
    expect(jest.getTimerCount()).toBe(1);
    store.markAllLiveTerminalsExited('app-quit');
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(150);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
    apply.mockRestore();
  }
  expect((await restart()).terminals[0].scrollbackLines).toEqual(['A0123']);
});

it('R12: worktree cleanup discards pending conversion and late output/exit', async () => {
  seed();
  const store = await open();
  store.registerLiveSession(session('a'));
  store.forgetWorktree('p', 'w');
  fs.rmSync(join(mockRoot, 'workspaces', 'p', 'worktree-data', 'w'), {
    recursive: true,
  });
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from('late'));
  store.markTerminalExited('p', 'w', 'a', 0, null);
  await settle(store);
  expect(
    fs.existsSync(join(mockRoot, 'workspaces', 'p', 'worktree-data', 'w')),
  ).toBe(false);
  expect(fs.existsSync(recordPath())).toBe(false);
  expect((await load(newStore())).terminals).toEqual([]);
});

it('worktree cleanup drops historical decoders before a later explicit new lifetime', async () => {
  seed();
  const store = await open();
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from([0xe2]));
  store.forgetWorktree('p', 'w');
  fs.rmSync(join(mockRoot, 'workspaces', 'p', 'worktree-data', 'w'), {
    recursive: true,
  });
  await settle(store);
  store.registerLiveSession(session('a'));
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from('X'));
  await settle(store);
  expect((await restart()).terminals[0].scrollbackLines).toEqual(['X']);
});

it.each([false, true])(
  'R13: partial migration rejects rewritten v1 lineage (identity change=%s)',
  async (identity) => {
    seed();
    mockFailure = presentationPath();
    await load(newStore());
    const changed = fixture();
    changed.drawerCollapsed = true;
    changed.groups[0].focusedTerminalId = 'a';
    changed.groups[0].splitSizes = [0.9, 0.1];
    if (identity) {
      changed.groups[0].id = 'replacement';
      changed.groups[0].terminalIds.reverse();
    }
    const bytes = seed(changed);
    mockFailure = undefined;
    const restarted = await open();
    const state = await load(restarted);
    expect(state.groups.map((g) => [g.id, g.terminalIds])).toEqual([
      ['g', ['a', 'b']],
    ]);
    expect(state.groups[0].splitSizes).not.toEqual([0.9, 0.1]);
    expect(state.terminals).toEqual(fixture().terminals);
    await settle(restarted);
    await load(restarted);
    expect(readRecord().lineage).toBe(
      expectedLineage(JSON.stringify(fixture())),
    );
    expect(readRecord().lineage).not.toBe(expectedLineage(bytes));
    expect(read()).toMatchObject({ ...FENCE, lineage: readRecord().lineage });
  },
);

function seedOther(scope: 'worktree' | 'project' = 'worktree'): void {
  seed();
  const other = fixture();
  other.terminals.forEach((t) => {
    if (scope === 'worktree') t.session.worktreeId = 'other';
    else t.session.projectId = 'other-project';
  });
  seed(
    other,
    scope === 'worktree'
      ? workerPath('other')
      : workerPath('w', 'other-project'),
  );
}

it('R14: save forget is scoped even when cached worktrees share an accepted terminal ID', async () => {
  seedOther();
  const store = await open();
  await load(store, 'other');
  await save(store, { groups: [], forgetTerminalIds: ['a', 'b'] });
  await settle(store);
  expect((await load(newStore(), 'other')).terminals).toHaveLength(2);
  store.forget('a');
  await settle(store);
  expect(
    (await load(newStore(), 'other')).terminals.map((t) => t.session.id),
  ).toEqual(['b']);
});

it.each(['save forget', 'cleanup', 'exit'])(
  'R14: %s in one worktree preserves another worktree shared-ID UTF8 stream',
  async (action) => {
    seedOther();
    const store = await open();
    store.registerLiveSession(session('a', 'other'));
    const bytes = Buffer.from('€');
    store.appendTerminalOutput('p', 'other', 'a', bytes.subarray(0, 1));
    if (action === 'save forget')
      await save(store, { groups: [], forgetTerminalIds: ['a'] });
    else if (action === 'cleanup') store.forgetWorktree('p', 'w');
    else store.markTerminalExited('p', 'w', 'a', 0, null);
    store.appendTerminalOutput('p', 'other', 'a', bytes.subarray(1));
    await settle(store);
    expect(
      (await load(newStore(), 'other')).terminals[0].scrollbackLines,
    ).toEqual(['A0€']);
  },
);

it('R14: shared-ID UTF8 streams decode independently and global forget resets both', async () => {
  seedOther();
  const store = await open();
  await load(store, 'other');
  const euro = Buffer.from('€');
  const smile = Buffer.from('😀');
  store.appendTerminalOutput('p', 'w', 'a', euro.subarray(0, 1));
  store.appendTerminalOutput('p', 'other', 'a', smile.subarray(0, 2));
  store.appendTerminalOutput('p', 'w', 'a', euro.subarray(1));
  store.appendTerminalOutput('p', 'other', 'a', smile.subarray(2));
  await settle(store);
  expect((await restart()).terminals[0].scrollbackLines).toEqual(['A0€']);
  expect(
    (await load(newStore(), 'other')).terminals[0].scrollbackLines,
  ).toEqual(['A0😀']);

  for (const worktreeId of ['w', 'other'])
    store.appendTerminalOutput('p', worktreeId, 'a', euro.subarray(0, 1));
  store.forget('a');
  for (const worktreeId of ['w', 'other']) {
    store.registerLiveSession(session('a', worktreeId));
    store.appendTerminalOutput('p', worktreeId, 'a', Buffer.from('new'));
  }
  await settle(store);
  for (const worktreeId of ['w', 'other']) {
    const entry = (await load(newStore(), worktreeId)).terminals.find(
      (t) => t.session.id === 'a',
    );
    expect(entry?.scrollbackLines).toEqual(['new']);
  }
});

it('R14 exit only finalizes its own incomplete stream and resets it for reuse', async () => {
  const character = '😀';
  seedOther('project');
  const store = await open();
  await load(store, 'w', 'other-project');
  const bytes = Buffer.from(character);
  store.appendTerminalOutput('p', 'w', 'a', bytes.subarray(0, -1));
  store.appendTerminalOutput('other-project', 'w', 'a', bytes.subarray(0, 1));
  store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM');
  store.markTerminalExited('p', 'w', 'a', 7, 'SIGTERM');
  store.appendTerminalOutput('other-project', 'w', 'a', bytes.subarray(1));
  await settle(store);
  expect((await restart()).terminals[0]).toMatchObject({
    scrollbackLines: ['A0�'],
    exitCode: 7,
    signal: 'SIGTERM',
  });
  expect(
    (await load(newStore(), 'w', 'other-project')).terminals[0].scrollbackLines,
  ).toEqual([`A0${character}`]);
  store.registerLiveSession(session('a'));
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from('new'));
  await settle(store);
  expect((await restart()).terminals[0]).toMatchObject({
    scrollbackLines: ['A0�new'],
    exitCode: null,
    signal: null,
  });
});

it('R14: repeated save forget/rebind discards forgotten bytes without disturbing a shared-ID stream', async () => {
  seedOther();
  const store = await open();
  await load(store, 'other');
  store.registerLiveSession(session('a'));
  const bytes = Buffer.from('€');
  for (let round = 1; round <= 2; round++) {
    store.appendTerminalOutput('p', 'w', 'a', bytes.subarray(0, 1));
    store.appendTerminalOutput('p', 'other', 'a', bytes.subarray(0, 2));
    await save(store, { groups: [], forgetTerminalIds: ['a', 'b'] });
    store.registerLiveSession(session('a'));
    store.appendTerminalOutput('p', 'w', 'a', Buffer.from('ignored'));
    expect((await load(store)).terminals).toEqual([]);
    await save(store, { groups: fixture().groups });
    store.appendTerminalOutput('p', 'w', 'a', Buffer.from('new'));
    store.appendTerminalOutput('p', 'other', 'a', bytes.subarray(2));
    await settle(store);
    expect((await restart()).terminals[0].scrollbackLines).toEqual(['new']);
    expect(
      (await load(newStore(), 'other')).terminals[0].scrollbackLines,
    ).toEqual([`A0${'€'.repeat(round)}`]);
  }
});

it('CAN-9905: a runtime without record.apply revision 3 keeps no layout, and the rest of the batch still applies', async () => {
  applyRevision = 2;
  const store = await pair();
  expect(readRecord().record.presentation).toBeUndefined();
  await save(store, { terminalCustomNames: { a: 'Renamed', b: 'Build' } });
  await settle(store);
  expect(readWorker().terminalCustomNames).toEqual({
    a: 'Renamed',
    b: 'Build',
  });
  expect(readRecord().record.presentation).toBeUndefined();
  expect(fs.existsSync(presentationPath())).toBe(false);
  applyRevision = 3;
  await save(store, { drawerCollapsed: true });
  await settle(store);
  expect(readPresentation().drawerCollapsed).toBe(true);
});

it('CAN-9905: queued layout ops coalesce: a replacement supersedes earlier layout ops, a collapse earlier collapses', () => {
  const layout = (drawerCollapsed: boolean): WorkerTerminalRecordOp => ({
    op: 'presentation.replace',
    presentation: {
      ...expectedPresentation('lineage'),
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

it('R16: unresolved membership/name persists transiently without manufacturing a session, normalizes away on restart (v1 oracle)', async () => {
  const store = await open();
  store.saveWorktreeState({
    ...fixture(),
    projectId: 'p',
    worktreeId: 'w',
    terminalCustomNames: { a: 'Unknown' },
  });
  const empty = { groups: [], terminals: [], terminalCustomNames: {} };
  expect(await load(store)).toMatchObject(empty);
  await settle(store);
  expect(await restart()).toMatchObject(empty);
  expect(readRecord().record.terminals).toEqual([]);
});

it.each(['worker', 'presentation'])(
  'newer %s freezes the whole pair through save/output/forget/quit',
  async (target) => {
    const bytes = seed();
    seed(expectedPresentation(expectedLineage(bytes)), presentationPath());
    seed(
      target === 'worker' ? { version: 3 } : { version: 2 },
      target === 'worker' ? workerPath() : presentationPath(),
    );
    const before = [bytesOf(), bytesOf(presentationPath())];
    const store = await open();
    store.registerLiveSession(session('c'));
    await save(store, { drawerCollapsed: true });
    store.forget('c');
    store.appendTerminalOutput('p', 'w', 'c', Buffer.from('x'));
    await settle(store);
    store.markAllLiveTerminalsExited('app-quit');
    expect([bytesOf(), bytesOf(presentationPath())]).toEqual(before);
    expect(installs().filter((name) => name !== 'record.json')).toEqual([]);
  },
);

it.each([true, false])(
  'the forward fence freezes an older reader (legacy existed: %s)',
  async (existed) => {
    const store = existed ? await pair() : await open();
    if (!existed) {
      store.registerLiveSession(session('fresh'));
      await settle(store);
    }
    expect(read()).toMatchObject(FENCE);
    up = false;
    const down = await load(newStore());
    expect(down.history).toEqual({
      status: 'unavailable',
      reason: 'background_service',
    });
    expect(down.terminals).toEqual([]);
    up = true;
    if (existed)
      expect((await load(store)).terminals).toEqual(fixture().terminals);
    else
      expect(
        (await load(newStore())).terminals.map((entry) => entry.session.id),
      ).toEqual(['fresh']);
  },
);

it('read EACCES freezes before damage preservation, and damaged worker with newer presentation is not renamed', async () => {
  seed('{');
  seed({ version: 2 }, presentationPath());
  await settle(await open());
  expect(bytesOf()).toBe('{');
  expect(
    fs
      .readdirSync(dirname(recordPath()))
      .some((n) => n.startsWith('legacy-terminal-state.json.damaged-')),
  ).toBe(true);
  const x = fixture();
  x.terminals = x.terminals.map((entry) => ({
    ...entry,
    session: { ...entry.session, worktreeId: 'x' },
  }));
  const bytes = seed(x, workerPath('x'));
  const originalPresentation = seed(
    expectedPresentation(expectedLineage(bytes, 'x')),
    presentationPath('x'),
  );
  mockReadFailure = presentationPath('x');
  const store = await open('x');
  expect(ids(await load(store, 'x'))).toContain('a');
  store.forget('a');
  await settle(store);
  expect(ids(await load(store, 'x'))).not.toContain('a');
  expect(
    fs
      .readdirSync(dirname(presentationPath('x')))
      .filter((n) => n.includes('damaged')),
  ).toEqual([]);
  mockReadFailure = undefined;
  expect(bytesOf(presentationPath('x'))).toBe(originalPresentation);
});

it.each(['{', JSON.stringify({ version: 1, terminals: [{}] })])(
  'damaged required targets are preserved before replacement: %s',
  async (bytes) => {
    seed(bytes);
    const store = await open();
    store.registerLiveSession(session('c'));
    await settle(store);
    const directory = dirname(recordPath());
    const aside = fs
      .readdirSync(directory)
      .find((n) => n.startsWith('legacy-terminal-state.json.damaged-'));
    expect(aside).toBeDefined();
    const kept: unknown = JSON.parse(
      fs.readFileSync(join(directory, aside ?? ''), 'utf8'),
    );
    expect(
      isRecord(kept) && typeof kept.bytes === 'string'
        ? Buffer.from(kept.bytes, 'base64').toString('utf8')
        : null,
    ).toBe(bytes);
    expect(readRecord().record.terminals.map((t) => t.session.id)).toEqual([
      'c',
    ]);
  },
);

it('a damaged legacy layout file is only read: main never sets it aside or writes over it, and the record takes the save (CAN-9905)', async () => {
  seed('{', presentationPath());
  const store = await open();
  await save(store, { drawerCollapsed: true });
  await settle(store);
  expect(bytesOf(presentationPath())).toBe('{');
  expect(
    fs
      .readdirSync(dirname(presentationPath()))
      .filter((n) => n.includes('damaged')),
  ).toEqual([]);
  expect(readPresentation().drawerCollapsed).toBe(true);
  expect((await restart()).drawerCollapsed).toBe(true);
});

it('recovering record.json preserves both damaged copies', async () => {
  const target = recordPath();
  const previousEvidence = `${target}.damaged-${Date.now()}`;
  seed('earlier damaged bytes', previousEvidence);
  seed('{', target);
  const store = await open();
  await save(store, { drawerCollapsed: true });
  await settle(store);
  expect(bytesOf(previousEvidence)).toBe('earlier damaged bytes');
  const copies = fs
    .readdirSync(dirname(target))
    .filter((name) => name.startsWith('record.json.damaged-'));
  expect(copies).toHaveLength(2);
  expect(copies.map((name) => bytesOf(join(dirname(target), name)))).toContain(
    '{',
  );
});

it('empty v1 and final forget retain the v2 fence; absent read/quit materializes nothing', async () => {
  await settle(await open('none'));
  expect(fs.existsSync(workerPath('none'))).toBe(false);
  seed({ version: 1 }, workerPath('empty'));
  await settle(await open('empty'));
  expect(read(workerPath('empty'))).toMatchObject(FENCE);
  const { presentation: emptyPresentation, ...emptyWorker } =
    readRecord('empty').record;
  expect(emptyWorker).toEqual({
    bindings: [],
    terminals: [],
    terminalCustomNames: {},
  });
  expect(emptyPresentation).toMatchObject({ version: 1, groups: [] });
  const store = await pair();
  store.forget('a');
  store.forget('b');
  await settle(store);
  const bytes = bytesOf();
  const restarted = await open();
  restarted.forget('missing');
  await settle(restarted);
  restarted.markAllLiveTerminalsExited('app-quit');
  expect(bytesOf()).toBe(bytes);
  expect(readRecord().record.terminals).toEqual([]);
});

it('owner refusal for terminal_record preflights before mkdir, rename or pruning', async () => {
  mockRefuse = 'terminal_record';
  const store = newStore();
  store.start();
  await load(store);
  store.registerLiveSession(session('a'));
  await save(store, { drawerCollapsed: true });
  await expect(settle(store)).rejects.toThrow(
    'Terminal record flush failed for 1 scopes.',
  );
  expect(fs.existsSync(join(mockRoot, 'workspaces'))).toBe(false);
  expect(fs.existsSync(join(mockRoot, 'terminal-records'))).toBe(false);
  mockRefuse = undefined;
  await settle(store);
  expect((await load(newStore())).terminals.map((t) => t.session.id)).toEqual([
    'a',
  ]);
});

function queuedHistory(
  projectId: string,
  text: string,
): TerminalRecordScopeOutbox {
  return {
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
        ops: [{ op: 'output.append', terminalId: 'term', text }],
      },
    ],
  };
}
function viewerHistory(): {
  keep: TerminalRecordScopeOutbox;
  previous: ReturnType<typeof emptyTerminalRecordOutbox>;
} {
  const keep = queuedHistory('app-advisor', 'keep');
  const previous = emptyTerminalRecordOutbox();
  previous.scopes.push(
    keep,
    queuedHistory(SHARED_CONTAINER_VIEWER_PROJECT_ID, 'retired output'),
  );
  return { keep, previous };
}
it.each([
  'terminal-record-outbox.json',
  'terminal-record-outbox.run-previous.json',
  'terminal-record-outbox.run-previous.json.damaged-123',
  '..terminal-record-outbox.json.a.tmp.b.tmp',
])(
  'startup removes retired viewer output from %s without losing other history',
  async (name) => {
    const { keep, previous } = viewerHistory();
    previous.retirements.push({ projectId: 'other', requestedAt: 123 });
    const path = join(mockRoot, name);
    seed(previous, path);
    const outbox = new TerminalRecordOutbox(() => mockRoot);
    const recovered = await outbox.read();
    expect(JSON.stringify(recovered)).not.toContain('retired output');
    expect(read(path)).toEqual({ ...previous, scopes: [keep] });
    const replayable = name.endsWith('.json');
    expect(recovered.outbox.scopes).toEqual(replayable ? [keep] : []);
  },
);

it('a failed viewer scrub keeps other history available and retries on restart', async () => {
  const { keep, previous } = viewerHistory();
  const path = join(mockRoot, 'terminal-record-outbox.json');
  seed(previous, path);
  mockFailure = path;
  const recovered = await new TerminalRecordOutbox(() => mockRoot).read();
  expect(recovered.outbox.scopes).toEqual([keep]);
  expect(read(path)).toEqual(previous);
  mockFailure = undefined;
  await new TerminalRecordOutbox(() => mockRoot).read();
  expect(read(path).scopes).toEqual([keep]);
});

it('queued writes and quit seals cannot restore retired viewer plaintext', async () => {
  const { keep, previous: stale } = viewerHistory();
  const outbox = new TerminalRecordOutbox(() => mockRoot);
  await outbox.write(stale);
  const path = join(mockRoot, 'terminal-record-outbox.json');
  expect(read(path).scopes).toEqual([keep]);
  outbox.seal(stale, null);
  expect(read(path).scopes).toEqual([keep]);
});

it.each(['terminal_record', 'terminal_replay_witness'])(
  'R2 preserves queued history when ownership refuses %s',
  async (namespace) => {
    mockRefuse = namespace;
    const allowed = namespace === 'terminal_record';
    mockRefuseWitness = !allowed;
    up = allowed;
    const s = newStore();
    await s.recordClientFor('p', 'w');
    s.registerLiveSession(session('deferred'));
    s.appendTerminalOutput(
      'p',
      'w',
      'deferred',
      Buffer.from('replay normally'),
    );
    await s.drainAll();
    s.markAllLiveTerminalsExited('app-quit');
    if (allowed) {
      const names = fs.readdirSync(dirname(workerPath()));
      expect(names).toEqual([
        expect.stringMatching(/^terminal-replay-witness\.[a-f0-9]{64}\.json$/),
      ]);
      const witness: unknown = JSON.parse(
        fs.readFileSync(join(dirname(workerPath()), names[0]), 'utf8'),
      );
      if (!isRecord(witness)) throw new Error('Expected a replay witness');
      expect(Object.keys(witness)).toEqual(['lifetimeId']);
      expect(typeof witness.lifetimeId).toBe('string');
      expect(installs()).toEqual([]);
      expect(fs.existsSync(recordPath())).toBe(false);
    } else expect(fs.existsSync(join(mockRoot, 'workspaces'))).toBe(false);
    const checkQueued = async (): Promise<void> => {
      const { outbox } = await new TerminalRecordOutbox(() => mockRoot).read();
      expect(
        outbox.scopes.flatMap((scope) =>
          scope.entries.flatMap((entry) => entry.ops),
        ),
      ).toContainEqual(
        expect.objectContaining({
          op: 'output.append',
          text: 'replay normally',
        }),
      );
    };
    if (allowed) await checkQueued();
    mockRefuse = undefined;
    up = true;
    const loaded = await load(newStore());
    expect(
      loaded.terminals.map((t) => [t.session.id, t.scrollbackLines]),
    ).toEqual(allowed ? [['deferred', ['replay normally']]] : []);
    if (!allowed) await checkQueued();
  },
);
it.each(['partial', 'absent', 'damaged', 'mismatched'])(
  'worker history and names survive a %s presentation',
  async (mode) => {
    seed(fixture(true));
    await settle(await open());
    if (mode === 'partial') {
      const p = readPresentation();
      p.groups = [p.groups[1]];
      p.drawerCollapsed = true;
      seedRecordPresentation(p);
    }
    if (mode === 'absent') seedRecordPresentation(undefined);
    if (mode === 'damaged') seedRecordPresentation('{');
    if (mode === 'mismatched')
      seedRecordPresentation({ ...readPresentation(), lineage: 'other' });
    const record = fs.readFileSync(recordPath(), 'utf8');
    mockEvents = [];
    const restarted = await open();
    const state = await load(restarted);
    expect(state.terminals.map((t) => t.scrollbackLines)).toEqual([
      ['first-a'],
      ['second-a'],
      ['B0'],
      ['ungrouped'],
    ]);
    const expected = [['a', 'a', 'b'], ['a']];
    expect(state.groups.map((g) => g.terminalIds)).toEqual(
      mode === 'partial' ? expected.reverse() : expected,
    );
    if (mode === 'partial') {
      expect(state.terminals.map((t) => t.session.id)).toEqual([
        'a',
        'a',
        'b',
        'u',
      ]);
      expect(state.terminalCustomNames).toEqual({ a: 'API', b: 'Build' });
      restarted.flushAllSync();
      expect(installs()).toEqual([]);
      expect(fs.readFileSync(recordPath(), 'utf8')).toBe(record);
    }
  },
);

it('internal worker key collisions damage the record; presentation repeats/stale keys reconcile deterministically', async () => {
  await pair();
  const p = readPresentation();
  p.groups[0].paneOrder = ['legacy-pane/1', 'legacy-pane/1', 'stale'];
  p.groups.push(p.groups[0]);
  seedRecordPresentation(p);
  expect((await restart()).groups[0]).toMatchObject({
    terminalIds: ['b', 'a'],
    splitSizes: [0.5, 0.5],
  });
  const envelope = readRecord();
  envelope.record.bindings.push(envelope.record.bindings[0]);
  seed(envelope, recordPath());
  authority = newAuthority();
  const store = await open();
  expect((await load(store)).terminals).toEqual([]);
  await settle(store);
  expect(
    fs
      .readdirSync(dirname(recordPath()))
      .some((n) => n.startsWith('record.json.damaged-')),
  ).toBe(true);
  expect(readRecord().record.terminals).toEqual([]);
});

it('a layout save keeps the ungrouped history it omits', async () => {
  seed(fixture(true));
  const store = await open();
  await save(store, { drawerCollapsed: true });
  await settle(store);
  expect(
    (await restart()).terminals.find((t) => t.session.id === 'u')
      ?.scrollbackLines,
  ).toEqual(['ungrouped']);
});

it.each(['omitted', 'still listed'])(
  'keeps live history and its name across a %s snapshot',
  async (mode) => {
    seed();
    const store = await open();
    store.registerLiveSession(session('a'));
    const omitted = mode === 'omitted';
    await save(
      store,
      omitted
        ? { groups: [single('b')], terminalCustomNames: {} }
        : { forgetTerminalIds: ['a'] },
    );
    expect((await load(store)).liveTerminalIds).toEqual(['a']);
    await settle(store);
    const restored = await restart();
    expect(
      restored.terminals.find((t) => t.session.id === 'a')?.scrollbackLines,
    ).toEqual(['A0']);
    if (omitted) expect(restored.terminalCustomNames).toEqual({ a: 'API' });
    else expect(restored.terminalCustomNames.a).toBe('API');
  },
);
it('terminal:save-worktree-state forgets only its forgetTerminalIds history; explicit rebind clears live suppression', async () => {
  seed(fixture(true));
  const store = await open();
  store.registerLiveSession(session('a'));
  await save(store, { groups: [], forgetTerminalIds: ['a', 'u'] });
  expect(ids(await load(store))).toEqual(['b']);
  expect((await load(store)).liveTerminalIds).toEqual([]);
  await save(store, { groups: fixture().groups });
  expect(ids(await load(store))).toEqual(['b', 'a']);
  expect((await load(store)).liveTerminalIds).toEqual(['a']);
});

it('UTF8 streaming, decoder finalization, 5000 lines and shutdown signal precedence survive restart', async () => {
  const store = await pair();
  store.registerLiveSession(session('a'));
  const bytes = Buffer.from('€');
  store.appendTerminalOutput('p', 'w', 'a', bytes.subarray(0, 1));
  store.appendTerminalOutput('p', 'w', 'a', bytes.subarray(1));
  expect((await load(store)).terminals[0].scrollbackLines).toEqual(['A0€']);
  store.appendTerminalOutput(
    'p',
    'w',
    'a',
    Buffer.from('\n'.repeat(5001) + 'last'),
  );
  store.appendTerminalOutput('p', 'w', 'a', Buffer.from([0xe2]));
  store.markAllLiveTerminalsExited('app-quit');
  store.markTerminalExited('p', 'w', 'a', 9, 'SIGKILL');
  const entry = (await restart()).terminals[0];
  expect(entry.scrollbackLines).toHaveLength(5000);
  expect(entry.scrollbackLines.at(-1)).toBe('last�');
  expect(entry.signal).toBe('app-quit');
  expect(entry.exitCode).toBeNull();
});

it('only eligible terminal sessions enter history and scripts take focus only when requested', async () => {
  const store = await open();
  store.registerLiveSession({ ...session('ignored'), kind: 'claude-code' });
  expect((await load(store)).terminals).toEqual([]);
  store.registerLiveSession({ ...session('script'), kind: 'script' });
  expect((await load(store)).activeGroupId).toBeNull();
  store.registerLiveSession({ ...session('shell'), kind: 'shell' });
  const shell = await load(store);
  expect(ids(shell).sort()).toEqual(['script', 'shell']);
  expect(
    shell.groups.find((group) => group.id === shell.activeGroupId)?.terminalIds,
  ).toEqual(['shell']);
  store.registerLiveSession({ ...session('background'), kind: 'script' });
  expect((await load(store)).activeGroupId).toBe(shell.activeGroupId);
  store.registerLiveSession({
    ...session('focus'),
    kind: 'script',
    focusOnSpawn: true,
  });
  const focused = await load(store);
  expect(
    focused.groups.find((group) => group.id === focused.activeGroupId)
      ?.terminalIds,
  ).toEqual(['focus']);
});

describe('real process termination around the real atomic writer', () => {
  let runner: string;
  let preload: string;
  beforeEach(async () => {
    runner = join(mockRoot, 'runner.cjs');
    preload = join(mockRoot, 'preload.mjs');
    const bundle = {
      bundle: true,
      platform: 'node',
      target: 'node24',
      logLevel: 'silent',
    } as const;
    const source = (file: string): string =>
      resolve(__dirname, 'fixtures/terminal-persistence-' + file + '.ts');
    await build({
      ...bundle,
      entryPoints: [source('crash')],
      outfile: preload,
      format: 'esm',
    });
    await build({
      ...bundle,
      entryPoints: [source('child')],
      outfile: runner,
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
                path: source('host'),
              }),
            );
          },
        },
      ],
    });
  });
  function runChild(env: Record<string, string>, crashing: boolean): void {
    const args = crashing
      ? ['--import', pathToFileURL(preload).href, runner]
      : [runner];
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, TERMINAL_TEST_ROOT: mockRoot, ...env },
      encoding: 'utf8',
      timeout: 15000,
    });
    expect({
      status: result.status,
      error: result.error?.message,
      stderr: result.stderr,
    }).toEqual({ status: crashing ? 73 : 0, error: undefined, stderr: '' });
  }
  function crash(point: string, forget = false, pendingImport = false): void {
    runChild(
      {
        TERMINAL_CRASH_POINT: point,
        TERMINAL_FORGET: forget ? '1' : '0',
        TERMINAL_PENDING_IMPORT: pendingImport ? '1' : '0',
      },
      true,
    );
    const reached = join(mockRoot, 'forget-reached');
    expect(fs.existsSync(reached)).toBe(forget);
    if (pendingImport)
      expect(fs.readFileSync(reached, 'utf8')).toBe('pending-unfenced-v1');
    fs.rmSync(reached, { force: true });
    authority = newAuthority();
  }
  it('RF6 quit during held v1 import seals custody and recovers geometry, history and exit exactly once', async () => {
    const bytes = seed();
    runChild(
      { TERMINAL_PENDING_IMPORT: '1', TERMINAL_QUIT_PENDING: '1' },
      false,
    );
    expect(fs.readFileSync(join(mockRoot, 'quit-reached'), 'utf8')).toBe(
      'pending-unfenced-v1',
    );
    expect(bytesOf()).toBe(bytes);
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
    authority = newAuthority();
    const next = await open();
    await settle(next);
    for (const current of [next, await open()]) {
      const restored = await load(current);
      expect(restored.groups).toEqual(fixture().groups);
      expect(restored.groupCustomNames).toEqual(fixture().groupCustomNames);
      expect(restored.drawerCollapsed).toBe(fixture().drawerCollapsed);
      expect(restored.liveTerminalIds).toEqual([]);
      expect(
        restored.terminals.find((entry) => entry.session.id === 'a'),
      ).toMatchObject({
        scrollbackLines: ['A0-quit-once'],
        signal: 'app-quit',
        exitCode: null,
      });
      expect(
        restored.terminals.find((entry) => entry.session.id === 'b')
          ?.scrollbackLines,
      ).toEqual(['B0']);
    }
  });
  it.each([
    'temp-write',
    'before-record',
    'after-record',
    'before-worker',
    'after-worker',
  ])(
    'migration crashes at %s, then restarts from targets only',
    async (point) => {
      const bytes = seed();
      crash(point);
      expect(read().version).toBe(point === 'after-worker' ? 3 : 1);
      if (point !== 'after-worker') expect(bytesOf()).toBe(bytes);
      const store = await open();
      await settle(store);
      expect(readWorker()).toEqual(expectedWorker(expectedLineage(bytes)));
      expect(read()).toMatchObject({
        ...FENCE,
        lineage: expectedLineage(bytes),
      });
      expect((await restart()).terminals).toEqual(fixture().terminals);
      expect(readPresentation()).toEqual(
        expectedPresentation(expectedLineage(bytes)),
      );
    },
  );
  it('pending migration forget may be lost before the worker boundary; old-v1 rewrite invalidates lineage', async () => {
    seed();
    crash('before-record', true, true);
    const first = await open();
    expect(ids(await load(first))).toEqual(['a', 'b']);
    await settle(first);
    const changed = fixture();
    changed.drawerCollapsed = true;
    changed.groups[0].terminalIds.reverse();
    seed(changed);
    const store = await open();
    expect((await load(store)).drawerCollapsed).toBe(false);
    expect((await load(store)).groups[0].terminalIds).toEqual(['a', 'b']);
    await settle(store);
  });
  it('pending migration forget installed before the crash survives it', async () => {
    seed();
    crash('after-record', true, true);
    expect(ids(await restart())).toEqual(['b']);
  });
  it.each(['before-record', 'after-record'])(
    'ordinary forget crash at %s respects the installed worker truth',
    async (point) => {
      await pair();
      crash(point, true);
      const state = await restart();
      expect(state.terminals.map((t) => t.session.id)).toEqual(
        point === 'before-record' ? ['a', 'b'] : ['b'],
      );
    },
    20_000,
  );
});
it('RF7 duplicate legacy IDs keep first-occurrence restore metadata with its output', async () => {
  const legacy = fixture(true);
  legacy.terminals[0].signal = 'app-quit';
  legacy.terminals[1].signal = 'SIGTERM';
  legacy.terminals[1].session.cwd = '/wrong-occurrence';
  seed(legacy);
  const s = newStore();
  await s.loadWorktreeState('p', 'w');
  const release = await s.prefetchPersistedEntry('a');
  try {
    expect(s.getPersistedTerminalEntry('a')).toMatchObject({
      scrollbackLines: ['first-a'],
      signal: 'app-quit',
      session: { cwd: '/workspace' },
    });
  } finally {
    release();
  }
});
