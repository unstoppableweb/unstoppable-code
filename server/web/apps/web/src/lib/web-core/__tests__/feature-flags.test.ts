// core.featureFlag.* on the web core (CAN-4181 F4). Only the LaunchDarkly
// server SDK is faked: the web core gates, the handlers, the flag context
// builder and the server flag reads all run for real.
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import {
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  FeatureFlagEventSchema,
  FeatureFlagQueryErrorSchema,
  FeatureFlagSnapshotGetResultSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  CLIENT_FEATURE_FLAGS,
  CORE_FEATURE_FLAG_KEYS,
} from '@canopy/protocol/feature-flags';
import {
  closeWebCoreConnection,
  type WebCoreSession,
} from '@/lib/web-core/connections';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import {
  closeLaunchDarklyServerClient,
  variation,
} from '@/lib/feature-flags/server';
import { servedWebCoreOperation } from '@/lib/web-core/in-process';
import {
  openWebCoreSubscription,
  pumpWebCoreSubscriptions,
  unsubscribeWebCoreSubscription,
} from '@/lib/web-core/streams';
import {
  WEB_CORE_HANDLERS,
  webCoreGrants,
  webCoreManifestOperations,
} from '@/lib/web-core/manifest';
import type {
  WebCoreStreamFrame,
  WebCoreStreamSource,
  WebCoreStreamStart,
} from '@/lib/web-core/operations';
import { outcome, webCoreTestSession as baseTestSession } from './outcome';

/**
 * A session as the request resolves it from the user row the database mock
 * serves: ACTIVE, as that row reads, so its flag context and fingerprint match
 * a reload.
 */
function webCoreTestSession(userId: number): WebCoreSession {
  const session = baseTestSession(userId);
  return { ...session, user: { ...session.user, status: 'ACTIVE' } };
}

/** `session` on team-1, with the organization the team belongs to. */
const onTeam = (session: WebCoreSession): WebCoreSession => ({
  ...session,
  user: {
    ...session.user,
    organizationExternalIds: ['org-7'],
    organizationTeamExternalIds: ['team-1'],
  },
});

interface Detail {
  readonly value: unknown;
  readonly reason: { readonly kind: string };
}

/**
 * The shared server client as the SDK behaves: it evaluates in memory, and
 * its stream announces a changed flag by key only, never with a value.
 */
class FakeLaunchDarkly extends EventEmitter {
  /** Each context key's targeted values; any other flag serves the fallback. */
  readonly targeted = new Map<string, Record<string, unknown>>();
  /** Each team's targeted values, below a context's own. */
  readonly teams = new Map<string, Record<string, unknown>>();
  /** Flags deleted from this cache: evaluated as FLAG_NOT_FOUND. */
  readonly deleted = new Set<string>();
  readonly contexts: unknown[] = [];
  evaluations = 0;
  failure: Error | null = null;
  /** The client fails to start, as when LaunchDarkly is unreachable. */
  initFails = false;
  /** Evaluations wait on it while set, as a slow evaluation would. */
  held: Promise<void> | null = null;
  /** Evaluations waiting on `held` now. */
  waiting = 0;

  async waitForInitialization(): Promise<this> {
    if (this.initFails) throw new Error('LaunchDarkly did not initialize.');
    return this;
  }

  async variation(key: string, context: unknown, fallback: unknown) {
    return (await this.variationDetail(key, context, fallback)).value;
  }

  async variationDetail(
    key: string,
    context: unknown,
    fallback: unknown,
  ): Promise<Detail> {
    const pod = mockPods.getStore();
    if (pod && pod !== this) return pod.variationDetail(key, context, fallback);
    this.waiting += 1;
    await this.held;
    this.waiting -= 1;
    this.evaluations += 1;
    this.contexts.push(context);
    if (this.failure) throw this.failure;
    if (this.deleted.has(key))
      return { value: fallback, reason: { kind: 'ERROR' } };
    const target = Reflect.get(Object(context), 'key');
    const teamIds: unknown = Reflect.get(Object(context), 'teamIds');
    const values = {
      ...(Array.isArray(teamIds) ? teamIds : []).reduce(
        (merged, team) => ({ ...merged, ...this.teams.get(String(team)) }),
        {},
      ),
      ...this.targeted.get(String(target)),
    };
    return Object.hasOwn(values, key)
      ? { value: values[key], reason: { kind: 'RULE_MATCH' } }
      : { value: fallback, reason: { kind: 'FALLTHROUGH' } };
  }

  // Listeners attach to the pod the push stream runs on, if any.
  override on(event: string | symbol, listener: (...args: unknown[]) => void) {
    const pod = mockPods.getStore();
    if (pod && pod !== this) pod.on(event, listener);
    else super.on(event, listener);
    return this;
  }

  override off(event: string | symbol, listener: (...args: unknown[]) => void) {
    const pod = mockPods.getStore();
    if (pod && pod !== this) pod.off(event, listener);
    else super.off(event, listener);
    return this;
  }

  closed = false;

  close(): void {
    this.closed = true;
  }

  /** A targeting change for one context, announced to every listener. */
  target(contextKey: string, values: Record<string, unknown>): void {
    this.targeted.set(contextKey, {
      ...this.targeted.get(contextKey),
      ...values,
    });
    for (const key of Object.keys(values)) this.emit('update', { key });
  }
}

/**
 * The pod a push stream runs on, each with its own LaunchDarkly cache, as
 * the shared client is one per process; none is the shared client itself.
 */
const mockPods = new AsyncLocalStorage<FakeLaunchDarkly>();

const mockClient = new FakeLaunchDarkly();
jest.mock('@launchdarkly/node-server-sdk', () => ({
  init: () => mockClient,
  basicLogger: () => ({}),
}));
/** The subscription rows a connection records, as openWebCoreSubscription writes them. */
interface MockRow {
  readonly id: number;
  readonly externalId: string;
  readonly connectionId: number;
  readonly method: string;
  params: unknown;
  readonly resumeEpoch: string;
  resumeSequence: bigint;
  readonly maxInFlight: number;
  readonly firstItem: unknown;
  endFrame: unknown;
  endedAt: Date | null;
}
const mockRows: MockRow[] = [];
let mockCreated = 0;
/** The rows each open's transaction locked, as `[table, id]`. */
const mockLocked: [string, unknown][] = [];
/** Users the database no longer has. */
const mockGoneUsers = new Set<number>();
const mockInactiveUsers = new Set<number>();
/** How many times a user row was read. */
let mockUserLoads = 0;
/** Each user's teams in the database now; none when unset. */
const mockTeams = new Map<number, string[]>();
/** Each user's role in the database now; 'user' when unset. */
const mockRoles = new Map<number, string>();
/** Each connection's external id, for a close: its subscriptions cascade. */
const mockConnections = new Map<string, number>();
const mockScopeOf = (params: unknown): string =>
  JSON.stringify(Reflect.get(Object(params), 'scope'));
// The sessions carry their organization projection, so building a flag
// context reads no database; the subscription table is kept in memory, and
// each user's row reads as it is now: a personal organization and its teams.
jest.mock('@/lib/prisma', () => {
  const prisma = {
    // Opens run one at a time here, so a transaction is its callback; a
    // pump's end batches its writes.
    $transaction: async (
      run: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[],
    ) => {
      if (Array.isArray(run)) return Promise.all(run);
      // A failed transaction rolls back the writes made through it, as
      // Postgres does; a write through the root client stays.
      const created: MockRow[] = [];
      const deleted: MockRow[] = [];
      const rows = prisma.webCoreSubscription;
      const tx = {
        ...prisma,
        webCoreSubscription: {
          ...rows,
          create: async (args: Parameters<typeof rows.create>[0]) => {
            const answer = await rows.create(args);
            created.push(...mockRows.slice(-1));
            return answer;
          },
          deleteMany: async (args: Parameters<typeof rows.deleteMany>[0]) => {
            const before = [...mockRows];
            const answer = await rows.deleteMany(args);
            deleted.push(...before.filter((row) => !mockRows.includes(row)));
            return answer;
          },
        },
      };
      try {
        return await run(tx);
      } catch (error) {
        const kept = mockRows.filter((row) => !created.includes(row));
        mockRows.splice(
          0,
          mockRows.length,
          ...[...kept, ...deleted].sort((left, right) => left.id - right.id),
        );
        throw error;
      }
    },
    $queryRaw: async (query: unknown, ...values: unknown[]) => {
      const text = Array.isArray(query) ? query.join('?') : '';
      const table = /FROM\s+"?(\w+)"?[\s\S]*FOR UPDATE/.exec(text)?.[1];
      if (table) mockLocked.push([table, values[0]]);
      return [];
    },
    // A wake, or a pump's take of its row: the conditional UPDATE sets
    // `pump` only on an open row no pump holds yet; one synchronous step
    // here, as the one statement is in Postgres.
    $executeRaw: async (query: unknown, ...values: unknown[]) => {
      // A tagged template arrives as its strings, Prisma.sql as an object.
      const text = Array.isArray(query)
        ? query.join('')
        : String(Reflect.get(Object(query), 'sql') ?? '');
      if (!text.includes('jsonb_set')) return 1;
      const [pump, id] = values;
      const row = mockRows.find(
        (entry) =>
          entry.id === id &&
          (!text.includes('"ended_at" IS NULL') || entry.endedAt === null) &&
          (!text.includes(`"params" -> 'pump' IS NULL`) ||
            Reflect.get(Object(entry.params), 'pump') === undefined),
      );
      if (!row) return 0;
      row.params = { ...Object(row.params), pump };
      return 1;
    },
    user: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        (mockUserLoads += 1) && mockGoneUsers.has(where.id)
          ? null
          : {
              id: where.id,
              externalId: `u-${String(where.id)}`,
              name: 'Test user',
              email: 'user@example.com',
              emailVerified: true,
              image: null,
              role: mockRoles.get(where.id) ?? 'user',
              status: mockInactiveUsers.has(where.id) ? 'PENDING' : 'ACTIVE',
              twoFactorEnabled: false,
              isAnonymous: false,
              isServiceAccount: false,
              inviteLimit: 0,
              createdAt: new Date(0),
              updatedAt: new Date(0),
              organizationUsers: [
                {
                  organizationId: 100 + where.id,
                  organization: {
                    externalId: `personal-${String(where.id)}`,
                    personalOwnerUserId: where.id,
                  },
                },
                // A team counts only with its organization's membership.
                ...(mockTeams.has(where.id)
                  ? [
                      {
                        organizationId: 7,
                        organization: {
                          externalId: 'org-7',
                          personalOwnerUserId: null,
                        },
                      },
                    ]
                  : []),
              ],
              organizationTeamUsers: (mockTeams.get(where.id) ?? []).map(
                (team, index) => ({
                  organizationTeamId: index + 1,
                  organizationTeam: { externalId: team, organizationId: 7 },
                }),
              ),
            },
    },
    // A close deletes the connection row; its subscriptions go with it, as
    // the schema's onDelete: Cascade deletes them.
    webCoreConnection: {
      deleteMany: async ({ where }: { where: { externalId: string } }) => {
        const id = mockConnections.get(where.externalId);
        if (id === undefined) return { count: 0 };
        mockConnections.delete(where.externalId);
        const kept = mockRows.filter((row) => row.connectionId !== id);
        mockRows.splice(0, mockRows.length, ...kept);
        return { count: 1 };
      },
    },
    webCoreSubscription: {
      // A pump's end: it ends an open row and stores its first end frame.
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: number; endedAt?: null; endFrame?: unknown };
        data: Partial<Pick<MockRow, 'endedAt' | 'endFrame'>>;
      }) => {
        const rows = mockRows.filter(
          (row) =>
            row.id === where.id &&
            (!('endedAt' in where) || row.endedAt === null) &&
            (!('endFrame' in where) || row.endFrame === null),
        );
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      // A push stream's sync: the connection's rows (every case's are open).
      findMany: async ({ where }: { where: { connectionId: number } }) =>
        mockRows.filter((row) => row.connectionId === where.connectionId),
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockRows.find((row) => row.id === where.id) ?? null,
      // The ended-row cleanup (connection, method, ended and scope) or an
      // unsubscribe (connection and handle).
      deleteMany: async ({
        where,
      }: {
        where: {
          connectionId: number;
          externalId?: string;
          method?: string;
          endedAt?: { not: null };
          params?: { path: ['scope']; equals: unknown };
        };
      }) => {
        const gone = mockRows.filter(
          (row) =>
            row.connectionId === where.connectionId &&
            (where.externalId === undefined ||
              row.externalId === where.externalId) &&
            (where.method === undefined || row.method === where.method) &&
            (where.endedAt === undefined || row.endedAt !== null) &&
            (where.params === undefined ||
              mockScopeOf(row.params) === JSON.stringify(where.params.equals)),
        );
        for (const row of gone) mockRows.splice(mockRows.indexOf(row), 1);
        return { count: gone.length };
      },
      create: async ({
        data,
      }: {
        data: Omit<MockRow, 'id' | 'externalId' | 'endFrame' | 'endedAt'>;
      }) => {
        mockCreated += 1;
        const row: MockRow = {
          ...data,
          id: mockCreated,
          // A UUID, as the column is, so the real unsubscribe accepts it.
          externalId: `00000000-0000-4000-8000-${String(mockCreated).padStart(12, '0')}`,
          endFrame: null,
          endedAt: null,
        };
        mockRows.push(row);
        return { externalId: row.externalId };
      },
    },
  };
  return { prisma };
});
// The in-process gate's module graph loads the auth server, which no case uses.
jest.mock('@/lib/auth', () => ({}));

const SNAPSHOT = 'core.featureFlag.snapshot.get';
const EVENTS = 'core.featureFlag.events';
const READ = 'core.featureFlag.read';
const EVALUATOR_ERROR = 'The feature flag evaluator reported an error.';
const FLAGS = Object.values(CLIENT_FEATURE_FLAGS);
const [CORE, OTHER_CORE] = FLAGS.filter(
  (flag) =>
    flag.ownership !== 'interface' &&
    typeof flag.launchDarklyEnabledUnavailableValue === 'boolean',
);
const INTERFACE = FLAGS.find((flag) => flag.ownership === 'interface');
if (!CORE || !OTHER_CORE || !INTERFACE)
  throw new Error(
    'The registry needs two boolean core flags and one interface flag.',
  );
const READY = { status: 'ready', initialized: true, error: null };

type Item = Extract<WebCoreStreamFrame, { kind: 'item' }>;

async function snapshot(session: WebCoreSession, params: unknown = {}) {
  const operation = await servedWebCoreOperation(session, SNAPSHOT);
  return FeatureFlagSnapshotGetResultSchema.parse(
    await operation.handle({ session, params }),
  );
}

const CONNECTION = { id: 1, externalId: 'connection-1' };
/** CONNECTION's id as a client closes it, a UUID as the route requires. */
const CLOSING_CONNECTION = '00000000-0000-4000-8000-00000000c105';

/** Opens a stream on CONNECTION, recording its subscription row. */
async function open(session: WebCoreSession, params: unknown = {}) {
  const operation = await servedWebCoreOperation(session, EVENTS);
  const starts: (WebCoreStreamStart & { readonly params: unknown })[] = [];
  const answer = operation.handle({
    session,
    params,
    connection: {
      ...CONNECTION,
      subscribe: async (start) => {
        starts.push(start);
        return openWebCoreSubscription(CONNECTION, start);
      },
    },
  });
  return { operation, starts, answer };
}

/** Opens a stream as a connection does, then pulls its frames one by one. */
async function subscribe(session: WebCoreSession, params: unknown = {}) {
  const { operation, starts, answer } = await open(session, params);
  const opened = await answer;
  const start = starts[0];
  const row = mockRows.at(-1);
  const { stream } = operation;
  if (!start || !row || !stream) throw new Error('The stream did not open.');
  /** One pump pass: the frames after `from`, as the push stream reads them. */
  const pass = (from = start.from) => {
    const controller = new AbortController();
    const frames = stream
      .frames({
        session,
        // The pump resumes with the row's params, as stored.
        params: row.params,
        from,
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();
    /**
     * The next frame the pump would send: a claim runs as it does (a pass
     * here always has room), sending nothing on a skip, and closing the pass
     * on null or a refusal, as the pump's loop then does.
     */
    const next = async (): Promise<IteratorResult<WebCoreStreamFrame>> => {
      for (;;) {
        const frame = await frames.next();
        if (frame.done || frame.value.kind !== 'claim') return frame;
        const claimed = await frame.value.claim(row.id).catch(async (error) => {
          await frames.return?.();
          throw error;
        });
        if (claimed === null) {
          await frames.return?.();
          return { done: true, value: undefined };
        }
        if (claimed !== 'skip') return { done: false, value: claimed };
      }
    };
    const take = async (): Promise<Item> => {
      const frame = await next();
      if (frame.done || frame.value.kind !== 'item')
        throw new Error('The stream ended.');
      return frame.value;
    };
    return {
      next,
      take,
      /** The end frame's error, which must come before any item. */
      endError: async (): Promise<CanopyErrorPayload | null> => {
        const next = await frames.next();
        if (next.done || next.value.kind !== 'end')
          throw new Error('The stream did not end.');
        return next.value.error;
      },
      abort: () => controller.abort(),
      throw: (error: Error) => frames.throw?.(error),
      close: async () => {
        controller.abort();
        await frames.return?.();
      },
    };
  };
  return { opened, start, row, ...pass(), resume: pass };
}

/** Opens a stream, then ends it as a rollover after the ack does. */
async function endedRow(session: WebCoreSession, params: unknown) {
  const stream = await subscribe(session, params);
  const first = await stream.take();
  await stream.close();
  const rolled = stream.resume(first.cursor);
  await rolled.endError();
  await rolled.close();
  // The pump records the end on the row.
  stream.row.endedAt = new Date();
  return stream.row;
}

/** Whether `promise` settles within a few event loop turns. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 50; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

const event = (item: Item) => FeatureFlagEventSchema.parse(item.item);

/** A few event loop turns, for push streams to settle. */
const idle = () => settles(new Promise(() => {}));

/** One notification a push stream wrote. */
interface Written {
  readonly method: string;
  readonly params: { readonly cursor: { readonly sequence: number } };
}

/**
 * A push stream of CONNECTION for `session` (as its GET captured it), pumping
 * the connection's subscriptions and writing each notification to `written`.
 */
function pushStream(
  session: WebCoreSession,
  stream: WebCoreStreamSource | undefined,
  written: Written[],
  pod?: FakeLaunchDarkly,
) {
  const on = <T>(run: () => T): T => (pod ? mockPods.run(pod, run) : run());
  const controller = new AbortController();
  const { wake } = on(() =>
    pumpWebCoreSubscriptions({
      connection: CONNECTION,
      session,
      streamOf: () => stream,
      write: (text) => written.push(JSON.parse(text.slice('data: '.length))),
      signal: controller.signal,
    }),
  );
  on(wake);
  return { wake: () => on(wake), stop: () => controller.abort() };
}

/** The item payloads `written` carries, in order. */
const itemsOf = (written: readonly Written[]) =>
  written
    .filter(({ method }) => method === `${EVENTS}.item`)
    .map(({ params }) =>
      FeatureFlagEventSchema.parse(Reflect.get(params, 'item')),
    );

const saved = {
  sdkKey: process.env.LAUNCHDARKLY_SDK_KEY,
  realtime: process.env.CANOPY_REALTIME_STREAM_ENABLED,
};
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeAll(() => {
  // A placeholder: the fake SDK never connects anywhere.
  process.env.LAUNCHDARKLY_SDK_KEY = 'fake-sdk-key';
  process.env.CANOPY_REALTIME_STREAM_ENABLED = 'true';
});

beforeEach(() => {
  // Only timers are faked: the event loop turns `settles` counts stay real.
  jest.useFakeTimers({
    doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
  });
  mockClient.targeted.clear();
  mockClient.teams.clear();
  mockClient.deleted.clear();
  mockGoneUsers.clear();
  mockInactiveUsers.clear();
  mockTeams.clear();
  mockRoles.clear();
  mockConnections.clear();
  mockClient.contexts.length = 0;
  mockClient.failure = null;
  mockClient.initFails = false;
  mockClient.held = null;
  mockRows.length = 0;
  mockLocked.length = 0;
});

afterEach(() => {
  // Every stream a case opens is closed, so none keeps listening or waiting.
  expect(mockClient.listenerCount('update')).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

afterAll(async () => {
  mockClient.removeAllListeners();
  await closeLaunchDarklyServerClient();
  restore('LAUNCHDARKLY_SDK_KEY', saved.sdkKey);
  restore('CANOPY_REALTIME_STREAM_ENABLED', saved.realtime);
});

describe('core.featureFlag on the web core (CAN-4181 F4)', () => {
  it('serves both operations behind core.featureFlag.read, refused before any evaluation without it', async () => {
    const user = webCoreTestSession(1);
    const before = mockClient.evaluations;
    for (const method of [SNAPSHOT, EVENTS])
      expect(WEB_CORE_HANDLERS[method]?.definition.requiredGrants).toEqual([
        READ,
      ]);
    const grants = webCoreGrants(user.principalId, user.auth);
    expect(grants.has(READ)).toBe(true);
    expect(
      webCoreManifestOperations(grants, new Set(), false)
        .filter((operation) => operation.name.startsWith('core.featureFlag.'))
        .map((operation) => operation.name),
    ).toEqual([EVENTS, SNAPSHOT]);

    // A principal that is not a signed-in user holds no grants.
    const guest = { ...user, principalId: 'guest:g-1' };
    for (const method of [SNAPSHOT, EVENTS])
      expect(await outcome(servedWebCoreOperation(guest, method))).toEqual({
        ok: false,
        error: expect.objectContaining({ kind: 'permission_denied' }),
      });
    expect(mockClient.evaluations).toBe(before);
  });

  it('answers exactly the core and both flags with the values server gates read, and refuses any client value', async () => {
    const session = webCoreTestSession(1);
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
      [INTERFACE.key]: 'on',
    });
    const result = await snapshot(session);
    expect(Object.keys(result.flags).sort()).toEqual(
      [...CORE_FEATURE_FLAG_KEYS].sort(),
    );
    expect(result.flags[CORE.key]).toBe(
      !CORE.launchDarklyEnabledUnavailableValue,
    );
    const context = await buildBrowserUserFeatureFlagContext(session.user);
    for (const key of CORE_FEATURE_FLAG_KEYS)
      expect(result.flags[key]).toEqual(await variation(key, context));
    expect(result.provenance).toEqual(READY);
    expect(result.revision).toBe(0);

    // Keys narrow the core set; interface and unknown keys are left out.
    expect(
      (
        await snapshot(session, {
          keys: [CORE.key, INTERFACE.key, 'not-a-flag'],
        })
      ).flags,
    ).toEqual({ [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue });

    // No request can carry a value or provenance.
    for (const [method, params] of [
      [SNAPSHOT, { flags: { [CORE.key]: true } }],
      [SNAPSHOT, { keys: [CORE.key], values: { [CORE.key]: true } }],
      [EVENTS, { changed: { [CORE.key]: true } }],
      [EVENTS, { provenance: READY }],
    ] as const) {
      const operation = await servedWebCoreOperation(session, method);
      expect(await outcome(operation.handle({ session, params }))).toEqual({
        ok: false,
        error: expect.objectContaining({ kind: 'invalid_argument' }),
      });
    }
  });

  it('sends the current values first, then one event per core change, and nothing for other flags', async () => {
    const session = webCoreTestSession(1);
    const current = await snapshot(session);
    const stream = await subscribe(session);
    expect(stream.opened).toEqual({
      subscriptionId: stream.row.externalId,
      acceptedCursor: null,
    });
    const first = await stream.take();
    expect(first.cursor.sequence).toBe(1);
    expect(event(first)).toEqual({
      revision: 1,
      changed: current.flags,
      provenance: READY,
      evaluatedAt: expect.any(String),
    });

    const pending = stream.take();
    mockClient.target('u-1', { [INTERFACE.key]: 'on' });
    expect(await settles(pending)).toBe(false);
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    const changed = await pending;
    expect(changed.cursor).toEqual({
      daemonEpoch: first.cursor.daemonEpoch,
      sequence: 2,
    });
    expect(event(changed)).toMatchObject({
      revision: 2,
      changed: { [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue },
      provenance: READY,
    });
    mockClient.target('u-1', {
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    expect(event(await stream.take())).toMatchObject({
      revision: 3,
      changed: {
        [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
      },
    });
    await stream.close();
  });

  it('ends a stale or future cursor and refuses a foreign one at open with snapshotRequired', async () => {
    const session = webCoreTestSession(1);
    const stream = await subscribe(session);
    const first = await stream.take();
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    expect(event(await stream.take()).revision).toBe(2);
    await stream.close();

    const required = expect.objectContaining({
      kind: 'failed_precondition',
      code: 'core.featureFlag.snapshotRequired',
      details: { reason: 'SNAPSHOT_REQUIRED' },
      retry: { kind: 'after_refresh', resource: EVENTS },
    });
    // A reconnect after an acknowledged item, or a cursor ahead of it.
    for (const sequence of [1, 7]) {
      const resumed = stream.resume({
        daemonEpoch: first.cursor.daemonEpoch,
        sequence,
      });
      const error = await resumed.endError();
      expect(error).toEqual(required);
      expect(FeatureFlagQueryErrorSchema.safeParse(error).success).toBe(true);
      await resumed.close();
    }

    // Another stream's cursor is refused at open, before any row exists.
    const rows = mockRows.length;
    const refused = await open(session, { cursor: first.cursor });
    expect(await outcome(refused.answer)).toEqual({
      ok: false,
      error: required,
    });
    expect(mockRows).toHaveLength(rows);
    // The re-read then matches the current values.
    expect((await snapshot(session)).flags[CORE.key]).toBe(
      !CORE.launchDarklyEnabledUnavailableValue,
    );
  });

  it('listens for updates only while a stream is open: after a close, an abort or an error', async () => {
    const session = webCoreTestSession(1);
    expect(mockClient.listenerCount('update')).toBe(0);

    const closed = await subscribe(session);
    await closed.take();
    expect(mockClient.listenerCount('update')).toBe(1);
    await closed.close();
    expect(mockClient.listenerCount('update')).toBe(0);

    const aborted = await subscribe(session);
    await aborted.take();
    const waiting = aborted.next();
    aborted.abort();
    expect((await waiting).done).toBe(true);
    expect(mockClient.listenerCount('update')).toBe(0);

    const failed = await subscribe(session);
    await failed.take();
    await expect(
      failed.throw(new Error('The push stream failed.')),
    ).rejects.toThrow('The push stream failed.');
    expect(mockClient.listenerCount('update')).toBe(0);
  });

  it("never sends one user's flags to another user's stream", async () => {
    const alice = webCoreTestSession(1);
    const bob = webCoreTestSession(2);
    const aliceStream = await subscribe(alice);
    const bobStream = await subscribe(bob);
    await aliceStream.take();
    await bobStream.take();

    const aliceNext = aliceStream.take();
    mockClient.target('u-2', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    expect(event(await bobStream.take())).toMatchObject({
      revision: 2,
      changed: { [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue },
    });
    expect(await settles(aliceNext)).toBe(false);
    // Alice's next event is her own change alone, at her next revision.
    mockClient.target('u-1', {
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    expect(event(await aliceNext)).toMatchObject({
      revision: 2,
      changed: {
        [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
      },
    });
    await aliceStream.close();
    await bobStream.close();

    expect((await snapshot(alice)).flags[CORE.key]).toBe(
      CORE.launchDarklyEnabledUnavailableValue,
    );
    expect((await snapshot(bob)).flags[CORE.key]).toBe(
      !CORE.launchDarklyEnabledUnavailableValue,
    );
  });

  it("serves the fixed message, never the evaluator's own error text", async () => {
    const session = webCoreTestSession(1);
    const raw = 'connect failed for /Users/someone/.launchdarkly';
    const failed = {
      status: 'error',
      initialized: false,
      error: EVALUATOR_ERROR,
    };

    const stream = await subscribe(session);
    expect(event(await stream.take()).provenance).toEqual(READY);
    mockClient.failure = new Error(raw);
    const result = await snapshot(session);
    expect(result.provenance).toEqual(failed);
    mockClient.emit('update', { key: CORE.key });
    const item = await stream.take();
    expect(event(item).provenance).toEqual(failed);
    await stream.close();

    const opened = await subscribe(session);
    const first = await opened.take();
    expect(event(first).provenance).toEqual(failed);
    await opened.close();
    for (const served of [result, item, first, opened.start])
      expect(JSON.stringify(served)).not.toContain('/Users/someone');
  });

  it('ends the stream when a second pump overlaps the one feeding it, and no cursor ever names two payloads', async () => {
    const session = webCoreTestSession(1);
    const { operation, answer } = await open(session);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const first = pushStream(session, operation.stream, written);
    await idle();
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    // A second push stream of the connection pumps the same row.
    const second = pushStream(session, operation.stream, written);
    await idle();
    const ack = async (sequence: number) => {
      row.resumeSequence = BigInt(sequence);
      first.wake();
      second.wake();
      await idle();
    };
    await ack(1);
    mockClient.target('u-1', {
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    await ack(2);
    first.stop();
    second.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    const ends = written.filter(({ method }) => method === `${EVENTS}.end`);
    expect(ends.length).toBeGreaterThan(0);
    for (const { params } of ends)
      expect(Reflect.get(params, 'error')).toEqual(
        expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
      );
    /** Every distinct payload sent under each cursor, across both pumps. */
    const payloads = new Map<number, Set<string>>();
    for (const { method, params } of written)
      if (method === `${EVENTS}.item`)
        payloads.set(
          params.cursor.sequence,
          new Set([
            ...(payloads.get(params.cursor.sequence) ?? []),
            JSON.stringify(Reflect.get(params, 'item')),
          ]),
        );
    for (const [sequence, sent] of payloads)
      expect({ sequence, payloads: sent.size }).toEqual({
        sequence,
        payloads: 1,
      });
  });

  it('ends the stream with snapshotRequired when the push stream reconnects before the first ack', async () => {
    const session = webCoreTestSession(1);
    const { operation, answer } = await open(session);
    await answer;
    const dropped: Written[] = [];
    const before = pushStream(session, operation.stream, dropped);
    await idle();
    expect(itemsOf(dropped)).toHaveLength(1);
    // The push stream drops before the client acknowledges anything.
    before.stop();
    await idle();
    const written: Written[] = [];
    const after = pushStream(session, operation.stream, written);
    await idle();
    after.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    expect(written.map(({ method }) => method)).toEqual([`${EVENTS}.end`]);
    expect(Reflect.get(Object(written[0]?.params), 'error')).toEqual(
      expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
    );
  });

  it('ends the stream for the next push stream when a pump dies holding its subscription, and the unsubscribe of its handle frees the row', async () => {
    const session = webCoreTestSession(1);
    const { operation, answer } = await open(session);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    let release = (): void => {};
    mockClient.held = new Promise((resolve) => (release = resolve));
    const dying: Written[] = [];
    const before = pushStream(session, operation.stream, dying);
    await idle();
    // The push stream drops while its pump still evaluates the opening item.
    before.stop();
    await idle();
    release();
    mockClient.held = null;
    await idle();
    const written: Written[] = [];
    const after = pushStream(session, operation.stream, written);
    await idle();
    after.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    expect(itemsOf(dying)).toEqual([]);
    expect(written.map(({ method }) => method)).toEqual([`${EVENTS}.end`]);
    expect(Reflect.get(Object(written[0]?.params), 'error')).toEqual(
      expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
    );
    expect(row.endedAt).not.toBeNull();
    // The client, holding the end frame, unsubscribes the handle, which drops
    // the row, holder and all; a reopen then opens afresh.
    expect(
      await unsubscribeWebCoreSubscription(CONNECTION, row.externalId),
    ).toBe(true);
    const reopened = await subscribe(session);
    expect(mockRows).toEqual([reopened.row]);
    expect(reopened.row.params).toEqual({});
    expect((await reopened.take()).cursor.sequence).toBe(1);
    await reopened.close();
  });

  it('lets at most one pump write a stream while another pod lags without a version bump, and ends the overlap with snapshotRequired', async () => {
    mockTeams.set(1, ['team-1']);
    const session = onTeam(webCoreTestSession(1));
    const podA = new FakeLaunchDarkly();
    const podB = new FakeLaunchDarkly();
    const { operation, answer } = await mockPods.run(podA, () => open(session));
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    // Pod A pumps the stream alone and sends its opening item.
    const writtenA: Written[] = [];
    const a = pushStream(session, operation.stream, writtenA, podA);
    await idle();
    row.resumeSequence = BigInt(1);
    // A segment-like change (the team's targeting) reaches pod A alone and
    // bumps no flag version; pod A sends it.
    const flipped = !CORE.launchDarklyEnabledUnavailableValue;
    podA.teams.set('team-1', { [CORE.key]: flipped });
    podA.emit('update', { key: CORE.key });
    a.wake();
    await idle();
    const values = itemsOf(writtenA)
      .sort((left, right) => left.revision - right.revision)
      .map(({ changed }) => changed[CORE.key])
      .filter((value) => value !== undefined);
    expect(values.at(-1)).toBe(flipped);
    row.resumeSequence = BigInt(2);

    // Then pod B, whose cache still lags, reaches the stream: it writes no
    // item and ends it with snapshotRequired.
    const writtenB: Written[] = [];
    const b = pushStream(session, operation.stream, writtenB, podB);
    await idle();
    podB.emit('update', { key: OTHER_CORE.key });
    await idle();
    a.stop();
    b.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    expect(podA.listenerCount('update') + podB.listenerCount('update')).toBe(0);
    expect(itemsOf(writtenB)).toEqual([]);
    const ends = writtenB.filter(({ method }) => method === `${EVENTS}.end`);
    expect(ends).toHaveLength(1);
    expect(Reflect.get(Object(ends[0]?.params), 'error')).toEqual(
      expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
    );
    // Once the change is sent, no later revision carries the value it replaced.
    const sent = itemsOf(writtenA)
      .sort((left, right) => left.revision - right.revision)
      .map(({ changed }) => changed[CORE.key])
      .filter((value) => value !== undefined);
    const from = sent.indexOf(flipped);
    expect(from).toBeGreaterThanOrEqual(0);
    expect(sent.slice(from).filter((value) => value !== flipped)).toEqual([]);
  });

  it('moves a single pump on a lagging pod forward only, never back to a value it replaced', async () => {
    mockTeams.set(1, ['team-1']);
    const session = onTeam(webCoreTestSession(1));
    const podA = new FakeLaunchDarkly();
    const podB = new FakeLaunchDarkly();
    const flipped = !CORE.launchDarklyEnabledUnavailableValue;
    // The open's pod already has the team's change; the push stream's lags.
    podA.teams.set('team-1', { [CORE.key]: flipped });
    const { operation, answer } = await mockPods.run(podA, () => open(session));
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const b = pushStream(session, operation.stream, written, podB);
    await idle();
    const ack = async (sequence: number) => {
      row.resumeSequence = BigInt(sequence);
      b.wake();
      await idle();
    };
    await ack(1);
    podB.emit('update', { key: OTHER_CORE.key });
    await idle();
    // Pod B's cache catches up.
    podB.teams.set('team-1', { [CORE.key]: flipped });
    podB.emit('update', { key: CORE.key });
    await idle();
    await ack(2);
    await ack(3);
    b.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    const items = itemsOf(written);
    expect(items.map(({ revision }) => revision)).toEqual(
      items.map((_, index) => index + 1),
    );
    const values = items
      .map(({ changed }) => changed[CORE.key])
      .filter((value) => value !== undefined);
    expect(values.at(-1)).toBe(flipped);
    expect(values.slice(values.indexOf(flipped))).toEqual(
      values.slice(values.indexOf(flipped)).map(() => flipped),
    );
  });

  it('sends a served flag LaunchDarkly deleted as its unavailable default with error provenance, without stalling the stream', async () => {
    const session = webCoreTestSession(1);
    const flipped = !CORE.launchDarklyEnabledUnavailableValue;
    mockClient.target('u-1', { [CORE.key]: flipped });
    const stream = await subscribe(session);
    expect(event(await stream.take()).changed[CORE.key]).toBe(flipped);
    const next = stream.take();
    // The store drops the deleted flag, and the SDK announces its key.
    mockClient.deleted.add(CORE.key);
    mockClient.emit('update', { key: CORE.key });
    expect(await settles(next)).toBe(true);
    expect(event(await next)).toEqual({
      revision: 2,
      changed: { [CORE.key]: CORE.launchDarklyEnabledUnavailableValue },
      provenance: {
        status: 'error',
        initialized: true,
        error: EVALUATOR_ERROR,
      },
      evaluatedAt: expect.any(String),
    });
    await stream.close();
  });

  it("evaluates each change for the user's memberships now, not as the push stream captured them", async () => {
    const fresh = webCoreTestSession(1);
    // The push stream's GET captured the user while still on a team.
    const captured: WebCoreSession = {
      ...fresh,
      user: { ...fresh.user, organizationTeamExternalIds: ['team-1'] },
    };
    mockClient.teams.set('team-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    // The pump evaluates for the user as reloaded, never as captured.
    const { operation, answer } = await open(fresh);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const push = pushStream(captured, operation.stream, written);
    await idle();
    row.resumeSequence = BigInt(1);
    push.wake();
    await idle();
    mockClient.target('u-1', {
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    push.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    const [opening, change, ...rest] = itemsOf(written);
    expect(opening?.changed[CORE.key]).toBe(
      CORE.launchDarklyEnabledUnavailableValue,
    );
    // The team's flag never comes back with a later change.
    expect(change?.changed).toEqual({
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    expect(rest).toEqual([]);

    // A user who can no longer be loaded is refused as the gate refuses one.
    const gone = await subscribe(fresh);
    await gone.take();
    mockGoneUsers.add(1);
    mockClient.emit('update', { key: CORE.key });
    await expect(gone.take()).rejects.toMatchObject({
      payload: expect.objectContaining({ kind: 'permission_denied' }),
    });

    // So is one no longer active, as the desktop key gate refuses one.
    mockGoneUsers.clear();
    const inactive = await subscribe(fresh);
    await inactive.take();
    mockInactiveUsers.add(1);
    mockClient.emit('update', { key: CORE.key });
    await expect(inactive.take()).rejects.toMatchObject({
      payload: expect.objectContaining({ kind: 'permission_denied' }),
    });
  });

  it('sends nothing after the end frame when the row ends during an evaluation', async () => {
    const session = webCoreTestSession(1);
    const { operation, answer } = await open(session);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const pumping = pushStream(session, operation.stream, written);
    await idle();
    expect(itemsOf(written)).toHaveLength(1);
    row.resumeSequence = BigInt(1);
    pumping.wake();
    await idle();
    let release = (): void => {};
    mockClient.held = new Promise((resolve) => (release = resolve));
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    // The pump's evaluation of the change is held...
    expect(mockClient.waiting).toBeGreaterThan(0);
    // ...when another push stream of the connection reaches the row, can't
    // take it, and ends it; the evaluating push stream has no wake yet.
    const late = pushStream(session, operation.stream, written);
    await idle();
    expect(row.endedAt).not.toBeNull();
    release();
    mockClient.held = null;
    await idle();
    pumping.wake();
    await idle();
    pumping.stop();
    late.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    const end = written.findIndex(({ method }) => method === `${EVENTS}.end`);
    expect(end).toBeGreaterThan(-1);
    expect(written.slice(end).map(({ method }) => method)).toEqual([
      `${EVENTS}.end`,
      `${EVENTS}.end`,
    ]);
  });
  it('checks membership at send time, so a team left during the ack wait never reaches a delta', async () => {
    mockTeams.set(1, ['team-1']);
    const base = webCoreTestSession(1);
    const session = onTeam(base);
    const { operation, answer } = await open(session);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const push = pushStream(session, operation.stream, written);
    await idle();
    // The team is targeted while the opening item awaits its ack...
    mockClient.teams.set('team-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    mockClient.emit('update', { key: CORE.key });
    await idle();
    // ...and the user leaves the team before the ack frees room to send.
    mockTeams.delete(1);
    row.resumeSequence = BigInt(1);
    push.wake();
    await idle();
    push.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    expect(
      itemsOf(written).map(({ revision, changed }) => ({
        revision,
        team: changed[CORE.key],
      })),
    ).toEqual([
      { revision: 1, team: CORE.launchDarklyEnabledUnavailableValue },
    ]);
  });

  it('sends nothing for a change undone before there is room to send it, and numbers the next change on', async () => {
    const session = webCoreTestSession(1);
    const { operation, answer } = await open(session);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const written: Written[] = [];
    const push = pushStream(session, operation.stream, written);
    await idle();
    mockClient.target('u-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    mockClient.target('u-1', {
      [CORE.key]: CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    row.resumeSequence = BigInt(1);
    push.wake();
    await idle();
    // Nothing changed by send time: no item and no cursor.
    expect(written.map(({ params }) => params.cursor.sequence)).toEqual([1]);

    mockClient.target('u-1', {
      [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
    });
    await idle();
    push.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    expect(written.map(({ params }) => params.cursor.sequence)).toEqual([1, 2]);
    const [, change] = itemsOf(written);
    expect(change).toMatchObject({
      revision: 2,
      changed: {
        [OTHER_CORE.key]: !OTHER_CORE.launchDarklyEnabledUnavailableValue,
      },
    });
    // The row holds the pump that feeds it, never a payload.
    expect(row.params).toEqual({ pump: expect.any(String) });
  });

  it('ends the stream with snapshotRequired on a push rollover after the first ack, and the next snapshot reads membership now', async () => {
    mockTeams.set(1, ['team-1']);
    mockClient.teams.set('team-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    const base = webCoreTestSession(1);
    const teamed = onTeam(base);
    const { operation, answer } = await open(teamed);
    await answer;
    const [row] = mockRows;
    if (!row) throw new Error('The stream did not open.');
    const before: Written[] = [];
    const push = pushStream(teamed, operation.stream, before);
    await idle();
    expect(itemsOf(before)[0]?.changed[CORE.key]).toBe(
      !CORE.launchDarklyEnabledUnavailableValue,
    );
    row.resumeSequence = BigInt(1);
    push.wake();
    await idle();
    // The push stream reaches its lifetime; the user leaves the team.
    push.stop();
    await idle();
    mockTeams.delete(1);
    const after: Written[] = [];
    const reopened = pushStream(teamed, operation.stream, after);
    await idle();
    reopened.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    expect(after.map(({ method }) => method)).toEqual([`${EVENTS}.end`]);
    expect(Reflect.get(Object(after[0]?.params), 'error')).toEqual(
      expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
    );
    // The client re-reads the snapshot on a request of its own.
    expect((await snapshot(base)).flags[CORE.key]).toBe(
      CORE.launchDarklyEnabledUnavailableValue,
    );
  });

  it('evaluates the opening item when it is sent, for the membership the user has then', async () => {
    mockTeams.set(1, ['team-1']);
    mockClient.teams.set('team-1', {
      [CORE.key]: !CORE.launchDarklyEnabledUnavailableValue,
    });
    const session = onTeam(webCoreTestSession(1));
    const { operation, answer } = await open(session);
    await answer;
    // The user leaves the team after the subscribe, before any push sends.
    mockTeams.delete(1);
    const written: Written[] = [];
    const push = pushStream(session, operation.stream, written);
    await idle();
    push.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();

    expect(written.map(({ method }) => method)).toEqual([`${EVENTS}.item`]);
    expect(itemsOf(written).map(({ changed }) => changed[CORE.key])).toEqual([
      CORE.launchDarklyEnabledUnavailableValue,
    ]);
  });

  it('refuses a client-supplied scope and stores only the served keys', async () => {
    const session = webCoreTestSession(1);
    for (const params of [
      { scope: 'other' },
      { keys: [CORE.key], scope: {} },
    ]) {
      const spoofed = await open(session, params);
      expect(await outcome(spoofed.answer)).toEqual({
        ok: false,
        error: expect.objectContaining({ kind: 'invalid_argument' }),
      });
    }
    expect(mockRows).toHaveLength(0);

    const all = await subscribe(session);
    const narrowed = await subscribe(session, { keys: [CORE.key] });
    expect(all.row.params).toEqual({});
    expect(narrowed.row.params).toEqual({ keys: [CORE.key] });
    // The stored params parse as the frames read them.
    expect(event(await narrowed.take()).changed).toEqual({
      [CORE.key]: CORE.launchDarklyEnabledUnavailableValue,
    });
    await all.close();
    await narrowed.close();
  });

  it('stores only the served keys a stream opened with, deduplicated and sorted', async () => {
    const session = webCoreTestSession(1);
    const mixed = await subscribe(session, {
      keys: [
        OTHER_CORE.key,
        INTERFACE.key,
        CORE.key,
        'not-a-flag',
        OTHER_CORE.key,
      ],
      cursor: null,
    });
    expect(mixed.row.params).toEqual({
      keys: [CORE.key, OTHER_CORE.key].sort(),
    });
    const junk = await subscribe(session, {
      keys: Array.from({ length: 500 }, (_, index) => `junk-${String(index)}`),
    });
    expect(junk.row.params).toEqual({ keys: [] });
    // Its keys alone.
    expect(JSON.stringify(junk.row.params).length).toBeLessThan(64);
    // Omitted keys (every flag) stay distinct from an empty selection.
    const all = await subscribe(session);
    expect(all.row.params).toEqual({});
    // The pump reads what is stored.
    expect(Object.keys(event(await mixed.take()).changed).sort()).toEqual(
      [CORE.key, OTHER_CORE.key].sort(),
    );
    expect(event(await junk.take()).changed).toEqual({});
    for (const stream of [mixed, junk, all]) await stream.close();
  });

  it("keeps a rolled-over stream's ended row through a reopen, until its client unsubscribes it", async () => {
    const session = webCoreTestSession(1);
    const stream = await subscribe(session);
    const first = await stream.take();
    await stream.close();
    // A push stream rollover after the ack ends it, and the pump records the end.
    const rolled = stream.resume(first.cursor);
    expect(await rolled.endError()).toEqual(
      expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
    );
    await rolled.close();
    stream.row.endedAt = new Date();

    // A reopen deletes no ended row, so its end frame is still sent...
    const reopened = await subscribe(session);
    expect(mockRows).toEqual([stream.row, reopened.row]);
    // ...until the client, holding that frame, unsubscribes the handle.
    expect(
      await unsubscribeWebCoreSubscription(CONNECTION, stream.row.externalId),
    ).toBe(true);
    expect(mockRows).toEqual([reopened.row]);
    await reopened.take();
    await reopened.close();
  });

  it('keeps every ended row of any key set through a reopen', async () => {
    const session = webCoreTestSession(1);
    const other = await endedRow(session, { keys: [CORE.key] });
    const all = await endedRow(session, {});
    const reopened = await subscribe(session);
    // No key set's ended row is superseded, so every end is still sent.
    expect(mockRows).toEqual([other, all, reopened.row]);
    expect(all.endedAt).not.toBeNull();
    await reopened.close();
  });

  it('opens every stream a connection asks for, and an ended row stays until its client unsubscribes the handle', async () => {
    const session = webCoreTestSession(1);
    const attempt = async (params: unknown) =>
      outcome((await open(session, params)).answer);
    const narrowed = { keys: [CORE.key] };
    const answers = [];
    for (let count = 0; count < 20; count += 1)
      answers.push(await attempt(narrowed));
    // Val's 23 Nov decision: no per-connection bound here (CAN-7499).
    expect(answers.filter((answer) => answer.ok)).toHaveLength(20);
    expect(mockRows).toHaveLength(20);
    // No open counts the connection's rows under its lock.
    expect(mockLocked).toEqual([]);

    // An ended row stays through any reopen, its own key set's included,
    // until the client unsubscribes the ended handle once its end frame
    // arrives.
    const [ended] = mockRows;
    if (!ended) throw new Error('No stream opened.');
    ended.endedAt = new Date();
    for (const params of [{}, narrowed])
      expect((await attempt(params)).ok).toBe(true);
    expect(mockRows).toContain(ended);
    expect(
      await unsubscribeWebCoreSubscription(CONNECTION, ended.externalId),
    ).toBe(true);
    expect(mockRows).toHaveLength(21);
    expect(mockRows).not.toContain(ended);
  });

  it('accepts a ninth key set while eight ended rows wait to deliver their end frames, and closing the connection frees every row', async () => {
    const session = webCoreTestSession(1);
    const keys = [...CORE_FEATURE_FLAG_KEYS].slice(0, 8);
    expect(keys).toHaveLength(8);
    for (const key of keys) {
      await (
        await open(session, { keys: [key] })
      ).answer;
      const row = mockRows.at(-1);
      if (!row) throw new Error('The stream did not open.');
      row.endedAt = new Date();
    }
    const ended = [...mockRows];
    expect((await outcome((await open(session)).answer)).ok).toBe(true);
    expect(mockRows).toHaveLength(9);
    expect(mockRows.slice(0, 8)).toEqual(ended);
    // Closing the connection deletes its row, and with it every
    // subscription row, ended or open.
    mockConnections.set(CLOSING_CONNECTION, CONNECTION.id);
    expect(await closeWebCoreConnection(session, CLOSING_CONNECTION)).toBe(
      true,
    );
    expect(mockRows).toEqual([]);
  });

  it('still sends every ended handle its snapshotRequired end frame after a ninth open is accepted', async () => {
    const session = webCoreTestSession(1);
    const keys = [...CORE_FEATURE_FLAG_KEYS].slice(0, 8);
    let stream: WebCoreStreamSource | undefined;
    for (const key of keys) {
      const opened = await open(session, { keys: [key] });
      await opened.answer;
      stream = opened.operation.stream;
      const row = mockRows.at(-1);
      if (!row) throw new Error('The stream did not open.');
      // Its opening item was acknowledged.
      row.resumeSequence = BigInt(1);
    }
    // A push rollover resumes each past what it can replay, so each ends.
    const first: Written[] = [];
    const rolled = pushStream(session, stream, first);
    await idle();
    rolled.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    expect(
      first.filter(({ method }) => method === `${EVENTS}.end`),
    ).toHaveLength(8);
    expect(mockRows.every(({ endedAt }) => endedAt !== null)).toBe(true);

    // The ninth open is accepted, and no ended row gives way for it.
    expect((await outcome((await open(session)).answer)).ok).toBe(true);
    expect(mockRows).toHaveLength(9);
    // The client had not reconnected yet: the next push stream sends them all.
    const next: Written[] = [];
    const reconnected = pushStream(session, stream, next);
    await idle();
    reconnected.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    const ends = next.filter(({ method }) => method === `${EVENTS}.end`);
    expect(
      ends.map(({ params }) => Reflect.get(params, 'subscriptionId')),
    ).toEqual(
      first
        .filter(({ method }) => method === `${EVENTS}.end`)
        .map(({ params }) => Reflect.get(params, 'subscriptionId')),
    );
    for (const { params } of ends)
      expect(Reflect.get(params, 'error')).toEqual(
        expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
      );
  });

  it("still sends a sibling handle's undelivered end frame after the other handle on its key set reopens", async () => {
    const session = webCoreTestSession(1);
    const stream = WEB_CORE_HANDLERS[EVENTS]?.stream;
    // Two handles on one key set, each with its opening item acknowledged.
    for (let handle = 0; handle < 2; handle += 1) {
      await (
        await open(session)
      ).answer;
      const row = mockRows.at(-1);
      if (!row) throw new Error('The stream did not open.');
      row.resumeSequence = BigInt(1);
    }
    const [first, sibling] = mockRows;
    if (!first || !sibling) throw new Error('The streams did not open.');
    // A push rollover ends both, and each pump stores its end frame; only
    // the first handle's has reached the client yet.
    const rolled = pushStream(session, stream, []);
    await idle();
    rolled.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    expect(sibling.endedAt).not.toBeNull();
    // The client reopens the first handle's key set.
    await (
      await open(session)
    ).answer;
    const written: Written[] = [];
    const push = pushStream(session, stream, written);
    await idle();
    push.stop();
    await idle();
    await jest.runOnlyPendingTimersAsync();
    const replayed = written.find(
      ({ method, params }) =>
        method === `${EVENTS}.end` &&
        Reflect.get(params, 'subscriptionId') === sibling.externalId,
    );
    const { subscriptionId, ...fields } = Object(replayed?.params);
    expect(subscriptionId).toBe(sibling.externalId);
    // The frame the sibling handle gets is one its client accepts.
    const end =
      CORE_FEATURE_FLAG_STREAM_DEFINITIONS[EVENTS].end.safeParse(fields);
    expect(end.success).toBe(true);
    expect(end.data?.error).toEqual(
      expect.objectContaining({
        kind: 'failed_precondition',
        code: 'core.featureFlag.snapshotRequired',
        retry: { kind: 'after_refresh', resource: EVENTS },
      }),
    );
  });

  it('never refuses a client that unsubscribes each ended handle, across ten push rollovers', async () => {
    const session = webCoreTestSession(1);
    const unsubscribe = await servedWebCoreOperation(
      session,
      'core.events.unsubscribe',
    );
    const connection = {
      ...CONNECTION,
      subscribe: async (): Promise<string> => {
        throw new Error('An unsubscribe opens nothing.');
      },
    };
    for (let rollover = 0; rollover < 10; rollover += 1) {
      const stream = await subscribe(session);
      const first = await stream.take();
      await stream.close();
      // The rollover after the ack ends it, and the pump records the end...
      const rolled = stream.resume(first.cursor);
      expect(await rolled.endError()).toEqual(
        expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
      );
      await rolled.close();
      stream.row.endedAt = new Date();
      // ...then the client, holding its end frame, unsubscribes the handle.
      expect(
        await outcome(
          unsubscribe.handle({
            session,
            params: { subscriptionId: stream.row.externalId },
            connection,
          }),
        ),
      ).toEqual({ ok: true, result: { unsubscribed: true } });
    }
    expect(mockRows).toEqual([]);
  });

  it('ends and frees each handle a client refused locally, across ten refused opens', async () => {
    const session = webCoreTestSession(1);
    const unsubscribe = await servedWebCoreOperation(
      session,
      'core.events.unsubscribe',
    );
    const connection = {
      ...CONNECTION,
      subscribe: async (): Promise<string> => {
        throw new Error('An unsubscribe opens nothing.');
      },
    };
    for (let refused = 0; refused < 10; refused += 1) {
      // The open lands, then the client refuses the stream locally: it
      // never reads or acknowledges it.
      const { operation, answer } = await open(session);
      expect((await outcome(answer)).ok).toBe(true);
      const row = mockRows.at(-1);
      if (!row) throw new Error('The stream did not open.');
      const dropped = pushStream(session, operation.stream, []);
      await idle();
      dropped.stop();
      await idle();
      // The next push stream ends it, since its first pump holds it...
      const written: Written[] = [];
      const next = pushStream(session, operation.stream, written);
      await idle();
      next.stop();
      await idle();
      await jest.runOnlyPendingTimersAsync();
      const [end] = written.filter(({ method }) => method === `${EVENTS}.end`);
      expect(Reflect.get(Object(end?.params), 'subscriptionId')).toBe(
        row.externalId,
      );
      expect(Reflect.get(Object(end?.params), 'error')).toEqual(
        expect.objectContaining({ code: 'core.featureFlag.snapshotRequired' }),
      );
      // ...and the client's refused route, taking that end, unsubscribes it.
      expect(
        await outcome(
          unsubscribe.handle({
            session,
            params: { subscriptionId: row.externalId },
            connection,
          }),
        ),
      ).toEqual({ ok: true, result: { unsubscribed: true } });
    }
    expect(mockRows).toEqual([]);
  });

  it('serves the unavailable default with error provenance for a value past the protocol cap', async () => {
    const session = webCoreTestSession(1);
    const flag = FLAGS.find(
      (entry) =>
        entry.ownership !== 'interface' &&
        typeof entry.launchDarklyEnabledUnavailableValue === 'string',
    );
    if (!flag) throw new Error('The registry needs a string core flag.');
    const long = 'x'.repeat(257);
    const failed = {
      status: 'error',
      initialized: true,
      error: EVALUATOR_ERROR,
    };
    const stream = await subscribe(session);
    await stream.take();
    mockClient.target('u-1', { [flag.key]: long });

    const result = await snapshot(session);
    expect(result.flags[flag.key]).toBe(
      flag.launchDarklyEnabledUnavailableValue,
    );
    expect(result.provenance).toEqual(failed);
    const changed = event(await stream.take());
    expect(changed.provenance).toEqual(failed);
    await stream.close();

    const opened = await subscribe(session);
    const first = await opened.take();
    expect(event(first).changed[flag.key]).toBe(
      flag.launchDarklyEnabledUnavailableValue,
    );
    expect(event(first).provenance).toEqual(failed);
    await opened.close();
    for (const served of [result, changed, first, opened.start])
      expect(JSON.stringify(served)).not.toContain(long);
  });

  it('attaches once the shared client recovers, and stops retrying on close', async () => {
    const session = webCoreTestSession(1);
    // The shared client failed to start and is null when the stream opens.
    await closeLaunchDarklyServerClient();
    mockClient.initFails = true;
    const stream = await subscribe(session);
    expect(event(await stream.take()).provenance.status).toBe('error');
    const recovered = stream.take();
    expect(await settles(recovered)).toBe(false);
    expect(mockClient.listenerCount('update')).toBe(0);

    // Still down at the first retry; the next one waits twice as long.
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await settles(recovered)).toBe(false);
    mockClient.initFails = false;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await settles(recovered)).toBe(true);
    expect(event(await recovered).provenance).toEqual(READY);
    expect(mockClient.listenerCount('update')).toBe(1);
    await stream.close();
    expect(mockClient.listenerCount('update')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);

    // Closed while still retrying, no timer is left behind.
    await closeLaunchDarklyServerClient();
    mockClient.initFails = true;
    const closed = await subscribe(session);
    await closed.take();
    const waiting = closed.next();
    expect(await settles(waiting)).toBe(false);
    expect(jest.getTimerCount()).toBe(1);
    await closed.close();
    await waiting;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('builds the same flag context for a browser and a desktop-key session of one user', async () => {
    const browser = webCoreTestSession(1);
    const desktop: WebCoreSession = {
      ...browser,
      auth: { kind: 'desktop-key', userApiKeyId: 7, connectionRowId: 3 },
    };
    expect(await snapshot(desktop)).toEqual({
      ...(await snapshot(browser)),
      evaluatedAt: expect.any(String),
    });
    const [context, ...rest] = mockClient.contexts;
    expect(context).toEqual(
      expect.objectContaining({
        kind: 'user',
        key: 'u-1',
        email: 'user@example.com',
      }),
    );
    for (const other of rest) expect(other).toEqual(context);
  });
});
