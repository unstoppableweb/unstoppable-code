// CAN-6195, CAN-6549: signing out of the web app ends every durable cloud
// terminal the signed-out session started, not only the ones its page had
// loaded. The web core records each shell a browser session creates, the
// sign-out lease release kills that session's shells after it answers, and
// the minute sweep kills those of a session that ended any other way (gone or
// expired), 50 at a time, least recently tried first, each through the Core
// session that started it. A kill holds its row by a claim, so a create
// replayed with the same key never has its shell killed under it. A sign-out
// whose record read fails still answers, and the user's next connection ends
// those shells once the session is gone. Core and the store are in memory;
// the handlers, the release and the sweep are the production ones.

interface TerminalRow {
  id: number;
  terminalId: string;
  chatId: string;
  coreAgentSessionId: string;
  userId: number;
  sessionId: number | null;
  /** When a kill took the row; null while none holds it. */
  claimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const mockDb = {
  terminals: [] as TerminalRow[],
  /** Session rows by id; a deleted one is absent. */
  sessions: new Map<number, { expiresAt: Date }>(),
  /** Each terminal insert fails with the next of these, while any are left. */
  insertFailures: [] as Error[],
  /** The chats that exist unpurged, by external id, with their owner. */
  chats: new Map<string, number>(),
  /** Runs once, between a select and its caller's next step. */
  afterSelect: null as (() => Promise<void>) | null,
  /** Sign-out markers by session id, stamped as the database would. */
  signOuts: new Map<number, Date>(),
  /** When set, the next terminal read fails with it (a database outage). */
  readFailure: null as Error | null,
  /** Open interactive transactions, each holding the pool's one connection. */
  openTransactions: 0,
  nextId: 1,
};

type Where = Record<string, unknown>;
function mockMatches(row: TerminalRow, where: Where): boolean {
  return Object.entries(where).every(([field, value]) => {
    if (field === 'OR')
      return (value as Where[]).some((each) => mockMatches(row, each));
    if (field === 'AND')
      return (value as Where[]).every((each) => mockMatches(row, each));
    if (field === 'session') {
      const session =
        row.sessionId === null ? undefined : mockDb.sessions.get(row.sessionId);
      const { lte } = (value as { expiresAt: { lte: Date } }).expiresAt;
      return session !== undefined && session.expiresAt <= lte;
    }
    const actual = row[field as keyof TerminalRow];
    if (value instanceof Date)
      return actual instanceof Date && actual.getTime() === value.getTime();
    if (typeof value === 'object' && value !== null && 'lt' in value)
      return (
        actual instanceof Date &&
        actual.getTime() < (value as { lt: Date }).lt.getTime()
      );
    if (typeof value === 'object' && value !== null && 'in' in value)
      return (value as { in: unknown[] }).in.includes(actual);
    return actual === value;
  });
}

function mockOrdered(
  rows: TerminalRow[],
  orderBy: Record<string, 'asc' | 'desc'>[] | undefined,
): TerminalRow[] {
  if (orderBy === undefined) return rows;
  return [...rows].sort((a, b) => {
    for (const order of orderBy)
      for (const [field, direction] of Object.entries(order)) {
        const left = Number(a[field as keyof TerminalRow]);
        const right = Number(b[field as keyof TerminalRow]);
        if (left !== right)
          return direction === 'asc' ? left - right : right - left;
      }
    return 0;
  });
}

type TerminalFields = Omit<
  TerminalRow,
  'id' | 'claimedAt' | 'createdAt' | 'updatedAt'
>;

function mockInsert(data: TerminalFields): TerminalRow {
  const failure = mockDb.insertFailures.shift();
  if (failure) throw failure;
  if (data.sessionId !== null && !mockDb.sessions.has(data.sessionId))
    throw Object.assign(new Error('Foreign key constraint violated'), {
      code: 'P2003',
    });
  if (mockDb.terminals.some((row) => row.terminalId === data.terminalId))
    throw Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
    });
  const now = new Date();
  const row = {
    id: mockDb.nextId++,
    claimedAt: null,
    createdAt: now,
    updatedAt: now,
    ...data,
  };
  mockDb.terminals.push(row);
  return { ...row };
}

/** As Prisma's `@updatedAt`: an update stamps the row unless it sets it. */
function mockUpdate(row: TerminalRow, data: Partial<TerminalRow>): void {
  Object.assign(row, { updatedAt: new Date() }, data);
}

// Rows are copies, as Prisma returns them.
const mockTerminalStore = {
  // INSERT ... ON CONFLICT DO NOTHING.
  createMany: async ({
    data,
    skipDuplicates,
  }: {
    data: TerminalFields[];
    skipDuplicates: boolean;
  }) => {
    let count = 0;
    for (const each of data) {
      if (
        skipDuplicates &&
        mockDb.terminals.some((row) => row.terminalId === each.terminalId)
      ) {
        const failure = mockDb.insertFailures.shift();
        if (failure) throw failure;
        continue;
      }
      mockInsert(each);
      count += 1;
    }
    return { count };
  },
  findMany: async ({
    where,
    orderBy,
    take,
  }: {
    where: Where;
    orderBy?: Record<string, 'asc' | 'desc'>[];
    take?: number;
  }) => {
    const failure = mockDb.readFailure;
    mockDb.readFailure = null;
    if (failure) throw failure;
    const rows = mockOrdered(
      mockDb.terminals.filter((row) => mockMatches(row, where)),
      orderBy,
    )
      .slice(0, take)
      .map((row) => ({ ...row }));
    const after = mockDb.afterSelect;
    mockDb.afterSelect = null;
    await after?.();
    return rows;
  },
  updateMany: async ({
    where,
    data,
  }: {
    where: Where;
    data: Partial<TerminalRow>;
  }) => {
    const rows = mockDb.terminals.filter((row) => mockMatches(row, where));
    for (const row of rows) mockUpdate(row, data);
    return { count: rows.length };
  },
  deleteMany: async ({ where }: { where: Where }) => {
    const before = mockDb.terminals.length;
    mockDb.terminals = mockDb.terminals.filter(
      (row) => !mockMatches(row, where),
    );
    return { count: before - mockDb.terminals.length };
  },
};

const mockConnection = {
  id: 1,
  externalId: '00000000-0000-4000-8000-0000000000c1',
  brandId: 'canopy',
  protocolVersion: 1,
  expiresAt: new Date(Date.now() + 3_600_000),
  sessionId: 7,
  userApiKeyId: null,
};

const mockSignOutStore = {
  findUnique: async ({ where }: { where: { sessionId: number } }) => {
    const signedOutAt = mockDb.signOuts.get(where.sessionId);
    return signedOutAt === undefined
      ? null
      : { sessionId: where.sessionId, signedOutAt };
  },
  // Prisma fills an omitted @default(now()) from the app's clock.
  create: async ({
    data,
  }: {
    data: { sessionId: number; signedOutAt?: Date };
  }) => {
    mockDb.signOuts.set(data.sessionId, data.signedOutAt ?? new Date());
    return { sessionId: data.sessionId };
  },
  deleteMany: async ({
    where,
  }: {
    where: { sessionId?: number; signedOutAt?: { lt: Date } };
  }) => {
    let count = 0;
    for (const [sessionId, signedOutAt] of mockDb.signOuts)
      if (
        (where.sessionId === undefined || where.sessionId === sessionId) &&
        (where.signedOutAt === undefined || signedOutAt < where.signedOutAt.lt)
      ) {
        mockDb.signOuts.delete(sessionId);
        count += 1;
      }
    return { count };
  },
};

// Read at call time: jest hoists this factory above the store.
jest.mock('@/lib/prisma', () => {
  const tx = {
    // The connection row lock, and the database clock, set ahead of the
    // app's so a mark stamped by the wrong one lets a create through.
    $queryRaw: async (query: unknown) =>
      Array.isArray(query) && /now\(\)|clock_timestamp\(\)/.test(query.join(''))
        ? [{ now: new Date(Date.now() + 5_000) }]
        : [{ id: 1 }],
    // The session's advisory lock: single-threaded here, so code order is
    // what orders the release against a record.
    $executeRaw: async () => 0,
    get webCoreTerminalSignOut() {
      return mockSignOutStore;
    },
    webCoreConnection: {
      findUnique: async () => mockConnection,
      update: async () => ({}),
    },
    webCoreClientLease: {
      findFirst: async () => null,
      update: async () => ({}),
    },
    get webCoreTerminal() {
      return mockTerminalStore;
    },
  };
  return {
    prisma: {
      cloudChat: {
        findFirst: async ({ where }: { where: { externalId: string } }) => {
          const owner = mockDb.chats.get(where.externalId);
          return owner === undefined
            ? null
            : { workspace: { account: { userId: owner } } };
        },
      },
      $transaction: async (run: (client: unknown) => Promise<unknown>) => {
        mockDb.openTransactions += 1;
        try {
          return await run(tx);
        } finally {
          mockDb.openTransactions -= 1;
        }
      },
      $queryRaw: tx.$queryRaw,
      get webCoreTerminalSignOut() {
        return mockSignOutStore;
      },
      webCoreClientLease: { findMany: async () => [] },
      // A pool of one: outside a transaction, a query while one is open
      // waits until the transaction times out.
      get webCoreTerminal() {
        if (mockDb.openTransactions > 0)
          throw new Error('Timed out fetching a new connection from the pool');
        return mockTerminalStore;
      },
      webCoreConnection: {
        create: async () => ({ externalId: mockConnection.externalId }),
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
      },
    },
  };
});
const mockAfter: (() => unknown)[] = [];
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (task: () => unknown) => {
    mockAfter.push(task);
  },
}));
// As production: a replayed key answers the stored outcome without running.
const mockIdempotent = new Map<string, unknown>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    session: { principalId: string },
    _definition: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    const stored = `${session.principalId}:${key}`;
    if (mockIdempotent.has(stored)) return mockIdempotent.get(stored);
    const outcome = await run();
    mockIdempotent.set(stored, outcome);
    return outcome;
  },
  sweepWebCoreIdempotency: async () => 0,
}));
jest.mock('@/lib/web-core/artifact-uploads', () => ({
  sweepWebCoreArtifactUploads: async () => 0,
}));
jest.mock('@/lib/web-core/chat-feed', () => ({
  pruneCloudChatFeed: async () => 0,
}));
jest.mock('@/lib/web-core/manifest', () => ({
  isWebCoreOperation: () => true,
  WEB_CORE_HANDLERS: {},
  webCoreGrants: () => new Set<string>(),
  webCoreRetryAfterTransient: () => undefined,
  webCoreManifestOperations: () => [
    { name: 'core.client.lease.release', requiredGrants: [], available: true },
  ],
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  loadCurrentAccountUser: jest.fn(),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: jest.fn(),
  getCurrentBrowserSessionRowId: jest.fn(),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/web-core/pushes', () => ({ enqueueWebCorePush: jest.fn() }));
jest.mock('@/lib/web-core/streams', () => ({
  openWebCoreSubscription: jest.fn(),
}));
// The maintenance route around the production sweep.
jest.mock('@/lib/billing/cron-auth', () => ({
  authorizeBillingCronRequest: async () => ({ ok: true }),
}));
jest.mock('@/lib/agentic-core/config', () => ({
  isAgenticCoreConfigured: () => true,
}));
jest.mock('@/lib/observability/api-route', () => ({
  internalRoute: (_name: string, handler: unknown) => handler,
}));
const mockTurnEndSweep = jest.fn(
  async ({ deadlineMs }: { deadlineMs: number }) => ({ deadlineMs }),
);
jest.mock('@/lib/cloud/cloud-turn-end-effects', () => ({
  runTurnEndEffectsSweep: (options: { deadlineMs: number }) =>
    mockTurnEndSweep(options),
}));

import { POST as maintain } from '@/app/api/internal/web-core/sweep/route';
import type { CoreSessionTerminal } from '@/lib/cloud/core-wire';
import type { CloudSessionResult } from '@/lib/cloud/cloud-session-sandbox-access';
import {
  endOrphanedTerminalsLater,
  openWebCoreConnection,
  serveWebCoreMessage,
  type WebCoreSession,
} from '../connections';
import { consumeTerminalMintRateLimit } from '@/lib/cloud/terminal-mint-rate-limit';
import { sweepWebCore } from '../sweep';
import {
  SANDBOX_TERMINALS,
  WEB_CORE_TERMINAL_HANDLERS,
  type WebCoreTerminalCore,
  type WebCoreTerminalTarget,
} from '../terminals';

const USER = {
  id: 11,
  externalId: 'u-11',
  isAnonymous: false,
  status: 'ACTIVE',
};

function browser(sessionId: number): WebCoreSession {
  return {
    auth: { kind: 'browser', sessionId },
    brandId: 'canopy',
    principalId: 'user:u-11',
    user: USER as unknown as WebCoreSession['user'],
    request: new Request('https://canopy.example.com/api/cloud/core'),
  };
}

const desktop: WebCoreSession = {
  ...browser(0),
  auth: { kind: 'desktop-key', userApiKeyId: 3 },
};

/** Core's shells, by id, the Core session owning each, and every kill it received. */
const shells = new Map<string, CoreSessionTerminal>();
const owners = new Map<string, string>();
const kills: string[] = [];
/** The shell each create request id started: Core dedupes a replayed create. */
const requested = new Map<string, string>();
/** A chat's current Core session, when a continuation replaced the first. */
const currentSessions = new Map<string, string>();
/** When set, Core fails the next kill. */
let killFailure = false;
/** Chats whose Core session preparation never answers, before any kill. */
const stalled = new Set<string>();
/** Runs once for a chat, after its kill took the row and before Core answers. */
const duringKill = new Map<string, () => Promise<void>>();
/** While set, Core's create waits on it, as a create still in flight does. */
let createGate: Promise<void> | null = null;
/** While set, session preparation waits on it, as a waking sandbox does. */
let prepareGate: Promise<void> | null = null;
/** A refusal the sandbox answers for a chat, instead of running the call. */
const refusals = new Map<string, CloudSessionResult<never>>();
let created = 0;

/** Each `run` mode and Core create option the handlers asked for (CAN-6924). */
const modes: string[] = [];
const createOptions: unknown[] = [];

const core = {
  keepaliveSessionTerminal: async () => ({
    sandboxId: 'sandbox-1',
    sandboxKey: 'sandbox-key',
    sandboxStatus: 'RUNNING',
    running: true,
    honoured: true,
    extended: true,
    expiresAt: '2026-12-01T18:00:00.000Z',
    sessionCapAt: null,
    activityWindowMs: 60_000,
    // A field Core may add, which the keepalive's closed result leaves out.
    lastSeenAt: '2026-12-01T17:00:00.000Z',
  }),
  createSessionTerminal: async (
    _accountId: string,
    session: string,
    params: { requestId: string; cols: number; rows: number },
    options: unknown,
  ) => {
    createOptions.push(options);
    await createGate;
    const replayed = requested.get(params.requestId);
    if (replayed !== undefined) return shells.get(replayed);
    const shell: CoreSessionTerminal = {
      terminalId: `term-${++created}`,
      status: 'running',
      cols: params.cols,
      rows: params.rows,
      endOffset: 0,
    } as CoreSessionTerminal;
    shells.set(shell.terminalId, shell);
    owners.set(shell.terminalId, session);
    requested.set(params.requestId, shell.terminalId);
    return shell;
  },
  killSessionTerminal: async (
    _accountId: string,
    session: string,
    terminalId: string,
  ) => {
    kills.push(terminalId);
    if (killFailure) {
      killFailure = false;
      throw new Error('sandbox unreachable');
    }
    const shell = shells.get(terminalId);
    if (!shell) throw new Error(`no shell ${terminalId}`);
    // Core scopes a shell to the session that owns it (REG-3104).
    if (owners.get(terminalId) !== session)
      throw Object.assign(new Error('Terminal not found.'), {
        status: 404,
        code: 'SANDBOX_TERMINAL_NOT_FOUND',
      });
    const ended = {
      ...shell,
      status: 'exited',
      exit: { code: null, signal: 'SIGHUP' },
    } as CoreSessionTerminal;
    shells.set(terminalId, ended);
    return ended;
  },
} as unknown as WebCoreTerminalCore;

beforeEach(() => {
  jest
    .spyOn(SANDBOX_TERMINALS, 'run')
    .mockImplementation(async (_userId, chatId, _mode, run) => {
      modes.push(_mode);
      if (stalled.has(chatId)) return new Promise(() => {});
      await prepareGate;
      const during = _mode === 'mutate' ? duringKill.get(chatId) : undefined;
      duringKill.delete(chatId);
      await during?.();
      const refusal = refusals.get(chatId);
      if (refusal) return refusal;
      const target: WebCoreTerminalTarget = {
        accountId: 'account-1',
        coreAgentSessionId: currentSessions.get(chatId) ?? `core-${chatId}`,
        key: 'sandbox-key',
        cwdRootId: async () => 'root-1',
      };
      try {
        return { ok: true, value: await run(core, target) };
      } catch (error) {
        // A coded Core refusal, as codedCoreFailure answers it.
        if (!(error instanceof Error && 'status' in error)) throw error;
        const { status, code } = error as Error & {
          status: number;
          code: string;
        };
        return {
          ok: false,
          status,
          body: { error: { code, message: error.message } },
        };
      }
    });
});

beforeEach(() => {
  mockDb.terminals = [];
  mockDb.sessions = new Map([
    [7, { expiresAt: new Date(Date.now() + 86_400_000) }],
    [8, { expiresAt: new Date(Date.now() + 86_400_000) }],
  ]);
  mockDb.insertFailures = [];
  mockDb.afterSelect = null;
  mockDb.chats = new Map();
  mockDb.readFailure = null;
  mockDb.openTransactions = 0;
  mockAfter.length = 0;
  mockIdempotent.clear();
  stalled.clear();
  duringKill.clear();
  createGate = null;
  prepareGate = null;
  mockDb.signOuts = new Map();
  mockTurnEndSweep.mockClear();
  shells.clear();
  owners.clear();
  requested.clear();
  kills.length = 0;
  currentSessions.clear();
  killFailure = false;
  refusals.clear();
  created = 0;
  modes.length = 0;
  createOptions.length = 0;
});

function create(
  session: WebCoreSession,
  chatId: string,
  key = chatId,
  wake?: true,
) {
  return WEB_CORE_TERMINAL_HANDLERS.create(SANDBOX_TERMINALS, session, {
    scope: { chatId },
    cwdRootId: 'root-1',
    cwdRelativePath: '',
    kind: 'interactive',
    cols: 80,
    rows: 24,
    ...(wake ? { wake } : {}),
    _meta: { idempotencyKey: key },
  } as Parameters<typeof WEB_CORE_TERMINAL_HANDLERS.create>[2]);
}

/** A browser session whose request carries the same-origin wake proof. */
function waking(sessionId: number): WebCoreSession {
  return {
    ...browser(sessionId),
    request: new Request('https://canopy.example.com/api/cloud/core', {
      headers: { 'x-canopy-wake': '1' },
    }),
  };
}

function release(session: WebCoreSession, reason: string) {
  return serveWebCoreMessage(session, mockConnection.externalId, {
    jsonrpc: '2.0',
    id: 1,
    method: 'core.client.lease.release',
    params: { reason },
  });
}

async function runAfter(): Promise<void> {
  const tasks = mockAfter.splice(0);
  await Promise.all(tasks.map((task) => task()));
}

const running = (): string[] =>
  [...shells.values()]
    .filter((shell) => shell.status === 'running')
    .map((shell) => shell.terminalId);

/** A row the store holds without a create, for the sweep's cases. */
function recorded(
  terminalId: string,
  sessionId: number | null,
  createdAt: Date,
): void {
  shells.set(terminalId, {
    terminalId,
    status: 'running',
    cols: 80,
    rows: 24,
    endOffset: 0,
  } as CoreSessionTerminal);
  owners.set(terminalId, `core-chat-${terminalId}`);
  mockDb.terminals.push({
    id: mockDb.nextId++,
    terminalId,
    chatId: `chat-${terminalId}`,
    coreAgentSessionId: `core-chat-${terminalId}`,
    userId: USER.id,
    sessionId,
    claimedAt: null,
    createdAt,
    updatedAt: createdAt,
  });
}

describe('web core terminals end with the session that started them (CAN-6195)', () => {
  it('records each shell a browser session creates, and forgets it once killed or released', async () => {
    const first = await create(browser(7), 'chat-a');
    expect(mockDb.terminals).toEqual([
      expect.objectContaining({
        terminalId: first.terminalId,
        chatId: 'chat-a',
        coreAgentSessionId: 'core-chat-a',
        userId: USER.id,
        sessionId: 7,
      }),
    ]);
    const second = await create(browser(7), 'chat-b');
    await WEB_CORE_TERMINAL_HANDLERS.kill(SANDBOX_TERMINALS, browser(7), {
      scope: { chatId: 'chat-a' },
      terminalId: first.terminalId,
    } as Parameters<typeof WEB_CORE_TERMINAL_HANDLERS.kill>[2]);
    await WEB_CORE_TERMINAL_HANDLERS.release(SANDBOX_TERMINALS, browser(7), {
      scope: { chatId: 'chat-b' },
      terminalId: second.terminalId,
    } as Parameters<typeof WEB_CORE_TERMINAL_HANDLERS.release>[2]);
    expect(mockDb.terminals).toEqual([]);
    // A desktop's shells are not the browser session's: nothing is recorded.
    await create(desktop, 'chat-c');
    expect(mockDb.terminals).toEqual([]);
  });

  it('kills a shell it cannot record and refuses the create: the session already gone, or any other failure', async () => {
    // The page signed out while its create was in flight.
    mockDb.sessions.delete(7);
    await expect(create(browser(7), 'chat-a')).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    mockDb.insertFailures = [new Error('connection reset')];
    await expect(create(browser(8), 'chat-b')).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    expect(kills).toEqual(['term-1', 'term-2']);
    expect(running()).toEqual([]);
    // The kill failing too still refuses the create, and records nothing.
    mockDb.insertFailures = [new Error('connection reset')];
    killFailure = true;
    await expect(create(browser(8), 'chat-c')).rejects.toMatchObject({
      payload: { kind: 'internal', retry: { kind: 'never' } },
    });
    expect(mockDb.terminals).toEqual([]);
  });

  it("kills the signed-out session's shells after the sign-out release answers, and only that session's", async () => {
    const mine = [
      await create(browser(7), 'chat-a'),
      await create(browser(7), 'chat-b'),
    ];
    const other = await create(browser(8), 'chat-c');
    // An ordinary release ends nothing.
    expect(await release(browser(7), 'normal_shutdown')).toMatchObject({
      result: { released: false },
    });
    await runAfter();
    expect(kills).toEqual([]);

    expect(await release(browser(7), 'sign_out')).toMatchObject({
      result: { released: false },
    });
    // The kills wait for the reply.
    expect(kills).toEqual([]);
    await runAfter();
    expect(kills.sort()).toEqual(mine.map((each) => each.terminalId).sort());
    expect(running()).toEqual([other.terminalId]);
    expect(mockDb.terminals).toEqual([
      expect.objectContaining({ terminalId: other.terminalId, sessionId: 8 }),
    ]);
  });

  it('fences a create still waiting on Core when its session signs out, and not one started after', async () => {
    let answer = (): void => {};
    createGate = new Promise((resolve) => {
      answer = resolve;
    });
    const inFlight = create(browser(7), 'chat-a');
    // Core has the request; the page signs out before it answers.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await release(browser(7), 'sign_out');
    await runAfter();
    expect(kills).toEqual([]);
    createGate = null;
    answer();
    // Its record sees the sign-out and refuses; the create kills its shell.
    await expect(inFlight).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    expect(kills).toEqual(['term-1']);
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
    // A create started after the sign-out (one that did not end the session)
    // records as usual.
    mockDb.signOuts.set(7, new Date(Date.now() - 1_000));
    const later = await create(browser(7), 'chat-b');
    expect(mockDb.terminals).toEqual([
      expect.objectContaining({ terminalId: later.terminalId, sessionId: 7 }),
    ]);
  });

  it('fences a create still preparing its session when that session signs out', async () => {
    let prepared = (): void => {};
    prepareGate = new Promise((resolve) => {
      prepared = resolve;
    });
    const inFlight = create(browser(7), 'chat-a');
    // The sandbox is still waking; the page signs out before Core sees the create.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await release(browser(7), 'sign_out');
    await runAfter();
    // Preparation finishes later, so the create reaches Core after the mark.
    await new Promise((resolve) => setTimeout(resolve, 5));
    prepareGate = null;
    prepared();
    await expect(inFlight).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    expect(kills).toEqual(['term-1']);
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
  });

  it('keeps a sign-out marker past its session and prunes it after a day', async () => {
    await release(browser(7), 'sign_out');
    mockDb.sessions.delete(7);
    expect([...mockDb.signOuts.keys()]).toEqual([7]);
    await sweepWebCore();
    expect([...mockDb.signOuts.keys()]).toEqual([7]);
    mockDb.signOuts.set(7, new Date(Date.now() - 86_400_000 - 1_000));
    await sweepWebCore();
    expect([...mockDb.signOuts.keys()]).toEqual([]);
  });

  it('still kills them when the signed-out session row is gone before the kill runs', async () => {
    const shell = await create(browser(7), 'chat-a');
    await release(browser(7), 'sign_out');
    // Sign-out deletes the session row, which sets each terminal's to null.
    mockDb.sessions.delete(7);
    for (const row of mockDb.terminals) row.sessionId = null;
    await runAfter();
    expect(kills).toEqual([shell.terminalId]);
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
  });

  it('never kills a shell a create with the same key claimed back after the sweep selected it, nor lets a create claim one a kill holds', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    // Session 7 started both shells, then its row went (onDelete: SetNull).
    await create(browser(7), 'chat-a');
    await create(browser(7), 'chat-b');
    mockDb.sessions.delete(7);
    for (const row of mockDb.terminals)
      Object.assign(row, { sessionId: null, updatedAt: hourAgo });
    // The same user's next session replays chat-a's create with its key once
    // the sweep has selected the row: Core answers the same shell, now that
    // session's, so the sweep leaves it.
    mockDb.afterSelect = async () => {
      expect(await create(browser(8), 'chat-a')).toMatchObject({
        terminalId: 'term-1',
      });
    };
    // chat-b's replay lands while the sweep's kill holds its row: refused,
    // never handed a shell that is ending.
    duringKill.set('chat-b', async () => {
      await expect(create(browser(8), 'chat-b')).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
    });
    await sweepWebCore();
    expect(running()).toEqual(['term-1']);
    expect(mockDb.terminals).toEqual([
      expect.objectContaining({
        terminalId: 'term-1',
        sessionId: 8,
        claimedAt: null,
      }),
    ]);
  });

  it("ends a signed-out session's shells on the user's next connection when the sign-out could not read them", async () => {
    const mine = await create(browser(7), 'chat-a');
    // The staging failure: the database is unreachable during the sign-out.
    mockDb.readFailure = new Error('timeout exceeded when trying to connect');
    expect(await release(browser(7), 'sign_out')).toMatchObject({
      result: { released: false },
    });
    await runAfter();
    expect(running()).toEqual([mine.terminalId]);
    // Deleting the session clears its records' session (ON DELETE SET NULL).
    mockDb.sessions.delete(7);
    for (const row of mockDb.terminals)
      if (row.sessionId === 7) row.sessionId = null;
    // The user signs in again: opening the new session's connection, as the
    // open route does, ends them.
    await openWebCoreConnection(browser(8));
    endOrphanedTerminalsLater(browser(8));
    await runAfter();
    expect(kills).toEqual([mine.terminalId]);
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
  });

  it('waits at most 10 s on terminal cleanup, so a session preparation that never answers does not hold the turn-end effects, and keeps its row', async () => {
    recorded('stalled', null, new Date(Date.now() - 3_600_000));
    stalled.add('chat-stalled');
    jest.useFakeTimers({ now: Date.now() });
    try {
      const answered = maintain(
        new Request('https://canopy.example.com/api/internal/web-core/sweep', {
          method: 'POST',
        }),
      );
      await jest.advanceTimersByTimeAsync(9_999);
      expect(mockTurnEndSweep).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(mockTurnEndSweep).toHaveBeenCalledTimes(1);
      expect((await answered).status).toBe(200);
    } finally {
      jest.useRealTimers();
    }
    expect(kills).toEqual([]);
    expect(mockDb.terminals.map((row) => row.terminalId)).toEqual(['stalled']);
  });

  it('kills a shell through the Core session that started it, after its chat moved to another', async () => {
    const shell = await create(browser(7), 'chat-a');
    recorded('swept', null, new Date(Date.now() - 3_600_000));
    // Both chats were continued under new Core sessions.
    currentSessions.set('chat-a', 'core-chat-a-continued');
    currentSessions.set('chat-swept', 'core-chat-swept-continued');
    await release(browser(7), 'sign_out');
    await runAfter();
    await sweepWebCore();
    expect(kills.sort()).toEqual([shell.terminalId, 'swept'].sort());
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
  });

  it("sweeps a deleted or expired session's shells, never a live one's", async () => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    recorded('gone', null, hourAgo);
    mockDb.sessions.set(9, { expiresAt: new Date(Date.now() - 1_000) });
    recorded('expired', 9, hourAgo);
    recorded('live', 7, hourAgo);
    await sweepWebCore();
    expect(kills.sort()).toEqual(['expired', 'gone']);
    expect(running()).toEqual(['live']);
    expect(mockDb.terminals.map((row) => row.terminalId)).toEqual(['live']);
  });

  it('ends at most 50 shells a tick, oldest first, and the next tick the rest', async () => {
    const base = Date.now() - 3_600_000;
    // Stored newest first, so the store's own order is not the age order.
    for (let index = 54; index >= 0; index -= 1)
      recorded(`t${index}`, null, new Date(base + index * 1_000));
    await sweepWebCore();
    expect(kills).toHaveLength(50);
    expect(new Set(kills)).toEqual(
      new Set(Array.from({ length: 50 }, (_, index) => `t${index}`)),
    );
    await sweepWebCore();
    expect(running()).toEqual([]);
    expect(mockDb.terminals).toEqual([]);
  });

  it('kills at most 4 shells at once, so a tick cannot take the whole database pool (CAN-6096)', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    for (let index = 0; index < 10; index += 1)
      recorded(`t${index}`, null, hourAgo);
    let open!: () => void;
    prepareGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const swept = sweepWebCore();
    for (let tick = 0; tick < 50; tick += 1)
      await new Promise((resolve) => setImmediate(resolve));
    // Each kill holds its claim while it waits on the sandbox.
    expect(
      mockDb.terminals.filter((row) => row.claimedAt !== null),
    ).toHaveLength(4);
    open();
    await swept;
    expect(kills).toHaveLength(10);
    expect(running()).toEqual([]);
  });

  it('moves a refused shell behind newer ones, so refusals cannot starve the sweep', async () => {
    const base = Date.now() - 3_600_000;
    for (let index = 0; index < 50; index += 1) {
      recorded(`stuck${index}`, null, new Date(base + index * 1_000));
      refusals.set(`chat-stuck${index}`, {
        ok: false,
        status: 409,
        body: { error: { code: 'cloud-worktree-busy', message: 'busy' } },
      });
    }
    recorded('newer', null, new Date(base + 60_000));
    await sweepWebCore();
    expect(running()).toContain('newer');
    await sweepWebCore();
    expect(running()).not.toContain('newer');
    expect(mockDb.terminals.map((row) => row.terminalId)).not.toContain(
      'newer',
    );
  });

  it('counts a shell Core no longer has, or a sleeping sandbox, as ended, forgets one whose chat is gone, moves one whose chat changed owner (a guest merge) to the owner, and keeps any other refusal, a 403 or an archived chat too, for the next tick', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    recorded('missing', null, hourAgo);
    recorded('revoked', null, hourAgo);
    recorded('archived', null, hourAgo);
    recorded('purged', null, hourAgo);
    recorded('merged', null, hourAgo);
    // The web core's own lookup answers the same before Core for a chat
    // archived, purged or missing, and for the deleted guest whose chats a
    // merge moved to the account it joined.
    mockDb.chats.set('chat-archived', USER.id);
    mockDb.chats.set('chat-merged', USER.id);
    mockDb.terminals.find((row) => row.terminalId === 'merged')!.userId = 99;
    for (const chat of ['chat-archived', 'chat-purged', 'chat-merged'])
      refusals.set(chat, {
        ok: false,
        status: 404,
        body: { error: 'chat not found' },
      });
    // The web core refuses before Core: the owner left the organization (REG-3091).
    refusals.set('chat-revoked', {
      ok: false,
      status: 403,
      body: { error: 'You are no longer a member of this organization.' },
    });
    recorded('asleep', null, hourAgo);
    recorded('busy', null, hourAgo);
    recorded('down', null, hourAgo);
    refusals.set('chat-missing', {
      ok: false,
      status: 404,
      body: { error: { code: 'SANDBOX_TERMINAL_NOT_FOUND', message: 'gone' } },
    });
    refusals.set('chat-asleep', {
      ok: false,
      status: 409,
      body: { error: { code: 'SANDBOX_NOT_READY', message: 'asleep' } },
    });
    refusals.set('chat-busy', {
      ok: false,
      status: 409,
      body: { error: { code: 'cloud-worktree-busy', message: 'busy' } },
    });
    refusals.set('chat-down', {
      ok: false,
      status: 503,
      body: { error: { code: 'CORE_UNAVAILABLE', message: 'down' } },
    });
    await sweepWebCore();
    expect(mockDb.terminals.map((row) => row.terminalId).sort()).toEqual([
      'archived',
      'busy',
      'down',
      'merged',
      'revoked',
    ]);
    expect(
      mockDb.terminals.find((row) => row.terminalId === 'merged'),
    ).toMatchObject({ userId: USER.id, claimedAt: null });
    for (const row of mockDb.terminals)
      expect(row.updatedAt.getTime()).toBeGreaterThan(hourAgo.getTime());
    refusals.clear();
    await sweepWebCore();
    expect(kills.sort()).toEqual([
      'archived',
      'busy',
      'down',
      'merged',
      'revoked',
    ]);
    expect(mockDb.terminals).toEqual([]);
  });
});

describe('web core terminal keepalive and waking create (CAN-6924)', () => {
  const keepalive = (chatId: string) =>
    WEB_CORE_TERMINAL_HANDLERS.keepalive(SANDBOX_TERMINALS, browser(7), {
      scope: { chatId },
      idleMs: 1_000,
    });

  it("keeps the sandbox up under the chat's claim, answering the REST keepalive's fields", async () => {
    await expect(keepalive('chat-a')).resolves.toEqual({
      sandboxId: 'sandbox-1',
      sandboxKey: 'sandbox-key',
      sandboxStatus: 'RUNNING',
      running: true,
      honoured: true,
      extended: true,
      expiresAt: '2026-12-01T18:00:00.000Z',
      sessionCapAt: null,
      activityWindowMs: 60_000,
    });
    expect(modes).toEqual(['mutate']);
    refusals.set('chat-b', {
      ok: false,
      status: 409,
      body: { error: { code: 'SANDBOX_NOT_READY', message: 'Not ready.' } },
    });
    await expect(keepalive('chat-b')).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        details: { reason: 'sandbox_sleeping' },
      },
    });
  });

  it('wakes only with the wake proof, past the spend gate, and asks Core to wake', async () => {
    await expect(
      create(browser(7), 'chat-a', 'key-1', true),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        details: { reason: 'wake_proof_required' },
      },
    });
    expect(modes).toEqual([]);
    await create(waking(7), 'chat-a', 'key-2', true);
    await create(browser(7), 'chat-b', 'key-3');
    expect(modes).toEqual(['wake', 'mutate']);
    expect(createOptions).toEqual([
      { key: 'sandbox-key', wake: true },
      { key: 'sandbox-key', wake: false },
    ]);
    // The spend gate's 402, as the terminal mint answers it.
    refusals.set('chat-c', {
      ok: false,
      status: 402,
      body: {
        error: { code: 'INSUFFICIENT_CREDITS', message: 'Add credits.' },
      },
    });
    await expect(
      create(waking(7), 'chat-c', 'key-4', true),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'worker.terminal.invalidState',
        message: 'Add credits.',
        details: {
          reason: 'insufficient_credits',
          cloudCode: 'INSUFFICIENT_CREDITS',
        },
      },
    });
  });

  it("starts a waking create that names no root in the chat's first root, once the session is prepared to wake", async () => {
    const terminal = await WEB_CORE_TERMINAL_HANDLERS.create(
      SANDBOX_TERMINALS,
      waking(7),
      {
        scope: { chatId: 'chat-a' },
        cwdRelativePath: '',
        kind: 'interactive',
        cols: 80,
        rows: 24,
        wake: true,
        _meta: { idempotencyKey: 'key-1' },
      },
    );
    expect(terminal.cwdRootId).toBe('root-1');
    expect(modes).toEqual(['wake']);
    expect(createOptions).toEqual([{ key: 'sandbox-key', wake: true }]);
  });

  it('refuses a rate-limited create as rate limited, not as unavailable', async () => {
    refusals.set('chat-a', {
      ok: false,
      status: 429,
      body: { error: { code: 'RATE_LIMITED', message: 'Slow down.' } },
    });
    await expect(create(browser(7), 'chat-a')).rejects.toMatchObject({
      payload: {
        kind: 'resource_exhausted',
        details: { reason: 'rate_limited' },
      },
    });
  });

  it('keeps the not-awake code, so a failed sandbox is not read as asleep', async () => {
    refusals.set('chat-a', {
      ok: false,
      status: 409,
      body: {
        error: {
          code: 'SANDBOX_MATERIALIZATION_FAILED',
          message: 'The sandbox failed.',
        },
      },
    });
    await expect(create(browser(7), 'chat-a')).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        details: {
          reason: 'sandbox_sleeping',
          wakeAllowed: false,
          cloudCode: 'SANDBOX_MATERIALIZATION_FAILED',
        },
      },
    });
  });

  it("holds a waking create to the terminal mint's per-user rate limit, replaying a committed one", async () => {
    const committed = await create(waking(7), 'chat-a', 'key-4w', true);
    modes.length = 0;
    // The REST mint's own bucket, emptied as a burst of mints would.
    while (!consumeTerminalMintRateLimit(USER.id).limited);
    // A same-key retry of the committed create replays its terminal.
    await expect(create(waking(7), 'chat-a', 'key-4w', true)).resolves.toEqual(
      committed,
    );
    await expect(
      create(waking(7), 'chat-a', 'key-5', true),
    ).rejects.toMatchObject({
      payload: {
        kind: 'resource_exhausted',
        details: {
          reason: 'rate_limited',
          retryAfterSeconds: expect.any(Number),
        },
      },
    });
    // Refused before the chat is resolved; a create that does not wake runs.
    expect(modes).toEqual([]);
    await create(browser(7), 'chat-a', 'key-6');
    expect(modes).toEqual(['mutate']);
  });
});
