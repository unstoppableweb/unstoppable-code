import { POST as maintain } from '@/app/api/internal/web-core/sweep/route';
import type { CloudSessionResult } from '@/lib/cloud/cloud-session-sandbox-access';
import type { CoreSessionTerminal } from '@/lib/cloud/core-wire';
import { consumeTerminalMintRateLimit } from '@/lib/cloud/terminal-mint-rate-limit';
import {
  endOrphanedTerminalsLater,
  openWebCoreConnection,
  serveWebCoreMessage,
  type WebCoreSession,
} from '../connections';
import { sweepWebCore } from '../sweep';
import {
  SANDBOX_TERMINALS,
  WEB_CORE_TERMINAL_HANDLERS,
  type WebCoreTerminalCore,
} from '../terminals';
import { webCoreTestSession } from './outcome';

interface TerminalRow {
  id: number;
  terminalId: string;
  chatId: string;
  coreAgentSessionId: string;
  userId: number;
  sessionId: number | null;
  claimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
type Where = Record<string, unknown>;

const HOUR = 3_600_000;
const USER_ID = 11;
const mockDb = {
  clock: 0,
  terminals: [] as TerminalRow[],
  sessions: new Map<number, Date>(),
  chats: new Map<string, number>(),
  signOuts: new Map<number, Date>(),
  afterRead: async (): Promise<void> => undefined,
};
const mockAfter: (() => unknown)[] = [];
const mockAnswers = new Map<string, unknown>();
const mockTurnEndSweep = jest.fn(async () => ({}));

function mockMatches(row: TerminalRow, where: Where): boolean {
  return Object.entries(where).every(([field, value]) => {
    if (field === 'OR')
      return (value as Where[]).some((each) => mockMatches(row, each));
    if (field === 'AND')
      return (value as Where[]).every((each) => mockMatches(row, each));
    if (field === 'session') {
      const expiresAt = mockDb.sessions.get(row.sessionId ?? 0);
      const { lte } = (value as { expiresAt: { lte: Date } }).expiresAt;
      return expiresAt !== undefined && expiresAt <= lte;
    }
    const actual = row[field as keyof TerminalRow];
    if (value instanceof Date) return Number(actual) === Number(value);
    if (typeof value === 'object' && value !== null && 'lt' in value)
      return actual !== null && Number(actual) < Number(value.lt);
    return actual === value;
  });
}

const mockTerminals = {
  createMany: async ({ data }: { data: Omit<TerminalRow, 'id'>[] }) => {
    for (const each of data) {
      if (!mockDb.sessions.has(each.sessionId ?? 0))
        throw new Error('Foreign key constraint violated');
      const now = new Date();
      mockDb.terminals.push({
        id: mockDb.terminals.length,
        ...each,
        claimedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  },
  findMany: async ({
    where,
    orderBy = [],
    take,
  }: {
    where: Where;
    orderBy?: object | object[];
    take?: number;
  }) => {
    const [first = 'id'] = [orderBy].flat().flatMap(Object.keys);
    const at = (row: TerminalRow) => Number(Reflect.get(row, first));
    const rows = mockDb.terminals
      .filter((row) => mockMatches(row, where))
      .sort((a, b) => at(a) - at(b))
      .slice(0, take)
      .map((row) => ({ ...row }));
    const after = mockDb.afterRead;
    mockDb.afterRead = async () => undefined;
    await after();
    return rows;
  },
  updateMany: async ({ where, data }: { where: Where; data: object }) => {
    const rows = mockDb.terminals.filter((row) => mockMatches(row, where));
    for (const row of rows) Object.assign(row, { updatedAt: new Date() }, data);
    return { count: rows.length };
  },
  deleteMany: async ({ where }: { where: Where }) => {
    mockDb.terminals = mockDb.terminals.filter(
      (row) => !mockMatches(row, where),
    );
  },
};

const mockSignOuts = {
  findUnique: async ({ where }: { where: { sessionId: number } }) => {
    const signedOutAt = mockDb.signOuts.get(where.sessionId);
    return signedOutAt === undefined ? null : { signedOutAt };
  },
  create: async ({
    data,
  }: {
    data: { sessionId: number; signedOutAt: Date };
  }) => {
    mockDb.signOuts.set(data.sessionId, data.signedOutAt);
  },
  deleteMany: async ({
    where,
  }: {
    where: { sessionId?: number; signedOutAt?: { lt: Date } };
  }) => {
    for (const [sessionId, at] of mockDb.signOuts)
      if (
        sessionId === where.sessionId ||
        (where.signedOutAt !== undefined && at < where.signedOutAt.lt)
      )
        mockDb.signOuts.delete(sessionId);
  },
};

const CONNECTION = '00000000-0000-4000-8000-0000000000c1';
jest.mock('@/lib/prisma', () => {
  const db = {
    $queryRaw: async () => [{ id: 1, now: new Date((mockDb.clock += 1_000)) }],
    $executeRaw: async () => 0,
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    get webCoreTerminal() {
      return mockTerminals;
    },
    get webCoreTerminalSignOut() {
      return mockSignOuts;
    },
    webCoreConnection: {
      create: async () => ({ externalId: 'opened' }),
      findUnique: async () => ({
        id: 1,
        externalId: 'opened',
        brandId: 'canopy',
        protocolVersion: 1,
        expiresAt: new Date(Date.now() + 3_600_000),
        sessionId: 7,
        userApiKeyId: null,
      }),
      update: async () => ({}),
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    webCoreClientLease: {
      findFirst: async () => null,
      findMany: async () => [],
      update: async () => ({}),
    },
    cloudChat: {
      findFirst: async ({ where }: { where: { externalId: string } }) => {
        const userId = mockDb.chats.get(where.externalId);
        return userId === undefined
          ? null
          : { workspace: { account: { userId } } };
      },
    },
  };
  return { prisma: db };
});
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (task: () => unknown) => mockAfter.push(task),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _definition: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    if (!mockAnswers.has(key)) mockAnswers.set(key, await run());
    return mockAnswers.get(key);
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
jest.mock('@/lib/account/auth-gate-service', () => ({}));
jest.mock('@/lib/canopy-api-auth', () => ({}));
jest.mock('@/lib/session-user', () => ({}));
jest.mock('@/lib/web-core/pushes', () => ({}));
jest.mock('@/lib/web-core/streams', () => ({}));
jest.mock('@/lib/billing/cron-auth', () => ({
  authorizeBillingCronRequest: async () => ({ ok: true }),
}));
jest.mock('@/lib/agentic-core/config', () => ({
  isAgenticCoreConfigured: () => true,
}));
jest.mock('@/lib/observability/api-route', () => ({
  internalRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/cloud/cloud-turn-end-effects', () => ({
  runTurnEndEffectsSweep: () => mockTurnEndSweep(),
}));

type Moment = 'prepare' | 'start' | 'kill';
const shells = new Map<string, { coreSession: string; running: boolean }>();
const coreSessions = new Map<string, string>();
const refusals = new Map<string, CloudSessionResult<never>>();
const moments = new Map<Moment, () => Promise<void>>();
const prepared: string[] = [];

async function reach(moment: Moment): Promise<void> {
  const happens = moments.get(moment);
  moments.delete(moment);
  await happens?.();
}

const wireShell = (terminalId: string): CoreSessionTerminal => ({
  terminalId,
  status: 'running',
  cols: 80,
  rows: 24,
  epoch: 'epoch-1',
  startOffset: 0,
  endOffset: 0,
  exit: null,
  createdAt: '2026-12-01T00:00:00.000Z',
});

const core = {
  keepaliveSessionTerminal: async () => ({
    sandboxStatus: 'RUNNING',
    running: true,
    extended: true,
  }),
  createSessionTerminal: async (
    _accountId: string,
    coreSession: string,
    _params: unknown,
    { wake }: { wake: boolean },
  ) => {
    await reach('start');
    prepared.push(`core wake: ${wake}`);
    const terminalId = `term-${shells.size + 1}`;
    shells.set(terminalId, { coreSession, running: true });
    return wireShell(terminalId);
  },
  killSessionTerminal: async (
    _accountId: string,
    coreSession: string,
    terminalId: string,
  ) => {
    await reach('kill');
    if (shells.get(terminalId)?.coreSession !== coreSession)
      throw new Error('Core has no such terminal in this session');
    shells.set(terminalId, { coreSession, running: false });
    return wireShell(terminalId);
  },
} as unknown as WebCoreTerminalCore;

function refuseChat(
  chatId: string,
  status: number,
  error: string | { code: string; message: string },
): void {
  refusals.set(chatId, {
    ok: false,
    status,
    body: typeof error === 'string' ? { error } : { error },
  });
}
const coded = (code: string) => ({ code, message: `${code}.` });

beforeEach(() => {
  const later = new Date(Date.now() + 24 * HOUR);
  Object.assign(mockDb, {
    clock: Date.now() + 5_000,
    terminals: [],
    sessions: new Map([
      [7, later],
      [8, later],
    ]),
    chats: new Map(),
    signOuts: new Map(),
  });
  mockAfter.length = 0;
  prepared.length = 0;
  for (const each of [mockAnswers, shells, coreSessions, refusals, moments])
    each.clear();
  jest
    .spyOn(SANDBOX_TERMINALS, 'run')
    .mockImplementation(async (_userId, chatId, mode, run) => {
      await reach('prepare');
      prepared.push(mode);
      return (
        refusals.get(chatId) ?? {
          ok: true,
          value: await run(core, {
            accountId: 'account-1',
            coreAgentSessionId: coreSessions.get(chatId) ?? `core-${chatId}`,
            key: 'sandbox-key',
            cwdRootId: async () => 'root-1',
          }),
        }
      );
    });
});

const browser = (sessionId: number, headers = {}): WebCoreSession => ({
  ...webCoreTestSession(USER_ID),
  auth: { kind: 'browser', sessionId },
  request: new Request('https://canopy.example.com/api/cloud/core', {
    headers,
  }),
});
const waking = browser(7, { 'x-canopy-wake': '1' });
const desktop: WebCoreSession = {
  ...browser(0),
  auth: { kind: 'desktop-key', userApiKeyId: 3 },
};

const create = (
  session: WebCoreSession,
  chatId: string,
  { key = chatId, ...options }: { key?: string; wake?: true } = {},
) =>
  WEB_CORE_TERMINAL_HANDLERS.create(SANDBOX_TERMINALS, session, {
    scope: { chatId },
    cwdRelativePath: '',
    kind: 'interactive',
    cols: 80,
    rows: 24,
    ...options,
    _meta: { idempotencyKey: key },
  });

async function runAfter(): Promise<void> {
  await Promise.all(mockAfter.splice(0).map((task) => task()));
}

async function leave(reason: string): Promise<void> {
  expect(
    await serveWebCoreMessage(browser(7), CONNECTION, {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.client.lease.release',
      params: { reason },
    }),
  ).toMatchObject({ result: { released: false } });
}

function deleteSession(sessionId: number): void {
  mockDb.sessions.delete(sessionId);
  for (const row of mockDb.terminals)
    if (row.sessionId === sessionId) row.sessionId = null;
}

function recorded(id: string, sessionId: number | null = null): TerminalRow {
  const hourAgo = new Date(Date.now() - HOUR + mockDb.terminals.length);
  const coreSession = `core-chat-${id}`;
  shells.set(id, { coreSession, running: true });
  const row = {
    id: mockDb.terminals.length,
    terminalId: id,
    chatId: `chat-${id}`,
    coreAgentSessionId: coreSession,
    userId: USER_ID,
    sessionId,
    claimedAt: null,
    createdAt: hourAgo,
    updatedAt: hourAgo,
  };
  mockDb.terminals.push(row);
  return row;
}

const running = (): string[] =>
  [...shells].filter(([, shell]) => shell.running).map(([id]) => id);
const rows = (): string[] => mockDb.terminals.map((row) => row.terminalId);
const internal = { payload: { kind: 'internal' } };

describe('cloud terminals end with the browser session that started them', () => {
  it('ends every shell of a session that signs out, and nobody else’s', async () => {
    const moved = await create(browser(7), 'chat-a');
    const second = await create(browser(7), 'chat-b');
    const other = await create(browser(8), 'chat-c');
    const fromDesktop = await create(desktop, 'chat-d');
    const closed = await create(browser(7), 'chat-e');
    const released = await create(browser(7), 'chat-f');
    await WEB_CORE_TERMINAL_HANDLERS.kill(SANDBOX_TERMINALS, browser(7), {
      scope: { chatId: 'chat-e' },
      terminalId: closed.terminalId,
    });
    await WEB_CORE_TERMINAL_HANDLERS.release(SANDBOX_TERMINALS, browser(7), {
      scope: { chatId: 'chat-f' },
      terminalId: released.terminalId,
    });
    const kept = [other.terminalId, fromDesktop.terminalId];
    const open = [moved.terminalId, second.terminalId, ...kept];
    expect(rows()).toEqual(open.slice(0, 3));
    coreSessions.set('chat-a', 'core-chat-a-continued');

    await leave('normal_shutdown');
    await runAfter();
    expect(running()).toEqual(open);

    await leave('sign_out');
    expect(running()).toEqual(open);
    deleteSession(7);
    await runAfter();
    expect(running()).toEqual(kept);
    expect(rows()).toEqual([other.terminalId]);
  });

  const signOut = async (): Promise<void> => {
    await leave('sign_out');
    await runAfter();
  };
  it.each<[string, Moment, () => Promise<void>]>([
    ['signs out while its sandbox is prepared', 'prepare', signOut],
    ['signs out while its shell starts', 'start', signOut],
    ['is deleted meanwhile', 'start', async () => deleteSession(7)],
  ])(
    'leaves no shell behind when the session %s',
    async (_case, moment, happens) => {
      moments.set(moment, happens);
      await expect(create(browser(7), 'chat-a')).rejects.toMatchObject(
        internal,
      );
      expect([shells.size, running(), rows()]).toEqual([1, [], []]);
    },
  );

  it('still opens shells for a session that signed out earlier, and forgets sign-outs after a day', async () => {
    await leave('sign_out');
    await sweepWebCore();
    expect([...mockDb.signOuts.keys()]).toEqual([7]);
    const { terminalId } = await create(browser(7), 'chat-a');
    expect(rows()).toEqual([terminalId]);
    mockDb.signOuts.set(7, new Date(Date.now() - 24 * HOUR - 1_000));
    await sweepWebCore();
    expect([...mockDb.signOuts.keys()]).toEqual([]);
  });

  it('ends them on the user’s next connection when the sign-out could not read them', async () => {
    const { terminalId } = await create(browser(7), 'chat-a');
    mockDb.afterRead = async () => {
      throw new Error('timeout exceeded when trying to connect');
    };
    await leave('sign_out');
    await runAfter();
    expect(running()).toEqual([terminalId]);
    deleteSession(7);
    await openWebCoreConnection(browser(8));
    endOrphanedTerminalsLater(browser(8));
    await runAfter();
    expect([running(), rows()]).toEqual([[], []]);
  });
});

describe('the terminal sweep', () => {
  it('ends the shells of deleted and expired sessions, never a live one’s', async () => {
    mockDb.sessions.set(9, new Date(Date.now() - 1_000));
    recorded('deleted');
    recorded('expired', 9);
    recorded('live', 7);
    recorded('ending').claimedAt = new Date(Date.now() - 60_000);
    recorded('abandoned').claimedAt = new Date(Date.now() - 6 * 60_000);
    await sweepWebCore();
    expect(running()).toEqual(['live', 'ending']);
    expect(rows()).toEqual(['live', 'ending']);
  });

  it('never ends a shell that a repeated create took back, nor hands out one that is ending', async () => {
    const { terminalId } = await create(browser(7), 'chat-a');
    await create(browser(7), 'chat-b');
    deleteSession(7);
    mockDb.afterRead = async () => {
      expect(await create(browser(8), 'chat-a')).toMatchObject({ terminalId });
    };
    moments.set('kill', async () => {
      await expect(create(browser(8), 'chat-b')).rejects.toMatchObject(
        internal,
      );
    });
    await sweepWebCore();
    expect(running()).toEqual([terminalId]);
    expect(mockDb.terminals).toMatchObject([{ terminalId, sessionId: 8 }]);
  });

  it('forgets a shell that is already gone and tries any other refusal again', async () => {
    const refused: [string, number, string | ReturnType<typeof coded>][] = [
      ['missing', 404, coded('SANDBOX_TERMINAL_NOT_FOUND')],
      ['asleep', 409, coded('SANDBOX_NOT_READY')],
      ['purged', 404, 'chat not found'],
      ['archived', 404, 'chat not found'],
      ['merged', 404, 'chat not found'],
      ['revoked', 403, 'You are no longer a member of this organization.'],
      ['busy', 409, coded('cloud-worktree-busy')],
      ['down', 503, coded('CORE_UNAVAILABLE')],
    ];
    for (const [id, status, error] of refused) {
      recorded(id);
      refuseChat(`chat-${id}`, status, error);
    }
    mockDb.chats.set('chat-archived', USER_ID).set('chat-merged', 99);
    await sweepWebCore();
    const kept = ['archived', 'merged', 'revoked', 'busy', 'down'];
    expect(rows()).toEqual(kept);
    expect(mockDb.terminals.map(({ userId }) => userId)).toEqual([
      USER_ID,
      99,
      USER_ID,
      USER_ID,
      USER_ID,
    ]);
    refusals.clear();
    await sweepWebCore();
    expect(running()).toEqual(['missing', 'asleep', 'purged']);
    expect(rows()).toEqual([]);
  });

  it('ends 50 shells a tick and puts refused ones behind the rest', async () => {
    for (let index = 0; index < 50; index += 1) {
      recorded(`stuck${index}`);
      refuseChat(`chat-stuck${index}`, 409, coded('cloud-worktree-busy'));
    }
    recorded('newer');
    await sweepWebCore();
    expect(running()).toContain('newer');
    await sweepWebCore();
    expect(running()).not.toContain('newer');
  });

  it('ends four at a time and gives up waiting after 10 s, so turn-end work still runs', async () => {
    for (let index = 0; index < 10; index += 1) recorded(`stalled${index}`);
    jest
      .spyOn(SANDBOX_TERMINALS, 'run')
      .mockImplementation(() => new Promise(() => undefined));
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
      expect(mockTurnEndSweep).toHaveBeenCalled();
      expect((await answered).status).toBe(200);
    } finally {
      jest.useRealTimers();
    }
    expect(rows()).toHaveLength(10);
    expect(mockDb.terminals.filter((row) => row.claimedAt)).toHaveLength(4);
  });
});

describe('opening a cloud terminal', () => {
  const sleeping = (wakeAllowed: boolean, cloudCode: string) => ({
    kind: 'failed_precondition',
    details: { reason: 'sandbox_sleeping', wakeAllowed, cloudCode },
  });
  it.each<[number, string, object]>([
    [409, 'SANDBOX_STOPPING', sleeping(true, 'SANDBOX_STOPPING')],
    [
      409,
      'SANDBOX_MATERIALIZATION_FAILED',
      sleeping(false, 'SANDBOX_MATERIALIZATION_FAILED'),
    ],
    [
      402,
      'INSUFFICIENT_CREDITS',
      {
        kind: 'failed_precondition',
        message: 'INSUFFICIENT_CREDITS.',
        details: {
          reason: 'insufficient_credits',
          cloudCode: 'INSUFFICIENT_CREDITS',
        },
      },
    ],
    [
      429,
      'RATE_LIMITED',
      { kind: 'resource_exhausted', details: { reason: 'rate_limited' } },
    ],
    [403, 'FORBIDDEN', { kind: 'not_found' }],
    [503, 'CORE_UNAVAILABLE', { kind: 'unavailable' }],
  ])('explains a %i %s refusal', async (status, code, payload) => {
    refuseChat('chat-a', status, coded(code));
    await expect(
      create(waking, 'chat-a', { wake: true }),
    ).rejects.toMatchObject({ payload });
    await expect(
      WEB_CORE_TERMINAL_HANDLERS.keepalive(SANDBOX_TERMINALS, browser(7), {
        scope: { chatId: 'chat-a' },
        idleMs: 1_000,
      }),
    ).rejects.toMatchObject({ payload });
  });

  it('keeps the sandbox of an open terminal up', async () => {
    await expect(
      WEB_CORE_TERMINAL_HANDLERS.keepalive(SANDBOX_TERMINALS, browser(7), {
        scope: { chatId: 'chat-a' },
        idleMs: 1_000,
      }),
    ).resolves.toMatchObject({ running: true, extended: true });
    expect(prepared).toEqual(['mutate']);
  });

  it('wakes a sandbox only when the person asked, within their rate limit', async () => {
    await expect(
      create(browser(7), 'chat-a', { wake: true }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        details: { reason: 'wake_proof_required' },
      },
    });
    expect(prepared).toEqual([]);
    const woken = await create(waking, 'chat-a', { wake: true });
    expect(woken.cwdRootId).toBe('root-1');
    await create(waking, 'chat-b');
    const opened = ['wake', 'core wake: true', 'mutate', 'core wake: false'];
    expect(prepared).toEqual(opened);

    while (!consumeTerminalMintRateLimit(USER_ID).limited);
    expect(await create(waking, 'chat-a', { wake: true })).toEqual(woken);
    await expect(
      create(waking, 'chat-a', { key: 'again', wake: true }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'resource_exhausted',
        details: {
          reason: 'rate_limited',
          retryAfterSeconds: expect.any(Number),
        },
      },
    });
    expect(prepared).toEqual(opened);
    await create(browser(7), 'chat-c');
  });
});
