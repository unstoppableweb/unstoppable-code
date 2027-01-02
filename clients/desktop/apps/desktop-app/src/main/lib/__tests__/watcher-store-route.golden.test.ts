import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANOPY_CONNECTION_DEFAULTS } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
} from '@canopy/core-runtime';
import {
  createWatcherStoreModule,
  WATCHER_CANONICAL_FILE_NAME,
  WATCHER_LEGACY_FILE_NAME,
  type WatcherStoreOptions,
} from '@canopy/core-runtime/node/initiated-work/watcher-store';
import type { WatcherStoreRows } from '@canopy/core-runtime/node/initiated-work/watcher-row-changes';
import {
  WATCHER_STORE_COMMIT_OPERATION,
  WATCHER_STORE_ERROR_CODES,
  WATCHER_STORE_GRANT,
  WATCHER_STORE_READ_OPERATION,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type WatcherStoreCommitParams,
} from '@canopy/protocol/canopy-core';
import type { GitHubWorkflowJobSnapshot } from '@canopy/protocol/github-workflows';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import {
  commitWatcherStore,
  readWatcherStore,
  registerWatcherAdmissionVerifier,
} from '../daemon-watcher-store-route';
import { getDataDir } from '../paths';

type Params = Readonly<Record<string, unknown>>;
type Send = (
  name: string,
  params: Params,
  options?: { readonly signal?: AbortSignal },
) => Promise<unknown>;
interface Wire {
  readonly manifest: { readonly schemaRevisions: Map<string, number> };
  readonly query: Send;
  readonly instruction: Send;
  readonly openStream: (name: string, params: Params) => Promise<unknown>;
}
interface Daemon {
  readonly wire: Wire;
  requests: number;
  sentBytes: number;
  receivedBytes: number;
  onReply: (name: string) => Promise<void> | void;
}
type Version = 'that is current' | 'from before row changes';
type WatcherStoreFile = keyof WatcherStoreRows;

let mockWire: Wire;

jest.mock('node-pty', () => ({}));
jest.unmock('../daemon-watcher-store-route');
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonFilesContext: (): Promise<unknown> =>
    Promise.resolve({ authorityId: 'desktop' }),
  getElectronDaemonConnections: (): unknown => ({
    get: (): Promise<unknown> => Promise.resolve({ client: mockWire }),
  }),
}));

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'desktop',
  clientInstanceId: 'electron-main:watcher-store',
  interfaceKind: 'desktop',
  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
  grants: [WATCHER_STORE_GRANT],
};
const FILES = {
  legacy: WATCHER_LEGACY_FILE_NAME,
  canonical: WATCHER_CANONICAL_FILE_NAME,
} as const;
const quiet = (): void => undefined;

function startDaemon(
  dataRoot: string,
  version: Version,
  overrides: Partial<WatcherStoreOptions>,
): Daemon {
  const { module } = createWatcherStoreModule({
    dataRoot,
    platform: 'linux',
    flushDirectory: () => Promise.resolve(),
    withBotFenceLock: (_fences, run) => run({ status: 'ok' }),
    ...overrides,
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions: module.definitions,
    handlers: module.handlers,
  });
  const schemaRevisions = new Map(Object.entries(module.schemaRevisions ?? {}));
  if (version !== 'that is current')
    schemaRevisions.delete(WATCHER_STORE_COMMIT_OPERATION);
  const understood = (params: Params): Params => {
    if (
      version !== 'that is current' &&
      ('canonicalRowChanges' in params || 'legacyRowChanges' in params)
    )
      throw new Error('An older core-daemon refuses parameters it lacks.');
    return JSON.parse(JSON.stringify(params)) as Params;
  };
  const send =
    (kind: 'query' | 'instruction'): Send =>
    async (name, params, { signal } = {}) => {
      const sent = understood(params);
      daemon.requests += 1;
      daemon.sentBytes += JSON.stringify(sent).length;
      const reply = JSON.stringify(
        await dispatcher[kind](name, sent, { caller }),
      );
      await daemon.onReply(name);
      signal?.throwIfAborted();
      daemon.receivedBytes += reply.length;
      return JSON.parse(reply) as unknown;
    };
  const daemon: Daemon = {
    requests: 0,
    sentBytes: 0,
    receivedBytes: 0,
    onReply: quiet,
    wire: {
      manifest: { schemaRevisions },
      query: send('query'),
      instruction: send('instruction'),
      openStream: async (name, params) => {
        const closing = new AbortController();
        const listeners: ((frame: unknown) => void)[] = [];
        await dispatcher.openStream(name, params, {
          caller,
          signal: closing.signal,
          onFrame: (frame) => listeners.forEach((listen) => listen(frame)),
        });
        return {
          onFrame: (listen: (frame: unknown) => void) => listeners.push(listen),
          close: () => closing.abort(),
        };
      },
    },
  };
  return daemon;
}

const row = (id: string, state = 'new'): CanopyJsonValue => ({
  id,
  state,
  detail: { text: 'x'.repeat(2_000) },
});
const envelope = (
  watchers: CanopyJsonValue[],
): NonNullable<WatcherStoreCommitParams['legacy']> => ({
  version: 1,
  updatedAt: '2026-12-28T10:00:00.000Z',
  watchers,
});
interface Rows {
  readonly legacy: CanopyJsonValue[];
  readonly canonical: CanopyJsonValue[];
}

async function rowsOnDisk(
  root: string,
  file: WatcherStoreFile,
): Promise<CanopyJsonValue[]> {
  const text = await readFile(join(root, FILES[file]), 'utf8');
  return (JSON.parse(text) as { watchers: CanopyJsonValue[] }).watchers;
}

describe('The app and core-daemon agree on the saved watchers', () => {
  let root: string;
  let daemon: Daemon;

  const start = (
    version: Version = 'that is current',
    overrides: Partial<WatcherStoreOptions> = {},
  ): void => {
    daemon = startDaemon(root, version, overrides);
    mockWire = daemon.wire;
  };
  const holdNextRead = (): {
    readonly reached: Promise<void>;
    readonly release: () => void;
  } => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    daemon.onReply = async (name): Promise<void> => {
      if (name !== WATCHER_STORE_READ_OPERATION) return;
      daemon.onReply = quiet;
      reached.resolve();
      await release.promise;
    };
    return { reached: reached.promise, release: release.resolve };
  };
  const stored = async (): Promise<Rows> => ({
    legacy: await rowsOnDisk(root, 'legacy'),
    canonical: await rowsOnDisk(root, 'canonical'),
  });
  const seen = async (signal?: AbortSignal): Promise<Rows> => {
    const { legacy, canonical } = await readWatcherStore('both', signal);
    const { watchers } = JSON.parse(legacy?.raw ?? '{}') as {
      watchers: CanopyJsonValue[];
    };
    return { legacy: watchers, canonical: canonical?.rows ?? [] };
  };
  const changeOnDisk = (file: WatcherStoreFile, state: string): Promise<void> =>
    writeFile(
      join(root, FILES[file]),
      `${JSON.stringify(envelope([row('elsewhere', state)]))}\n`,
    );
  const saver = async (): Promise<
    (
      change: Rows | ((rows: Rows) => Rows),
      more?: Partial<WatcherStoreCommitParams>,
      signal?: AbortSignal,
    ) => Promise<void>
  > => {
    const from = await readWatcherStore('both');
    const { watchers } = JSON.parse(from.legacy?.raw ?? '{"watchers":[]}') as {
      watchers: CanopyJsonValue[];
    };
    const base = { legacy: watchers, canonical: from.canonical?.rows ?? [] };
    return async (change, more, signal) => {
      const next = typeof change === 'function' ? change(base) : change;
      await commitWatcherStore(
        {
          expectedLegacyRevision: from.legacy?.revision ?? null,
          expectedCanonicalRevision: from.canonical?.revision ?? null,
          legacy: envelope(next.legacy),
          canonicalRows: next.canonical,
          ...more,
        },
        undefined,
        signal,
        base,
      );
    };
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'watcher-store-route-'));
    start();
    const save = await saver();
    await save({
      legacy: ['one', 'two', 'three'].map((id) => row(id)),
      canonical: ['chat', 'other chat'].map((id) => row(id)),
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  const versions: Version[] = ['that is current', 'from before row changes'];

  it.each(
    versions.flatMap((version) =>
      Object.entries<(rows: CanopyJsonValue[]) => CanopyJsonValue[]>({
        'changes a watcher': ([, ...rest]) => [row('one', 'done'), ...rest],
        'adds one': (rows) => [row('new'), ...rows, row('newer')],
        'removes one': ([first, , ...rest]) => [first ?? null, ...rest],
        'moves one': ([first, ...rest]) => [...rest, first ?? null],
        'repeats one': (rows) => [...rows, rows[0] ?? null],
        'removes all': () => [],
        'changes nothing': (rows) => rows,
      }).map(([name, edit]) => ({ version, name, edit })),
    ),
  )(
    'with a core-daemon $version, a save that $name leaves both files as the app meant them',
    async ({ version, edit }) => {
      const before = await stored();
      start(version);
      await (
        await saver()
      )(({ legacy, canonical }) => ({
        legacy: edit(legacy),
        canonical: edit(canonical),
      }));
      const meant = {
        legacy: edit(before.legacy),
        canonical: edit(before.canonical),
      };
      expect(await stored()).toEqual(meant);
      expect(await seen()).toEqual(meant);
    },
  );

  it('sends only the watchers that changed', async () => {
    const save = await saver();
    daemon.sentBytes = 0;
    await save(({ legacy: [, ...rest], canonical }) => ({
      legacy: [row('one', 'done'), ...rest],
      canonical,
    }));
    const { length } = JSON.stringify(row('one', 'done'));
    expect(daemon.sentBytes).toBeLessThan(length + 1_000);
  });

  it.each(
    versions.flatMap((version) =>
      (['legacy', 'canonical'] as const).map((file) => ({ version, file })),
    ),
  )(
    'with a core-daemon $version, refuses a save made from a $file file that changed meanwhile',
    async ({ version, file }) => {
      start(version);
      const save = await saver();
      await changeOnDisk(file, 'meanwhile');
      const meanwhile = await stored();
      await expect(
        save(({ legacy, canonical }) => ({
          legacy: [...legacy, row('late')],
          canonical,
        })),
      ).rejects.toMatchObject({
        payload: { code: WATCHER_STORE_ERROR_CODES.revisionChanged },
      });
      expect(await stored()).toEqual(meanwhile);
      expect(await seen()).toEqual(meanwhile);
    },
  );

  it.each([
    { stage: 'canonical', kept: ['legacy', 'canonical'] },
    { stage: 'legacy', kept: ['legacy'] },
  ] as const)(
    'asks the app about a changed watcher before the $stage write, and a refusal there keeps $kept',
    async ({ stage: refusedAt, kept }) => {
      const before = await stored();
      const verifier = registerWatcherAdmissionVerifier((stage) =>
        stage === refusedAt
          ? { outcome: 'refused', rowIds: ['one'] }
          : { outcome: 'admitted' },
      );
      const fences = [{ rowId: 'one', botId: 'bot--alpha' }];
      const fenced: unknown[] = [];
      start('that is current', {
        withBotFenceLock: (held, run) => {
          fenced.push(held);
          return run({ status: 'ok' });
        },
      });
      const save = await saver();
      await expect(
        save(
          ({ legacy: [, ...rest], canonical: [, ...chats] }) => ({
            legacy: [row('one', 'x'), ...rest],
            canonical: [row('chat', 'x'), ...chats],
          }),
          {
            admissionToken: verifier.token,
            canonicalBotFences: fences,
            legacyBotFences: fences,
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          code: WATCHER_STORE_ERROR_CODES.botFenceMismatch,
          details: { stage: refusedAt },
        },
      });
      verifier.dispose();
      expect(fenced).toEqual(
        refusedAt === 'canonical' ? [fences] : [fences, fences],
      );
      const after = await stored();
      for (const file of kept) expect(after[file]).toEqual(before[file]);
      expect(await seen()).toEqual(after);
    },
  );

  it('reads its own save back without receiving the files again, and sees every later change', async () => {
    const next = { legacy: [row('run', 'a')], canonical: [row('chat', 'a')] };
    await (
      await saver()
    )(next);
    daemon.receivedBytes = 0;
    expect(await seen()).toEqual(next);
    expect(daemon.receivedBytes).toBeLessThan(1_000);
    await changeOnDisk('canonical', 'later');
    await changeOnDisk('legacy', 'later');
    expect(await seen()).toEqual(await stored());
  });

  const next = { legacy: [row('a')], canonical: [row('b')] };
  const loseReply = (name: string): void => {
    if (name === WATCHER_STORE_COMMIT_OPERATION)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'never' },
      });
  };
  it.each<[string, () => Promise<void>]>([
    [
      'was refused',
      async (): Promise<void> => {
        const save = await saver();
        await changeOnDisk('legacy', 'first');
        await save(next);
      },
    ],
    [
      'landed but lost its reply',
      async (): Promise<void> => {
        const save = await saver();
        daemon.onReply = loseReply;
        await save(next);
      },
    ],
    [
      'sent only what changed and lost its reply',
      async (): Promise<void> => {
        const save = await saver();
        daemon.onReply = loseReply;
        await save(({ legacy, canonical }) => ({
          legacy: legacy.slice(1),
          canonical,
        }));
      },
    ],
    [
      'was stopped after it landed',
      async (): Promise<void> => {
        const save = await saver();
        const stop = new AbortController();
        daemon.onReply = (): void => stop.abort();
        await save(next, {}, stop.signal);
      },
    ],
  ])(
    'reads what is on disk after a save that %s, also from a restarted core-daemon',
    async (_, attempt) => {
      await expect(attempt()).rejects.toMatchObject({});
      daemon.onReply = quiet;
      expect(await seen()).toEqual(await stored());
      await changeOnDisk('legacy', 'while it was away');
      start();
      expect(await seen()).toEqual(await stored());
    },
  );

  it.each([
    { outcome: 'finished', failingRename: 0 },
    { outcome: 'could not finish', failingRename: 3 },
  ])(
    'reads the rows core-daemon kept when it $outcome a two-step save',
    async ({ failingRename }) => {
      let renames = 0;
      start('that is current', {
        rename: async (from, to) => {
          renames += 1;
          if (renames === failingRename) throw new Error('disk full');
          await rename(from, to);
        },
      });
      const staged = {
        id: 'chat',
        chatWatcherBatch: { state: 'staged', batchId: 'b' },
      };
      const save = await saver();
      await save(
        {
          legacy: [{ id: 'run', chatWatcherBatchId: 'b' }],
          canonical: [staged],
        },
        { promotedCanonicalRows: [{ id: 'chat' }] },
      );
      const { canonical } = await stored();
      expect(canonical).toEqual(failingRename ? [staged] : [{ id: 'chat' }]);
      expect(await seen()).toEqual(await stored());
    },
  );

  it('gives a read that starts after a save the saved rows, even while an older read is still open', async () => {
    const save = await saver();
    await changeOnDisk('canonical', 'unread');
    const { reached, release } = holdNextRead();
    const older = seen();
    await reached;
    await save(
      { legacy: [row('one', 'saved')], canonical: [] },
      { canonicalRows: undefined, expectedCanonicalRevision: undefined },
    );
    const newer = seen();
    release();
    expect((await older).legacy).toHaveLength(3);
    expect(await newer).toEqual(await stored());
    expect((await newer).legacy).toEqual([row('one', 'saved')]);
  });

  it('lets later reads and saves pass a read that gets no answer, and keeps what they saved when it answers late', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const { reached, release } = holdNextRead();
    const stuck = seen();
    await reached;
    daemon.requests = 0;
    const stop = new AbortController();
    const stopped = seen(stop.signal);
    const save = saver();
    jest.advanceTimersByTime(CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs - 1);
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.requests).toBe(0);
    jest.advanceTimersByTime(1);
    const saved = {
      legacy: [row('one', 'saved')],
      canonical: [row('chat', 'saved')],
    };
    await (
      await save
    )(saved);
    expect(await seen()).toEqual(saved);
    release();
    expect((await stuck).legacy).toHaveLength(3);
    daemon.receivedBytes = 0;
    expect(await seen()).toEqual(saved);
    expect(daemon.receivedBytes).toBeLessThan(1_000);
    expect(await stored()).toEqual(saved);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('answers readers that start together with one request, and one that stops takes nothing from the others', async () => {
    await changeOnDisk('legacy', 'shared');
    await changeOnDisk('canonical', 'shared');
    const now = await stored();
    daemon.requests = 0;
    const stop = new AbortController();
    const readers = [seen(stop.signal), seen(), seen()];
    stop.abort();
    const [stopped, ...others] = await Promise.allSettled(readers);
    expect(stopped).toMatchObject({
      status: 'rejected',
      reason: { name: 'AbortError' },
    });
    expect(others).toEqual([
      { status: 'fulfilled', value: now },
      { status: 'fulfilled', value: now },
    ]);
    expect(daemon.requests).toBe(1);

    const last = new AbortController();
    const alone = seen(last.signal);
    last.abort();
    await expect(alone).rejects.toMatchObject({ name: 'AbortError' });
    expect(await seen()).toEqual(now);
  });

  it("keeps one reader's edits out of what the next one gets", async () => {
    const before = await stored();
    const read = await readWatcherStore('both');
    const [first] = read.canonical?.rows ?? [];
    expect(first).toEqual(row('chat'));
    for (const edit of [
      (): void => void Object.assign(Object(first), { state: 'edited' }),
      (): void => void read.canonical?.rows.pop(),
    ])
      try {
        edit();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
      }
    expect(await seen()).toEqual(before);
  });
});

describe('The app saves the runs it watches', () => {
  const at = '2026-12-28T10:00:00.000Z';
  const htmlUrl = 'https://github.com/a/b/actions/runs/1';
  const job = (
    status: GitHubWorkflowJobSnapshot['status'],
  ): GitHubWorkflowJobSnapshot => ({
    jobId: '1',
    name: 'test',
    status,
    conclusion: null,
    htmlUrl,
    createdAt: at,
    startedAt: at,
    observedAt: at,
  });
  const watched = (
    id: string,
    runId: string,
    notifyOn: Record<string, string[]>,
    status: GitHubWorkflowJobSnapshot['status'] = 'queued',
  ): Record<string, unknown> => ({
    version: 1,
    id,
    trigger: 'github_workflow_runs_changed',
    status: 'active',
    label: id,
    target: {
      kind: 'github_workflow_runs',
      items: [{ kind: 'workflow_run', repository: 'a/b', runId }],
      notifyOn: { statuses: [], conclusions: ['failure'], ...notifyOn },
      display: { repositories: ['a/b'], sample: [] },
    },
    destination: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
    createdAt: at,
    updatedAt: at,
    dedupeKey: id,
    runtimeState: {
      kind: 'github_workflow_runs',
      items: [
        {
          key: `a/b/${runId}/`,
          runAttempt: 1,
          last: {
            state: { kind: 'intermediate', status: 'in_progress' },
            runAttempt: 1,
            htmlUrl,
            observedAt: at,
          },
          jobs: [job(status)],
          definition: { sha: 'a'.repeat(40), observedAt: at, jobs: [] },
        },
      ],
    },
  });

  it('writes every new state, keeps the other watchers, and updates one that an older app saved', async () => {
    const root = getDataDir();
    await mkdir(root, { recursive: true });
    const kept = { kind: 'saved by a newer app', id: 'kept' };
    const jobConclusions: string[] = [];
    for (const [file, watchers] of [
      [
        'legacy',
        [watched('new', '1', { jobConclusions }), watched('old', '2', {})],
      ],
      ['canonical', [kept]],
    ] as const)
      await writeFile(
        join(root, FILES[file]),
        JSON.stringify({ version: 1, updatedAt: at, watchers }),
      );
    mockWire = startDaemon(root, 'that is current', {}).wire;
    const service = getAppAdvisorWatcherService();
    for (const status of ['in_progress', 'queued', 'in_progress'] as const) {
      const [run] = await service.listGitHubWorkflowSubscriptions();
      if (!run) throw new Error('The run is not watched.');
      await service.applyGitHubWorkflowObservation({
        observations: [
          {
            kind: 'snapshot',
            subscriberIds: ['new'],
            repository: run.repository,
            runId: run.runId,
            snapshot: run.last,
            jobs: [job(status)],
          },
        ],
      });
      expect(await rowsOnDisk(root, 'legacy')).toMatchObject([
        { id: 'new', runtimeState: { items: [{ jobs: [{ status }] }] } },
        { id: 'old', target: { notifyOn: { jobConclusions } } },
      ]);
      expect(await rowsOnDisk(root, 'canonical')).toEqual([kept]);
      expect(await service.listGitHubWorkflowSubscriptions()).toMatchObject([
        { watcherId: 'new', jobs: [{ status }] },
        { watcherId: 'old', jobs: [{ status: 'queued' }] },
      ]);
    }
  });
});
