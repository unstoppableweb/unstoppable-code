// CAN-6096: a page-load burst of calls on one web core connection must not
// drain the Prisma pool. Every call's gate transaction takes the connection
// row's FOR UPDATE lock, so they run one at a time; a gate waiting on that
// lock while holding a pooled connection starved every other transaction of
// its pod (P2028, then the client dropped the connection). The pool here
// holds 3, refuses a transaction that waits past its maxWait, and keeps the
// row lock until commit; the gate and its handler are the production ones.

const mockPool = {
  size: 3,
  maxWaitMs: 60,
  inUse: 0,
  maxInUse: 0,
  timeouts: 0,
  waiters: [] as (() => void)[],
  locks: new Map<string, Promise<void>>(),
  /** Connection row ids whose next lock query fails, or never answers. */
  failNext: new Set<number>(),
  hangNext: new Set<number>(),
  /** Connection row ids whose next lock query fails after 150 ms. */
  slowFailNext: new Set<number>(),
};

async function mockStart(): Promise<void> {
  if (mockPool.inUse < mockPool.size) mockPool.inUse += 1;
  else
    await new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        mockPool.waiters.splice(mockPool.waiters.indexOf(grant), 1);
        mockPool.timeouts += 1;
        reject(new Error('Unable to start a transaction in the given time.'));
      }, mockPool.maxWaitMs);
      mockPool.waiters.push(grant);
    });
  mockPool.maxInUse = Math.max(mockPool.maxInUse, mockPool.inUse);
}

function mockEnd(): void {
  const next = mockPool.waiters.shift();
  if (next) next();
  else mockPool.inUse -= 1;
}

const mockConnections = [1, 2].map((id) => ({
  id,
  externalId: `00000000-0000-4000-8000-00000000000${id}`,
  brandId: 'canopy',
  protocolVersion: 1,
  expiresAt: new Date(Date.now() + 3_600_000),
  sessionId: 7,
  userApiKeyId: null,
}));

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      await mockStart();
      let unlock = (): void => {};
      const tx = {
        $queryRaw: async (query: { values: unknown[] }) => {
          const row = mockConnections.find(
            ({ externalId }) => externalId === query.values[0],
          );
          if (!row) return [];
          if (mockPool.hangNext.delete(row.id)) return new Promise(() => {});
          const previous = mockPool.locks.get(row.externalId);
          const mine = new Promise<void>((resolve) => {
            unlock = resolve;
          });
          mockPool.locks.set(
            row.externalId,
            (previous ?? Promise.resolve()).then(() => mine),
          );
          await previous;
          if (mockPool.failNext.delete(row.id))
            throw new Error('statement failed');
          if (mockPool.slowFailNext.delete(row.id)) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            throw new Error('statement timed out');
          }
          return [{ id: row.id }];
        },
        webCoreConnection: {
          // A round trip under the lock.
          findUnique: async ({ where }: { where: { id: number } }) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return mockConnections.find(({ id }) => id === where.id) ?? null;
          },
        },
        webCoreClientLease: { findFirst: async () => null },
      };
      try {
        return await run(tx);
      } finally {
        unlock();
        mockEnd();
      }
    },
  },
}));
jest.mock('@/lib/web-core/manifest', () => ({
  isWebCoreOperation: () => true,
  WEB_CORE_HANDLERS: {
    'core.runtime.health.get': {
      definition: { idempotency: 'inherent' },
      handle: async () => ({ ok: true }),
    },
    // A handler that waits on its upstream, as a cancel waits on Core.
    'core.chat.turn.cancel': {
      definition: { idempotency: 'inherent' },
      handle: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_050));
        return { ok: true };
      },
    },
  },
  webCoreGrants: () => new Set<string>(),
  webCoreRetryAfterTransient: () => undefined,
  webCoreManifestOperations: () => [
    { name: 'core.runtime.health.get', requiredGrants: [], available: true },
    { name: 'core.chat.turn.cancel', requiredGrants: [], available: true },
  ],
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
const mockLogged: { message: string; fields: unknown }[] = [];
jest.mock('@/lib/logger', () => {
  const record =
    () =>
    (message: string, fields: unknown): void => {
      mockLogged.push({ message, fields });
    };
  return {
    loggerFor: () => ({
      info: record(),
      warn: record(),
      error: record(),
      debug: record(),
    }),
  };
});
jest.mock('@/lib/web-core/idempotency', () => ({}));
jest.mock('@/lib/web-core/artifact-uploads', () => ({}));
jest.mock('@/lib/web-core/chat-feed', () => ({}));
jest.mock('@/lib/web-core/pushes', () => ({ enqueueWebCorePush: jest.fn() }));
jest.mock('@/lib/web-core/streams', () => ({
  openWebCoreSubscription: jest.fn(),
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

import { serveWebCoreMessage, type WebCoreSession } from '../connections';

const session = {
  auth: { kind: 'browser', sessionId: 7 },
  brandId: 'canopy',
  principalId: 'user:u-11',
  user: { id: 11, externalId: 'u-11', isAnonymous: false, status: 'ACTIVE' },
  request: new Request('https://canopy.example.com/api/cloud/core'),
} as unknown as WebCoreSession;

const [ONE, TWO] = mockConnections.map(({ externalId }) => externalId);

function call(connectionId: string, id: number) {
  return serveWebCoreMessage(session, connectionId, {
    jsonrpc: '2.0',
    id,
    method: 'core.runtime.health.get',
    params: {},
  });
}

const answer = (id: number) => ({ jsonrpc: '2.0', id, result: { ok: true } });

beforeEach(() => {
  mockLogged.length = 0;
  Object.assign(mockPool, {
    inUse: 0,
    maxInUse: 0,
    timeouts: 0,
    waiters: [],
    locks: new Map(),
    failNext: new Set(),
    hangNext: new Set(),
    slowFailNext: new Set(),
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('web core connection gate keeps the pool (CAN-6096)', () => {
  it('serves a 40-call burst on one connection from one pooled connection', async () => {
    const ids = Array.from({ length: 40 }, (_, id) => id);
    const settled = await Promise.allSettled(ids.map((id) => call(ONE, id)));
    expect(mockPool.timeouts).toBe(0);
    expect(settled).toEqual(
      ids.map((id) => ({ status: 'fulfilled', value: answer(id) })),
    );
    expect(mockPool.maxInUse).toBe(1);
  });

  it('runs the calls of two connections side by side', async () => {
    await expect(
      Promise.all([call(ONE, 1), call(ONE, 2), call(TWO, 3), call(TWO, 4)]),
    ).resolves.toEqual([answer(1), answer(2), answer(3), answer(4)]);
    expect(mockPool.maxInUse).toBe(2);
  });

  it('serves the next call after a gate that failed', async () => {
    mockPool.failNext.add(1);
    const [failed, next] = await Promise.allSettled([
      call(ONE, 1),
      call(ONE, 2),
    ]);
    expect(failed.status).toBe('rejected');
    expect(next).toEqual({ status: 'fulfilled', value: answer(2) });
  });

  it('serves the next call 5 s after a gate that never answers', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    mockPool.hangNext.add(1);
    void call(ONE, 1);
    let next: unknown;
    void call(ONE, 2).then((reply) => {
      next = reply;
    });
    await jest.advanceTimersByTimeAsync(4_900);
    expect(next).toBeUndefined();
    await jest.advanceTimersByTimeAsync(200);
    expect(next).toEqual(answer(2));
  });
});

describe('web core admission timings (CAN-6737)', () => {
  it('logs a call that waited 100 ms or more to be admitted, with its method and timings only', async () => {
    // On the fake clock, as below: a stall on wall time could push the first
    // call past 100 ms and log every call.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const ids = Array.from({ length: 20 }, (_, id) => id);
    const replies = Promise.all(ids.map((id) => call(ONE, id)));
    await jest.advanceTimersByTimeAsync(1_000);
    await replies;
    const admissions = mockLogged.filter(
      ({ message }) => message === 'web core admission',
    );
    // The first calls are admitted at once; the later ones waited behind
    // the connection's earlier gates, each a round trip under the row lock.
    expect(admissions.length).toBeGreaterThan(0);
    expect(admissions.length).toBeLessThan(ids.length);
    const slowest = admissions.at(-1)?.fields;
    expect(Object.keys(Object(slowest)).sort()).toEqual(
      [
        'admissionMs',
        'ahead',
        'flagsMs',
        'gateMs',
        'handlerMs',
        'lockMs',
        'method',
        'queuedMs',
      ].sort(),
    );
    expect(slowest).toMatchObject({
      method: 'core.runtime.health.get',
      ahead: expect.any(Number),
    });
    const { admissionMs, queuedMs, ahead } = Object(slowest) as Record<
      string,
      number
    >;
    expect(admissionMs).toBeGreaterThanOrEqual(100);
    expect(queuedMs).toBeGreaterThan(0);
    expect(ahead).toBeGreaterThan(0);
    // Nothing that names the connection, the person or the session.
    expect(JSON.stringify(admissions)).not.toMatch(
      /00000000-0000-4000-8000|u-11|sessionId/,
    );
  });

  it('logs a call admitted at once whose handler took 1 s or more, so its time is put on the handler', async () => {
    // The timings read performance.now(), which the fake clock drives: on
    // wall time a stalled CI shard put 1.4 s on this call's admission.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const reply = serveWebCoreMessage(session, ONE, {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.chat.turn.cancel',
      params: {},
    });
    await jest.advanceTimersByTimeAsync(1_100);
    await expect(reply).resolves.toEqual(answer(1));
    const [logged] = mockLogged
      .filter(({ message }) => message === 'web core admission')
      .map(({ fields }) => Object(fields) as Record<string, unknown>);
    expect(logged).toMatchObject({ method: 'core.chat.turn.cancel', ahead: 0 });
    expect(Number(logged?.admissionMs)).toBeLessThan(100);
    expect(Number(logged?.handlerMs)).toBeGreaterThanOrEqual(1_000);
  });

  it('logs a slow admission that failed, once, before its error reaches the caller', async () => {
    mockPool.slowFailNext.add(1);
    await expect(call(ONE, 1)).rejects.toThrow();
    const admissions = mockLogged
      .filter(({ message }) => message === 'web core admission')
      .map(({ fields }) => Object(fields) as Record<string, unknown>);
    expect(admissions).toHaveLength(1);
    expect(admissions[0]).toMatchObject({ method: 'core.runtime.health.get' });
    expect(Number(admissions[0]?.admissionMs)).toBeGreaterThanOrEqual(100);
    expect(admissions[0]?.handlerMs).toBeUndefined();
  });
});
