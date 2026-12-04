import { createHmac, randomUUID } from 'node:crypto';
import tokenVectors from '../../../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import {
  DEVICE_RELAY_TOKEN_TTL_MS,
  DeviceRelayTokenClaimsSchema,
  deviceRelayTokenMintedAt,
} from '@canopy/protocol/device-relay';
import { GET as pullRevocations } from '@/app/api/internal/device-relay/revocations/route';
import { POST as revoke } from '@/app/api/v1/device-relay/revocations/route';
import { POST } from '@/app/api/v1/device-relay/token/route';
import { DELETE as revokeCurrentKey } from '@/app/api/v1/[brandNamespace]/desktop-auth/current-key/route';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  readDeviceRelayConfig,
  readDeviceRelayRevocationsSecret,
} from '../config';
import { DEVICE_RELAY_REVOCATION_RETENTION_MS } from '../revocations';
import { prisma } from '@/lib/prisma';
import { mintDeviceRelayToken, signDeviceRelayToken } from '../token';
import { mintHostedDeviceRelayToken } from '../hosted-token';
import { isRemoteControlRequestOriginTrusted } from '../request-origin';
import { checkRemoteControlAdmissionEntitlement } from '@/lib/remote-control-entitlement';
import { rememberRelayInstall } from '../install-binding';

jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  internalRoute: (_name: string, handler: unknown) => handler,
}));

type MockRow = Record<string, unknown> & { id: number; userId: number };

/** What the fake waits for a lock under the service's 2 s lock_timeout. */
const LOCK_WAIT_MS = 200;
type MockWhere = Record<string, unknown>;

/**
 * The database the revocation service sees: its clock and a small fake of
 * the Prisma calls it makes. Every call yields, so concurrent requests
 * interleave as they would on a real database; the advisory lock is the
 * only thing that serializes them.
 */
const mockDb = {
  now: 0,
  nextId: 1,
  tables: {} as Record<string, MockRow[]>,
  /** Per lock key: the exclusive holders' chain, and the shared holders. */
  locks: new Map<string, Promise<void>>(),
  readers: new Map<string, Set<Promise<void>>>(),
  /** Milliseconds the database clock moves on each read. */
  clockStep: 0,
  /** Connections in use now (transactions and root deletes), and the peak. */
  openConnections: 0,
  maxOpenConnections: 0,
  /** While set, root deletes (the expiry cleanup) wait for it. */
  holdCleanup: null as Promise<void> | null,
  /** While set, runs after an API key lookup and before it answers. */
  onKeyCheck: null as (() => Promise<void>) | null,
  /** While set, runs after a device cutoff lookup and before it answers. */
  onCutoffLookup: null as (() => Promise<void>) | null,
  /** Transactions that fail to start with Prisma's P2028, then succeed. */
  failTransactionStarts: 0,
  /** While set, runs after a device cutoff count or forward update. */
  onCutoffStep: null as ((step: 'counted' | 'updated') => Promise<void>) | null,
  /** Milliseconds a lock wait under `lock_timeout = '2s'` lasts here. */
  lockWaitMs: LOCK_WAIT_MS,
};

jest.mock('@/lib/prisma', () => {
  const tick = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const value = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);
  const matches = (row: MockRow, where: MockWhere = {}): boolean =>
    Object.entries(where).every(([field, expected]) => {
      if (field.includes('_') && typeof expected === 'object') {
        return matches(row, expected as MockWhere);
      }
      const actual = value(row[field]);
      if (expected === null) return actual === null || actual === undefined;
      if (typeof expected === 'object' && !(expected instanceof Date)) {
        const op = expected as Record<string, unknown>;
        const n = Number(actual);
        return (
          (op.lt === undefined || n < Number(value(op.lt))) &&
          (op.lte === undefined || n <= Number(value(op.lte))) &&
          (op.gt === undefined || n > Number(value(op.gt))) &&
          (op.gte === undefined || n >= Number(value(op.gte))) &&
          (op.in === undefined || (op.in as unknown[]).includes(actual))
        );
      }
      return actual === value(expected);
    });
  const table = (name: string) => {
    const rows = (): MockRow[] => (mockDb.tables[name] ??= []);
    const project = (row: MockRow) => ({
      ...row,
      user: { externalId: `account-${row.userId}` },
    });
    return {
      findUnique: async ({ where }: { where: MockWhere }) => {
        await tick();
        const row = rows().find((r) => matches(r, where));
        if (name === 'userApiKey' && mockDb.onKeyCheck !== null)
          await mockDb.onKeyCheck();
        if (name === 'deviceRelayRevocation' && mockDb.onCutoffLookup !== null)
          await mockDb.onCutoffLookup();
        return row === undefined ? null : project(row);
      },
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where?: MockWhere;
        orderBy?: Record<string, 'asc' | 'desc'>;
        take?: number;
      }) => {
        await tick();
        // Postgres returns rows in no particular order without one.
        if (orderBy === undefined) throw new Error('findMany without orderBy');
        const [field, direction] = Object.entries(orderBy)[0] ?? ['id', 'asc'];
        return rows()
          .filter((r) => matches(r, where))
          .sort((a, b) => {
            const d = Number(value(a[field])) - Number(value(b[field]));
            return direction === 'asc' ? d : -d;
          })
          .slice(0, take)
          .map(project);
      },
      count: async ({ where }: { where?: MockWhere }) => {
        await tick();
        const counted = rows().filter((r) => matches(r, where)).length;
        if (name === 'deviceRelayRevocation' && mockDb.onCutoffStep !== null)
          await mockDb.onCutoffStep('counted');
        return counted;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        await tick();
        const row: MockRow = {
          createdAt: new Date(mockDb.now),
          ...data,
          id: mockDb.nextId++,
          userId: Number(data.userId),
        };
        rows().push(row);
        return row;
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: MockWhere;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        await tick();
        const row = rows().find((r) => matches(r, where));
        if (row !== undefined) return Object.assign(row, update);
        const created: MockRow = {
          ...create,
          id: mockDb.nextId++,
          userId: Number(create.userId),
        };
        rows().push(created);
        return created;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where?: MockWhere;
        data: Record<string, unknown>;
      }) => {
        await tick();
        const hit = rows().filter((r) => matches(r, where));
        for (const row of hit) Object.assign(row, data);
        if (name === 'deviceRelayRevocation' && mockDb.onCutoffStep !== null)
          await mockDb.onCutoffStep('updated');
        return { count: hit.length };
      },
      deleteMany: async ({ where }: { where?: MockWhere }) => {
        await tick();
        const before = rows().length;
        mockDb.tables[name] = rows().filter((r) => !matches(r, where));
        return { count: before - rows().length };
      },
    };
  };
  const client = () => ({
    $queryRaw: async (strings: TemplateStringsArray) => {
      // The one clock read the service makes, as epoch ms (TimeZone-free).
      if (
        strings.join('?') !==
        'SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms'
      )
        throw new Error(`Unexpected query: ${strings.join('?')}`);
      mockDb.now += mockDb.clockStep;
      return [{ ms: BigInt(mockDb.now) }];
    },
    deviceRelayRevocation: table('deviceRelayRevocation'),
    deviceRelayRevocationRequest: table('deviceRelayRevocationRequest'),
    userApiKey: table('userApiKey'),
  });
  const connect = (): void => {
    mockDb.openConnections += 1;
    mockDb.maxOpenConnections = Math.max(
      mockDb.maxOpenConnections,
      mockDb.openConnections,
    );
  };
  // Outside a transaction, a delete takes its own pooled connection.
  const rootTable = (name: string) => {
    const inner = table(name);
    return {
      ...inner,
      deleteMany: async (args: { where?: MockWhere }) => {
        connect();
        try {
          await mockDb.holdCleanup;
          return await inner.deleteMany(args);
        } finally {
          mockDb.openConnections -= 1;
        }
      },
    };
  };
  return {
    prisma: {
      ...client(),
      deviceRelayRevocation: rootTable('deviceRelayRevocation'),
      deviceRelayRevocationRequest: rootTable('deviceRelayRevocationRequest'),
      userApiKey: rootTable('userApiKey'),
      $transaction: async <T>(
        run: (
          tx: ReturnType<typeof client> & { $executeRaw: unknown },
        ) => Promise<T>,
      ) => {
        if (mockDb.failTransactionStarts > 0) {
          mockDb.failTransactionStarts -= 1;
          throw Object.assign(
            new Error(
              'Transaction API error: Unable to start a transaction in the given time.',
            ),
            { name: 'TransactionManagerError', code: 'P2028' },
          );
        }
        const releases: (() => void)[] = [];
        let lockTimeoutMs: number | null = null;
        const $executeRaw = async (
          sql: TemplateStringsArray,
          ...values: unknown[]
        ) => {
          // Only the exact statements the service runs are understood.
          const text = sql.join('?');
          if (text === "SET LOCAL lock_timeout = '2s'") {
            // The statement must say 2 s; the wait is scaled down here.
            lockTimeoutMs = mockDb.lockWaitMs;
            return 0;
          }
          const shared =
            text ===
            'SELECT pg_advisory_xact_lock_shared(hashtextextended(?, 0))';
          if (
            !shared &&
            text !== 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))'
          )
            throw new Error(`Unexpected raw SQL: ${text}`);
          const lockKey = String(values[0]);
          if (
            !/^device-relay-(revocations|cutoffs|sign-out-cutoffs):\d+$/.test(
              lockKey,
            )
          )
            throw new Error(`Unexpected lock key: ${lockKey}`);
          let release = (): void => undefined;
          const mine = new Promise<void>((resolve) => {
            release = resolve;
          });
          releases.push(release);
          const tail = mockDb.locks.get(lockKey) ?? Promise.resolve();
          const readers = mockDb.readers.get(lockKey) ?? new Set();
          mockDb.readers.set(lockKey, readers);
          let held: Promise<unknown>;
          if (shared) {
            // Waits for exclusive holders only, and holds off later ones.
            held = tail;
            readers.add(mine);
            void mine.then(() => readers.delete(mine));
          } else {
            held = Promise.all([tail, ...readers]);
            mockDb.locks.set(
              lockKey,
              held.then(() => mine),
            );
          }
          if (lockTimeoutMs === null) await held;
          else {
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              held,
              new Promise((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      Object.assign(new Error('lock timeout'), {
                        code: '55P03',
                      }),
                    ),
                  lockTimeoutMs ?? 0,
                );
              }),
            ]).finally(() => clearTimeout(timer));
          }
          return 0;
        };
        connect();
        try {
          return await run({ ...client(), $executeRaw });
        } finally {
          mockDb.openConnections -= 1;
          for (const release of releases) release();
        }
      },
    },
  };
});
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
  isGuestPrincipal: (user: CurrentCanopyApiUser) =>
    user.isAnonymous || user.apiKeySource === 'GUEST',
}));
jest.mock('@/lib/session-user', () => ({ getCurrentSessionUser: jest.fn() }));
jest.mock('../config', () => ({
  readDeviceRelayConfig: jest.fn(),
  readDeviceRelayRevocationsSecret: jest.fn(),
}));
jest.mock('../install-binding', () => ({ rememberRelayInstall: jest.fn() }));
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: jest.fn(),
}));
const mockRelayWarn = jest.fn();
jest.mock('@/lib/logger', () => {
  const actual = jest.requireActual('@/lib/logger');
  return {
    ...actual,
    loggerFor: (scope: string, meta?: Record<string, unknown>) => {
      const logger = actual.loggerFor(scope, meta);
      return scope === 'device-relay'
        ? Object.assign(Object.create(logger), {
            warn: (...args: unknown[]) => mockRelayWarn(...args),
          })
        : logger;
    },
  };
});
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: async () => ({}),
}));
jest.mock('@/lib/auth-origins', () => ({
  authTrustedOrigins: () => ['https://app.example.test'],
}));

const deviceId = Buffer.alloc(16).toString('base64url');
const config = {
  relayUrl: 'wss://relay.example.test/v2/connect',
  secret: 'test-secret',
};

function request(kind?: string, headers: HeadersInit = {}): Request {
  return new Request('https://app.example.test/api/v1/device-relay/token', {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceId, ...(kind === undefined ? {} : { kind }) }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.now = 1_800_000_000_000;
  mockDb.tables = {};
  mockDb.locks = new Map();
  mockDb.readers = new Map();
  mockDb.clockStep = 0;
  mockRelayWarn.mockClear();
  // The signed-in desktop's key exists until a test revokes it.
  mockDb.tables.userApiKey = [
    { id: apiUser.apiKeyId, userId: apiUser.id, source: apiUser.apiKeySource },
  ];
  mockDb.openConnections = 0;
  mockDb.maxOpenConnections = 0;
  mockDb.holdCleanup = null;
  mockDb.onKeyCheck = null;
  mockDb.onCutoffLookup = null;
  mockDb.onCutoffStep = null;
  mockDb.failTransactionStarts = 0;
  mockDb.lockWaitMs = LOCK_WAIT_MS;
  mockDb.nextId = 1;
  jest.mocked(readDeviceRelayRevocationsSecret).mockReturnValue(null);
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: false, status: 401, error: 'Invalid API key' });
  // Full session shape is unnecessary at this transport boundary: only the
  // fields consumed by the route are projected from a successful auth read.
  jest.mocked(getCurrentSessionUser).mockImplementation(async () => ({
    ok: true,
    user: {
      id: 1,
      externalId: 'account-1',
      name: 'Person',
      email: 'person@example.test',
      image: null,
      role: 'DEVELOPER',
      status: 'ACTIVE',
      emailVerified: true,
      twoFactorEnabled: false,
      isAnonymous: false,
      inviteLimit: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      personalOrganizationId: 1,
      personalOrganizationExternalId: 'org',
      organizationExternalIds: ['org'],
      organizationTeamExternalIds: [],
    },
  }));
  jest.mocked(readDeviceRelayConfig).mockReturnValue(config);
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
});

it('preserves legacy signed bytes and appends kind after the existing claims', () => {
  for (const kind of [
    undefined,
    'desktop',
    'mobile',
    'browser',
    'hosted',
  ] as const) {
    const claims = {
      v: 1 as const,
      userId: 'user',
      deviceId,
      expiresAt: 1700000000000,
      ...(kind ? { kind } : {}),
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const expected =
      payload +
      '.' +
      createHmac('sha256', config.secret).update(payload).digest('base64url');
    expect(signDeviceRelayToken(claims, config.secret)).toBe(expected);
    expect(
      DeviceRelayTokenClaimsSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString()),
      ),
    ).toEqual(claims);
  }
  expect(
    mintDeviceRelayToken({
      userId: 'u',
      deviceId,
      kind: 'browser',
      config,
      now: 1000,
    }).expiresAt,
  ).toBe(new Date(601000).toISOString());
});

it.each(['hosted', 'unknown'])(
  'refuses public %s minting before authentication',
  async (kind) => {
    const response = await POST(request(kind));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('invalid_request');
    expect(getCurrentSessionUser).not.toHaveBeenCalled();
    expect(getCurrentCanopyApiUser).not.toHaveBeenCalled();
  },
);

it.each([undefined, 'desktop'])(
  'never substitutes a session for desktop API-key authentication (%s)',
  async (kind) => {
    expect(
      (
        await POST(
          request(kind, {
            cookie: 'session',
            authorization: 'Bearer mobile-session',
          }),
        )
      ).status,
    ).toBe(401);
    expect(getCurrentSessionUser).not.toHaveBeenCalled();
  },
);

it('requires exact browser origin and strips bearer before cookie authentication', async () => {
  for (const origin of [
    undefined,
    'null',
    'https://attacker.test',
    'https://app.example.test/',
  ]) {
    const headers: Record<string, string> = origin ? { origin } : {};
    const response = await POST(request('browser', headers));
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('origin_mismatch');
  }
  const response = await POST(
    request('browser', {
      origin: 'https://app.example.test',
      authorization: 'Bearer api-key',
      cookie: 'session',
    }),
  );
  expect(response.status).toBe(200);
  const authenticated = jest.mocked(getCurrentSessionUser).mock.calls[0]?.[0];
  expect(authenticated?.headers.get('authorization')).toBeNull();
  expect(authenticated?.headers.get('cookie')).toBe('session');
  expect(getCurrentCanopyApiUser).not.toHaveBeenCalled();
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('requires mobile bearer, excludes cookies and mints only mobile authority', async () => {
  expect((await POST(request('mobile', { cookie: 'session' }))).status).toBe(
    401,
  );
  const response = await POST(
    request('mobile', {
      authorization: 'Bearer session',
      cookie: 'other-session',
    }),
  );
  expect(response.status).toBe(200);
  const authenticated = jest.mocked(getCurrentSessionUser).mock.calls[0]?.[0];
  expect(authenticated?.headers.get('cookie')).toBeNull();
  expect(authenticated?.headers.get('authorization')).toBe('Bearer session');
  const { token } = await response.json();
  const claims = JSON.parse(
    Buffer.from(token.split('.')[0], 'base64url').toString(),
  );
  expect(claims).toMatchObject({ userId: 'account-1', kind: 'mobile' });
});

it('returns distinct entitlement, session and configuration refusals', async () => {
  const browser = () =>
    request('browser', {
      origin: 'https://app.example.test',
      cookie: 'session',
    });
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('denied');
  expect((await (await POST(browser())).json()).code).toBe(
    'entitlement_denied',
  );
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('unavailable');
  expect((await (await POST(browser())).json()).code).toBe(
    'entitlement_unavailable',
  );
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
  jest.mocked(readDeviceRelayConfig).mockReturnValue(null);
  expect((await (await POST(browser())).json()).code).toBe(
    'device_relay_not_configured',
  );
  jest.mocked(getCurrentSessionUser).mockResolvedValue({
    ok: false,
    response: new Response(null, { status: 401 }),
  });
  expect((await (await POST(browser())).json()).code).toBe('unauthorized');
});

const apiUser: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
  id: 1,
  externalId: 'account-1',
  name: 'User',
  email: 'u@example.test',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: 1,
  personalOrganizationExternalId: 'org',
  organizationIds: [1],
  organizationTeamIds: [],
  organizationExternalIds: ['org'],
  organizationTeamExternalIds: [],
};

it('keeps desktop minting entitlement-free and rejects guest/service credentials', async () => {
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: true, user: apiUser });
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(checkRemoteControlAdmissionEntitlement).not.toHaveBeenCalled();
  for (const restricted of [
    { ...apiUser, isAnonymous: true },
    { ...apiUser, isServiceAccount: true },
    { ...apiUser, apiKeySource: 'GUEST' as const },
  ]) {
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValue({ ok: true, user: restricted });
    expect((await (await POST(request())).json()).code).toBe(
      'personal_account_required',
    );
  }
});

it.each(['0f8c5e3a-6b1d-4c2e-9a7f-3d5b8e1c2a4f', 'legacy-portal-client'])(
  'accepts a desktop install ID (%s) without making it a token claim',
  async (installId) => {
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValue({ ok: true, user: apiUser });
    const response = await POST(
      new Request('https://app.example.test/api/v1/device-relay/token', {
        method: 'POST',
        body: JSON.stringify({ deviceId, kind: 'desktop', installId }),
      }),
    );
    expect(response.status).toBe(200);
    const { token } = await response.json();
    const claims = JSON.parse(
      Buffer.from(token.split('.')[0], 'base64url').toString(),
    );
    expect(claims).toEqual({
      v: 1,
      userId: 'account-1',
      deviceId,
      kind: 'desktop',
      expiresAt: expect.any(Number),
    });
    expect(rememberRelayInstall).toHaveBeenCalledWith(1, installId, deviceId);
  },
);

it('rechecks hosted entitlement and configuration on every private mint', async () => {
  // A pod clock ahead of the database doesn't move the mint time (CAN-7468).
  jest.spyOn(Date, 'now').mockReturnValue(mockDb.now + 7 * MINUTE);
  const first = await mintHostedDeviceRelayToken(apiUser, deviceId);
  jest.mocked(Date.now).mockRestore();
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error('Hosted mint failed');
  const claims = JSON.parse(
    Buffer.from(first.token.token.split('.')[0] ?? '', 'base64url').toString(),
  );
  expect(claims.kind).toBe('hosted');
  expect(claims.expiresAt).toBe(mockDb.now + DEVICE_RELAY_TOKEN_TTL_MS);
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('denied');
  expect(await mintHostedDeviceRelayToken(apiUser, deviceId)).toEqual({
    ok: false,
    code: 'entitlement_denied',
  });
  expect(checkRemoteControlAdmissionEntitlement).toHaveBeenCalledTimes(2);
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
  jest.mocked(readDeviceRelayConfig).mockReturnValueOnce(null);
  expect(await mintHostedDeviceRelayToken(apiUser, deviceId)).toEqual({
    ok: false,
    code: 'device_relay_not_configured',
  });
  expect(
    await mintHostedDeviceRelayToken(
      { ...apiUser, isServiceAccount: true },
      deviceId,
    ),
  ).toEqual({ ok: false, code: 'personal_account_required' });
});

it('matches the token vectors verified by the real relay', () => {
  for (const vector of tokenVectors) {
    expect(
      signDeviceRelayToken(
        DeviceRelayTokenClaimsSchema.parse(vector.claims),
        vector.secret,
      ),
    ).toBe(vector.token);
  }
});

it('uses the trusted deployment resolver without accepting arbitrary forwarded origins', () => {
  expect(
    isRemoteControlRequestOriginTrusted(
      new Request('http://internal:3000/api/v1/device-relay/token', {
        headers: {
          origin: 'https://app.example.test',
          'x-forwarded-host': 'app.example.test',
          'x-forwarded-proto': 'https',
        },
      }),
    ),
  ).toBe(true);
  for (const headers of [
    {
      origin: 'https://attacker.test',
      'x-forwarded-host': 'attacker.test',
      'x-forwarded-proto': 'https',
    },
    {
      origin: 'https://app.example.test',
      'x-forwarded-host': 'attacker.test',
      'x-forwarded-proto': 'https',
    },
    {
      origin: 'https://app.example.test',
      'x-forwarded-host': 'app.example.test',
      'x-forwarded-proto': 'http',
    },
  ]) {
    expect(
      isRemoteControlRequestOriginTrusted(
        new Request('http://internal:3000/api/v1/device-relay/token', {
          headers,
        }),
      ),
    ).toBe(false);
  }
});

// --- CAN-7468: revoked relay tokens -----------------------------------------

const REVOCATIONS_SECRET = 'r'.repeat(40);
const MINUTE = 60_000;

function claimsOf(token: string): { expiresAt: number } {
  const [payload] = token.split('.');
  return DeviceRelayTokenClaimsSchema.parse(
    JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()),
  );
}

function revocationRequest(
  body: unknown = { deviceId, idempotencyKey: randomUUID() },
): Request {
  return new Request(
    'https://app.example.test/api/v1/device-relay/revocations',
    { method: 'POST', body: JSON.stringify(body) },
  );
}

function pull(authorization?: string, after?: number): Promise<Response> {
  return pullRevocations(
    new Request(
      `http://internal:3000/api/internal/device-relay/revocations${after === undefined ? '' : `?after=${after}`}`,
      authorization === undefined ? {} : { headers: { authorization } },
    ),
  );
}

interface ListedPage {
  revocations: { userId: string; deviceId: string; revokedAt: number }[];
  nextAfter?: number | null;
}

async function page(after?: number): Promise<ListedPage> {
  jest
    .mocked(readDeviceRelayRevocationsSecret)
    .mockReturnValue(REVOCATIONS_SECRET);
  const response = await pull(`Bearer ${REVOCATIONS_SECRET}`, after);
  expect(response.status).toBe(200);
  return (await response.json()) as ListedPage;
}

/** Every listed revocation, following the pages. */
async function listed(): Promise<ListedPage['revocations']> {
  const all: ListedPage['revocations'] = [];
  let after: number | undefined;
  for (;;) {
    const next = await page(after);
    all.push(...next.revocations);
    if (next.nextAfter === null || next.nextAfter === undefined) return all;
    after = next.nextAfter;
  }
}

/** A device ID for `index`: 22 base64url characters. */
function deviceNumber(index: number): string {
  return Buffer.alloc(16, 0)
    .fill(index % 256, 0, 1)
    .fill(Math.floor(index / 256), 1, 2)
    .toString('base64url');
}

function revokeDevice(
  id: string,
  key: string = randomUUID(),
): Promise<Response> {
  return revoke(revocationRequest({ deviceId: id, idempotencyKey: key }));
}

function signedInDesktop(): void {
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: true, user: apiUser });
}

it('stamps mint time and revocations from the database clock, so a token minted before a revocation is listed as revoked', async () => {
  signedInDesktop();
  jest.spyOn(Date, 'now').mockReturnValue(mockDb.now + 7 * MINUTE);
  const minted = await (await POST(request())).json();
  jest.mocked(Date.now).mockRestore();
  const claims = claimsOf(minted.token);
  expect(claims.expiresAt).toBe(mockDb.now + DEVICE_RELAY_TOKEN_TTL_MS);

  mockDb.now += 1;
  expect((await revoke(revocationRequest())).status).toBe(204);
  const [entry] = await listed();
  expect(entry).toEqual({
    userId: 'account-1',
    deviceId,
    revokedAt: mockDb.now,
  });
  expect(deviceRelayTokenMintedAt(claims)).toBeLessThanOrEqual(
    entry?.revokedAt ?? 0,
  );
});

it('lists a revocation for its whole 24 h retention and treats a replayed key as a no-op', async () => {
  signedInDesktop();
  const body = { deviceId, idempotencyKey: randomUUID() };
  expect((await revoke(revocationRequest(body))).status).toBe(204);
  const revokedAt = mockDb.now;

  // The computer signs in again, and the original request is retried late.
  mockDb.now += 30 * MINUTE;
  const fresh = claimsOf((await (await POST(request())).json()).token);
  mockDb.now += 10 * MINUTE;
  expect((await revoke(revocationRequest(body))).status).toBe(204);
  expect(await listed()).toEqual([
    { userId: 'account-1', deviceId, revokedAt },
  ]);
  expect(deviceRelayTokenMintedAt(fresh)).toBeGreaterThan(revokedAt);

  mockDb.now = revokedAt + DEVICE_RELAY_REVOCATION_RETENTION_MS - 1;
  expect(await listed()).toHaveLength(1);
  mockDb.now = revokedAt + DEVICE_RELAY_REVOCATION_RETENTION_MS + 1;
  expect(await listed()).toEqual([]);
});

it('replays a retried request as a no-op even after the account fills up, so a device that signed in again stays connected', async () => {
  signedInDesktop();
  const original = randomUUID();
  expect((await revokeDevice(deviceId, original)).status).toBe(204);
  const revokedAt = mockDb.now;
  mockDb.now += DEVICE_RELAY_TOKEN_TTL_MS + 1;
  for (let i = 1; i < 64; i += 1)
    expect((await revokeDevice(deviceNumber(i))).status).toBe(204);
  // A 65th device is refused; it must not push the first request's key out.
  expect((await revokeDevice(deviceNumber(64))).status).toBe(429);
  // The computer signs in again; the first request is retried late.
  mockDb.now += 10 * MINUTE;
  expect((await revokeDevice(deviceId, original)).status).toBe(204);
  const mine = (await listed()).filter((entry) => entry.deviceId === deviceId);
  expect(mine).toEqual([{ userId: 'account-1', deviceId, revokedAt }]);
});

it('counts distinct devices toward the cap, so revoking one device again never blocks another', async () => {
  signedInDesktop();
  for (let i = 0; i < 70; i += 1)
    expect((await revokeDevice(deviceId)).status).toBe(204);
  expect((await revokeDevice(deviceNumber(1))).status).toBe(204);
  expect(await listed()).toHaveLength(2);
});

it('keeps concurrent requests within the device cap', async () => {
  signedInDesktop();
  for (let i = 0; i < 63; i += 1)
    expect((await revokeDevice(deviceNumber(i))).status).toBe(204);
  const statuses = (
    await Promise.all([
      revokeDevice(deviceNumber(100)),
      revokeDevice(deviceNumber(101)),
    ])
  ).map((response) => response.status);
  expect(statuses.sort()).toEqual([204, 429]);
  expect(await listed()).toHaveLength(64);
});

it('answers 503 rather than wait more than 2 s for the account, so waiting requests cannot hold the pool', async () => {
  signedInDesktop();
  // Another transaction holds this account's lock and doesn't finish.
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise(() => undefined),
  );
  const startedAt = Date.now();
  const response = await Promise.race([
    revokeDevice(deviceNumber(0)),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
  ]);
  expect(response?.status).toBe(503);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LOCK_WAIT_MS - 5);
  expect(await listed()).toEqual([]);
}, 10_000);

it("holds at most one pooled connection for one account's mints waiting behind a revoke, and refuses the rest as busy", async () => {
  signedInDesktop();
  // The revoke holds the lock until released, not past the mints' wait.
  mockDb.lockWaitMs = 10_000;
  let release = (): void => undefined;
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const mints = Promise.all(Array.from({ length: 8 }, () => POST(request())));
  let waiting = -1;
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    waiting = mockDb.openConnections;
  } finally {
    // Drain, so later cases start with an idle account.
    release();
  }
  const statuses = (await mints).map((response) => response.status).sort();
  // One mint waits on the lock; four more wait without a connection.
  expect(waiting).toBeLessThanOrEqual(1);
  expect(statuses).toEqual([200, 200, 200, 200, 200, 503, 503, 503]);
});

it('gives up a desktop mint as busy after 2 s behind a held revoke, freeing its connection', async () => {
  signedInDesktop();
  let release = (): void => undefined;
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const startedAt = Date.now();
  const mint = POST(request());
  let response: Response | null = null;
  let open = -1;
  try {
    response = await Promise.race([
      mint,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);
    open = mockDb.openConnections;
  } finally {
    release();
    await mint;
  }
  expect(response?.status).toBe(503);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LOCK_WAIT_MS - 5);
  // The fake's own count: the service holds no connection outside its
  // transaction. It can't show the real pool's release after a 55P03.
  expect(open).toBe(0);
}, 10_000);

it('runs one revoke per account at a time on a pod, so waiting requests hold no pooled connection', async () => {
  signedInDesktop();
  const statuses = (
    await Promise.all(
      [0, 1, 2, 3, 4, 5].map((i) => revokeDevice(deviceNumber(i))),
    )
  ).map((response) => response.status);
  // One runs and four wait; a sixth is refused rather than queued.
  expect(statuses.sort()).toEqual([204, 204, 204, 204, 204, 503]);
  // The expiry sweep after a commit runs outside the gate: one per pod.
  expect(mockDb.maxOpenConnections).toBeLessThanOrEqual(2);
  expect(await listed()).toHaveLength(5);
});

it('never makes one account wait on another account', async () => {
  // Account 1's lock is held elsewhere; account 2 goes ahead at once.
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise(() => undefined),
  );
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValueOnce({ ok: true, user: apiUser })
    .mockResolvedValueOnce({
      ok: true,
      user: { ...apiUser, id: 2, externalId: 'account-2' },
    });
  const blocked = revokeDevice(deviceNumber(0));
  const startedAt = Date.now();
  expect((await revokeDevice(deviceNumber(1))).status).toBe(204);
  expect(Date.now() - startedAt).toBeLessThan(LOCK_WAIT_MS);
  expect((await blocked).status).toBe(503);
}, 10_000);

it("removes every account's expired rows after a revoke, even with no relay pulling", async () => {
  signedInDesktop();
  const expired = new Date(
    mockDb.now - DEVICE_RELAY_REVOCATION_RETENTION_MS - 1,
  );
  mockDb.tables.deviceRelayRevocation = [
    {
      id: mockDb.nextId++,
      userId: 2,
      deviceId: deviceNumber(9),
      revokedAt: expired,
    },
  ];
  mockDb.tables.deviceRelayRevocationRequest = [
    {
      id: mockDb.nextId++,
      userId: 2,
      idempotencyKey: randomUUID(),
      createdAt: expired,
    },
  ];
  expect((await revokeDevice(deviceNumber(0))).status).toBe(204);
  await sweepSettled();
  expect(mockDb.tables.deviceRelayRevocation.map((row) => row.userId)).toEqual([
    apiUser.id,
  ]);
  expect(
    mockDb.tables.deviceRelayRevocationRequest.map((row) => row.userId),
  ).toEqual([apiUser.id]);
});

it("answers a revoke without waiting on the expiry sweep, so another account's rows never delay it", async () => {
  signedInDesktop();
  let release = (): void => undefined;
  mockDb.holdCleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoked = revokeDevice(deviceNumber(0));
  let status: number | null = null;
  try {
    status =
      (
        await Promise.race([
          revoked,
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), 1_000),
          ),
        ])
      )?.status ?? null;
  } finally {
    release();
    mockDb.holdCleanup = null;
    await revoked;
    await sweepSettled();
  }
  expect(status).toBe(204);
});

it('runs no cleanup for a replayed request', async () => {
  // Core flow: a replayed idempotency key runs no expiry sweep, as attempt 4
  // required; another account's expired row shows it.
  signedInDesktop();
  const key = randomUUID();
  expect((await revokeDevice(deviceNumber(0), key)).status).toBe(204);
  await sweepSettled();
  // Another account's expired row: only a recorded revoke's sweep removes it.
  mockDb.tables.deviceRelayRevocation.push({
    id: mockDb.nextId++,
    userId: 2,
    deviceId: deviceNumber(9),
    revokedAt: new Date(mockDb.now - DEVICE_RELAY_REVOCATION_RETENTION_MS - 1),
  });
  const before = mockDb.tables.deviceRelayRevocation.map((row) => ({ ...row }));
  expect((await revokeDevice(deviceNumber(0), key)).status).toBe(204);
  await sweepSettled();
  // The replay leaves its cutoff and every other row as they were.
  expect(mockDb.tables.deviceRelayRevocation).toEqual(before);
});

it('answers the first page of the pull without waiting for the expiry cleanup', async () => {
  signedInDesktop();
  expect((await revokeDevice(deviceNumber(0))).status).toBe(204);
  // The POST's own sweep must not hold the single-flight guard for GET's.
  await sweepSettled();
  let release = (): void => undefined;
  mockDb.holdCleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const first = await Promise.race([
      page(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    expect(first?.revocations).toHaveLength(1);
    // GET's own sweep started and is still held: GET didn't wait for it.
    for (let i = 0; i < 50 && mockDb.openConnections === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockDb.openConnections).toBe(1);
  } finally {
    release();
    mockDb.holdCleanup = null;
    // Let the released cleanup finish before the next case.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

it('keeps the revoke and answers 204 when the cleanup after it fails', async () => {
  signedInDesktop();
  const cleanup = jest
    .spyOn(prisma.deviceRelayRevocation, 'deleteMany')
    .mockRejectedValue(new Error('database unavailable'));
  try {
    expect((await revokeDevice(deviceNumber(0))).status).toBe(204);
    await sweepSettled();
  } finally {
    cleanup.mockRestore();
  }
  // Read the table, not the pull, whose own cleanup would hit the spy.
  expect(
    mockDb.tables.deviceRelayRevocation?.map((row) => row.deviceId),
  ).toEqual([deviceNumber(0)]);
});

const oauthUser: CurrentCanopyApiUser = {
  ...apiUser,
  apiKeySource: 'OAUTH_DESKTOP',
};

/** Lets an unawaited expiry sweep finish. */
function sweepSettled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function signedInOAuthDesktop(): void {
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: true, user: oauthUser });
  mockDb.tables.userApiKey = [
    { id: oauthUser.apiKeyId, userId: oauthUser.id, source: 'OAUTH_DESKTOP' },
  ];
}

function revokeKey(body?: unknown): Promise<Response> {
  return revokeCurrentKey(
    new Request(
      'https://app.example.test/api/v1/canopy/desktop-auth/current-key',
      {
        method: 'DELETE',
        ...(body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
      },
    ),
    { params: Promise.resolve({ brandNamespace: 'canopy' }) },
  );
}

it("revokes an OAuth key and its relay device in one step, so the key can't mint after the cutoff", async () => {
  signedInOAuthDesktop();
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  expect(await listed()).toEqual([
    { userId: 'account-1', deviceId, revokedAt: mockDb.now },
  ]);
  // A request that authenticated before the revoke still can't mint.
  mockDb.now += 1;
  expect((await POST(request())).status).toBe(401);
});

it('orders a mint racing the key revoke: refused, or stamped at or before the cutoff', async () => {
  signedInOAuthDesktop();
  mockDb.clockStep = 1;
  const [minted, revoked] = await Promise.all([
    POST(request()),
    revokeKey({ relayDeviceId: deviceId }),
  ]);
  expect(revoked.status).toBe(204);
  const [cutoff] = await listed();
  expect(cutoff?.deviceId).toBe(deviceId);
  if (minted.status === 200) {
    const { token } = await minted.json();
    expect(deviceRelayTokenMintedAt(claimsOf(token))).toBeLessThanOrEqual(
      cutoff?.revokedAt ?? 0,
    );
  } else expect(minted.status).toBe(401);
});

it('stamps a mint that saw the key at or before the cutoff of a busy sign-out that deleted it', async () => {
  signedInOAuthDesktop();
  mockDb.clockStep = 1;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    mockDb.onKeyCheck = () => {
      mockDb.onKeyCheck = null;
      resolve();
      return new Promise((done) => {
        release = done;
      });
    };
  });
  // The mint holds the lock shared, has seen the key, and waits.
  const minting = POST(request());
  await held;
  try {
    // So the sign-out waits twice, then deletes the key without the lock.
    expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
    expect(mockDb.tables.userApiKey).toEqual([]);
  } finally {
    // Free the account's mint queue even if an assertion failed.
    release();
  }
  const minted = await minting;
  expect(minted.status).toBe(200);
  const [cutoff] = await listed();
  expect(cutoff?.deviceId).toBe(deviceId);
  const { token } = await minted.json();
  expect(deviceRelayTokenMintedAt(claimsOf(token))).toBeLessThanOrEqual(
    cutoff?.revokedAt ?? 0,
  );
}, 15_000);

it('deletes the key and records its cutoff when the sign-out transaction cannot start in time', async () => {
  // Core flow: a P2028 reaches the key-first fallback through
  // isTransactionTimeout, which the 55P03 lock-wait cases don't exercise.
  signedInOAuthDesktop();
  // Both locked attempts fail to start (pool saturated): the key-first path runs.
  mockDb.failTransactionStarts = 2;
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  expect((await listed()).map((row) => row.deviceId)).toEqual([deviceId]);
});

it("never moves a device's cutoff back when a busy sign-out records it without the lock", async () => {
  signedInOAuthDesktop();
  // A later cutoff, recorded after the busy sign-out read its clock.
  const later = mockDb.now + MINUTE;
  mockDb.tables.deviceRelayRevocation = [
    { id: 99, userId: apiUser.id, deviceId, revokedAt: new Date(later) },
  ];
  mockDb.readers.set(
    `device-relay-revocations:${apiUser.id}`,
    new Set([new Promise<void>(() => undefined)]),
  );
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  expect(await listed()).toEqual([
    { userId: 'account-1', deviceId, revokedAt: later },
  ]);
}, 15_000);

it('waits once more for a mint holding the lock, then deletes the key and records its cutoff after, without the lock', async () => {
  signedInOAuthDesktop();
  const lockKey = `device-relay-revocations:${apiUser.id}`;
  const holdMint = (ms: number | null) => {
    const mint = new Promise<void>((resolve) => {
      if (ms !== null) setTimeout(resolve, ms);
    });
    mockDb.readers.set(lockKey, new Set([mint]));
  };
  // The mint releases after the first wait: the retry revokes both.
  holdMint(LOCK_WAIT_MS * 1.5);
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  expect((await listed()).map((row) => row.deviceId)).toEqual([deviceId]);
  // A mint that outlasts both waits: the key goes, then its cutoff is
  // recorded without the lock, since every later mint finds the key gone.
  mockDb.tables.userApiKey = [
    { id: oauthUser.apiKeyId, userId: oauthUser.id, source: 'OAUTH_DESKTOP' },
  ];
  // Another account's expired row: the busy sign-out's sweep removes it.
  mockDb.tables.deviceRelayRevocation = [
    {
      id: mockDb.nextId++,
      userId: 2,
      deviceId: deviceNumber(9),
      revokedAt: new Date(
        mockDb.now - DEVICE_RELAY_REVOCATION_RETENTION_MS - 1,
      ),
    },
  ];
  holdMint(null);
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  await sweepSettled();
  expect(mockDb.tables.deviceRelayRevocation.map((row) => row.userId)).toEqual([
    apiUser.id,
  ]);
  expect((await listed()).map((row) => row.deviceId)).toEqual([deviceId]);
  expect(mockRelayWarn).toHaveBeenCalledWith('device_relay.revocation_busy');
}, 15_000);

it('deletes the key and records its cutoff even when revokes fill the account gate, so a key holder cannot keep it alive', async () => {
  signedInDesktop();
  // The held lock keeps the gate full until released.
  mockDb.lockWaitMs = 10_000;
  let release = (): void => undefined;
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  // One revoke runs, four wait: the gate is full.
  const queued = [0, 1, 2, 3, 4].map((i) => revokeDevice(deviceNumber(i)));
  await new Promise((resolve) => setTimeout(resolve, 200));
  try {
    signedInOAuthDesktop();
    // Busy sign-outs racing for one key share one delete and its connection.
    mockDb.maxOpenConnections = mockDb.openConnections;
    const busy = mockDb.openConnections;
    const statuses = await Promise.all(
      [0, 1, 2].map(
        async () => (await revokeKey({ relayDeviceId: deviceId })).status,
      ),
    );
    expect(statuses).toEqual([204, 204, 204]);
    expect(mockDb.maxOpenConnections - busy).toBeLessThanOrEqual(1);
    expect(mockDb.tables.userApiKey).toEqual([]);
    expect(
      mockDb.tables.deviceRelayRevocation?.filter(
        (row) => row.deviceId === deviceId,
      ) ?? [],
    ).toHaveLength(1);
    expect(mockRelayWarn).toHaveBeenCalledWith('device_relay.revocation_busy');
  } finally {
    // Drain the gate, so later cases start with an idle account.
    release();
    await Promise.all(queued);
  }
});

it("keeps a device's cutoff when the expiry sweep deletes its earlier row while the revocation runs", async () => {
  signedInDesktop();
  // The device's earlier cutoff, just reaching its expiry.
  mockDb.tables.deviceRelayRevocation = [
    {
      id: 99,
      userId: apiUser.id,
      deviceId: deviceNumber(0),
      revokedAt: new Date(mockDb.now - DEVICE_RELAY_REVOCATION_RETENTION_MS),
    },
  ];
  // The sweep, without the account lock, deletes it right after the lookup.
  mockDb.onCutoffLookup = async () => {
    mockDb.onCutoffLookup = null;
    mockDb.tables.deviceRelayRevocation = [];
  };
  expect((await revokeDevice(deviceNumber(0))).status).toBe(204);
  expect(await listed()).toEqual([
    { userId: 'account-1', deviceId: deviceNumber(0), revokedAt: mockDb.now },
  ]);
});

it('keeps the sign-out bound when busy sign-outs for different keys race at 127 rows', async () => {
  signedInDesktop();
  mockDb.lockWaitMs = 10_000;
  mockDb.tables.deviceRelayRevocation = Array.from({ length: 127 }, (_, i) => ({
    id: mockDb.nextId++,
    userId: apiUser.id,
    deviceId: deviceNumber(i + 1),
    revokedAt: new Date(mockDb.now),
  }));
  let release = (): void => undefined;
  mockDb.locks.set(
    `device-relay-revocations:${apiUser.id}`,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  // One revoke runs, four wait: the gate is full, so every sign-out is busy.
  const queued = [1, 2, 3, 4, 5].map((i) => revokeDevice(deviceNumber(i)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  try {
    const keys = [3_001, 3_002, 3_003, 3_004];
    mockDb.tables.userApiKey = keys.map((id) => ({
      id,
      userId: oauthUser.id,
      source: 'OAUTH_DESKTOP',
    }));
    for (const apiKeyId of keys)
      jest
        .mocked(getCurrentCanopyApiUser)
        .mockResolvedValueOnce({ ok: true, user: { ...oauthUser, apiKeyId } });
    // They queue on this pod: one connection for the account at a time, and
    // one for the pod's single-flight expiry sweep after a recorded cutoff.
    mockDb.maxOpenConnections = mockDb.openConnections;
    const busy = mockDb.openConnections;
    const statuses = await Promise.all(
      keys.map(
        async (_, i) =>
          (await revokeKey({ relayDeviceId: deviceNumber(200 + i) })).status,
      ),
    );
    expect(statuses).toEqual([204, 204, 204, 204]);
    expect(mockDb.maxOpenConnections - busy).toBeLessThanOrEqual(2);
    expect(mockDb.tables.userApiKey).toEqual([]);
    expect(mockDb.tables.deviceRelayRevocation).toHaveLength(128);
  } finally {
    // Drain the gate, so later cases start with an idle account.
    release();
    await Promise.all(queued);
  }
});

it('keeps the later cutoff when a revocation and a busy sign-out write the same new device at once', async () => {
  // Core flow: every cutoff writer orders on the one cutoff lock.
  signedInDesktop();
  mockDb.clockStep = 1;
  mockDb.tables.userApiKey?.push({
    id: 4_001,
    userId: oauthUser.id,
    source: 'OAUTH_DESKTOP',
  });
  let releasePost = (): void => undefined;
  let postStamp = 0;
  let updates = 0;
  let posting: Promise<Response> | null = null;
  mockDb.onCutoffStep = async (step) => {
    if (step !== 'updated') return;
    updates += 1;
    // The revocation, before it creates the row: it pauses.
    if (updates === 1) {
      postStamp = mockDb.now;
      await new Promise<void>((resolve) => {
        releasePost = resolve;
      });
    }
    // The busy sign-out, before it creates the row: the revocation goes on.
    else if (updates === 2) await posting;
  };
  posting = revokeDevice(deviceId);
  for (let i = 0; i < 100 && updates === 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  // Four more fill the gate, so the sign-out is busy at once.
  const queued = [1, 2, 3, 4].map((i) => revokeDevice(deviceNumber(i)));
  jest.mocked(getCurrentCanopyApiUser).mockResolvedValueOnce({
    ok: true,
    user: { ...oauthUser, apiKeyId: 4_001 },
  });
  const signingOut = revokeKey({ relayDeviceId: deviceId });
  setTimeout(() => releasePost(), 50);
  expect((await signingOut).status).toBe(204);
  expect((await posting).status).toBe(204);
  await Promise.all(queued);
  const row = mockDb.tables.deviceRelayRevocation?.find(
    (r) => r.deviceId === deviceId,
  );
  // The sign-out read its time after the revocation did: its cutoff stands.
  expect(Number(row?.revokedAt)).toBeGreaterThan(postStamp);
});

it('refuses a revocation over the device cap that waits on a busy sign-out at 63 rows', async () => {
  // Core flow: the 64-device request cap holds under the shared cutoff lock.
  signedInDesktop();
  mockDb.tables.deviceRelayRevocation = Array.from({ length: 63 }, (_, i) => ({
    id: mockDb.nextId++,
    userId: apiUser.id,
    deviceId: deviceNumber(i + 1),
    revokedAt: new Date(mockDb.now),
  }));
  mockDb.tables.userApiKey?.push({
    id: 4_002,
    userId: oauthUser.id,
    source: 'OAUTH_DESKTOP',
  });
  // A mint holds the account lock until the sign-out has gone busy.
  let releaseMint = (): void => undefined;
  mockDb.readers.set(
    `device-relay-revocations:${apiUser.id}`,
    new Set([
      new Promise<void>((resolve) => {
        releaseMint = resolve;
      }),
    ]),
  );
  let counted = (): void => undefined;
  const signOutCounted = new Promise<void>((resolve) => {
    counted = resolve;
  });
  let releaseSignOut = (): void => undefined;
  let counts = 0;
  let signingOut: Promise<Response> | null = null;
  mockDb.onCutoffStep = async (step) => {
    if (step !== 'counted') return;
    counts += 1;
    // The busy sign-out, after its count: it pauses.
    if (counts === 1) {
      counted();
      await new Promise<void>((resolve) => {
        releaseSignOut = resolve;
      });
    }
    // The revocation, after its count: the sign-out finishes first.
    else await signingOut;
  };
  jest.mocked(getCurrentCanopyApiUser).mockResolvedValueOnce({
    ok: true,
    user: { ...oauthUser, apiKeyId: 4_002 },
  });
  signingOut = revokeKey({ relayDeviceId: deviceNumber(300) });
  await signOutCounted;
  releaseMint();
  const posting = revokeDevice(deviceNumber(301));
  setTimeout(() => releaseSignOut(), 50);
  expect((await signingOut).status).toBe(204);
  expect((await posting).status).toBe(429);
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(64);
}, 15_000);

it('moves no cutoff for a revocation request whose key was revoked while it was read', async () => {
  signedInDesktop();
  // Authenticated, then its key is deleted before the write takes the lock.
  mockDb.tables.userApiKey = [];
  expect((await revokeDevice(deviceNumber(0))).status).toBe(204);
  expect(await listed()).toEqual([]);
});

it('records sign-out cutoffs past the request cap until the account has 128 rows, then deletes the key without one', async () => {
  signedInDesktop();
  // Made-up devices fill the cap through the revocation request route.
  for (let i = 1; i <= 64; i += 1)
    expect((await revokeDevice(deviceNumber(i))).status).toBe(204);
  expect((await revokeDevice(deviceNumber(200))).status).toBe(429);
  // Each sign-out deletes its own key: one OAuth sign-in per row.
  const signOut = async (apiKeyId: number, relayDeviceId: string) => {
    const user = { ...oauthUser, apiKeyId };
    mockDb.tables.userApiKey = [
      { id: apiKeyId, userId: user.id, source: 'OAUTH_DESKTOP' },
    ];
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValueOnce({ ok: true, user });
    expect((await revokeKey({ relayDeviceId })).status).toBe(204);
    expect(mockDb.tables.userApiKey).toEqual([]);
  };
  for (let i = 65; i <= 128; i += 1) await signOut(1_000 + i, deviceNumber(i));
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(128);
  await signOut(2_000, deviceNumber(129));
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(128);
  expect(mockRelayWarn).toHaveBeenCalledWith(
    'device_relay.sign_out_cutoff_over_cap',
  );
  // A listed device's cutoff still moves.
  mockDb.now += 1;
  await signOut(2_001, deviceNumber(65));
  expect(
    mockDb.tables.deviceRelayRevocation?.find(
      (row) => row.deviceId === deviceNumber(65),
    )?.revokedAt,
  ).toEqual(new Date(mockDb.now));
  // A sign-out whose key is already gone records nothing.
  signedInOAuthDesktop();
  mockDb.tables.userApiKey = [];
  mockDb.tables.deviceRelayRevocation?.splice(0, 1);
  expect((await revokeKey({ relayDeviceId: deviceNumber(201) })).status).toBe(
    204,
  );
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(127);
});

it('revokes a key alone when no relay device is sent, and refuses a malformed one', async () => {
  signedInOAuthDesktop();
  expect((await revokeKey({ relayDeviceId: 'not a device' })).status).toBe(400);
  expect(mockDb.tables.userApiKey).toHaveLength(1);
  expect((await revokeKey()).status).toBe(204);
  expect(mockDb.tables.userApiKey).toEqual([]);
  expect(await listed()).toEqual([]);
});

it('moves no cutoff for a repeated sign-out whose key is already gone, so a session that signed in again keeps its token', async () => {
  signedInOAuthDesktop();
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  const [first] = await listed();
  // The device signs in again with a new key and mints.
  mockDb.now += 1_000;
  const freshUser = { ...oauthUser, apiKeyId: oauthUser.apiKeyId + 1 };
  mockDb.tables.userApiKey = [
    { id: freshUser.apiKeyId, userId: freshUser.id, source: 'OAUTH_DESKTOP' },
  ];
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValueOnce({ ok: true, user: freshUser });
  const minted = await POST(request());
  expect(minted.status).toBe(200);
  const { token } = await minted.json();
  // A duplicate sign-out, authenticated with the old key before it was deleted.
  mockDb.now += 1_000;
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  expect(await listed()).toEqual([first]);
  expect(deviceRelayTokenMintedAt(claimsOf(token))).toBeGreaterThan(
    first?.revokedAt ?? Infinity,
  );
  expect(mockDb.tables.userApiKey).toHaveLength(1);
});

it("removes every account's expired rows after an OAuth sign-out too", async () => {
  // Let an earlier case's unawaited pull sweep finish before seeding.
  await new Promise((resolve) => setTimeout(resolve, 20));
  signedInOAuthDesktop();
  const expired = new Date(
    mockDb.now - DEVICE_RELAY_REVOCATION_RETENTION_MS - 1,
  );
  mockDb.tables.deviceRelayRevocation = [
    {
      id: mockDb.nextId++,
      userId: 2,
      deviceId: deviceNumber(9),
      revokedAt: expired,
    },
  ];
  mockDb.tables.deviceRelayRevocationRequest = [
    {
      id: mockDb.nextId++,
      userId: 2,
      idempotencyKey: randomUUID(),
      createdAt: expired,
    },
  ];
  // Precondition: no stale sweep has removed them already.
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(1);
  expect(mockDb.tables.deviceRelayRevocationRequest).toHaveLength(1);
  expect((await revokeKey({ relayDeviceId: deviceId })).status).toBe(204);
  await sweepSettled();
  expect(mockDb.tables.deviceRelayRevocation.map((row) => row.userId)).toEqual([
    oauthUser.id,
  ]);
  expect(mockDb.tables.deviceRelayRevocationRequest).toEqual([]);
});

it('still records a revocation past the per-account key limit, without deduplicating it', async () => {
  signedInDesktop();
  for (let i = 0; i < 300; i += 1) {
    mockDb.now += 1;
    expect((await revokeDevice(deviceId)).status).toBe(204);
  }
  expect(await listed()).toEqual([
    { userId: 'account-1', deviceId, revokedAt: mockDb.now },
  ]);
  expect(mockDb.tables.deviceRelayRevocationRequest).toHaveLength(256);
});

it('pages the pull in id order, so every revocation reaches the relay', async () => {
  for (let i = 0; i < 1500; i += 1) {
    mockDb.tables.deviceRelayRevocation = [
      ...(mockDb.tables.deviceRelayRevocation ?? []),
      {
        id: mockDb.nextId++,
        userId: 1 + Math.floor(i / 64),
        deviceId: deviceNumber(i % 64),
        revokedAt: new Date(mockDb.now - i),
        createdAt: new Date(mockDb.now - i),
      },
    ];
  }
  const first = await page();
  expect(first.revocations).toHaveLength(1000);
  expect(typeof first.nextAfter).toBe('number');
  const second = await page(first.nextAfter ?? undefined);
  expect(second.revocations).toHaveLength(500);
  expect(second.nextAfter).toBeNull();
  expect(
    new Set(
      [...first.revocations, ...second.revocations].map(
        (entry) => `${entry.userId}|${entry.deviceId}`,
      ),
    ).size,
  ).toBe(1500);
});

it('refuses the pull without its secret and revocations without a personal desktop account', async () => {
  expect((await pull(`Bearer ${REVOCATIONS_SECRET}`)).status).toBe(503);
  jest
    .mocked(readDeviceRelayRevocationsSecret)
    .mockReturnValue(REVOCATIONS_SECRET);
  expect((await pull()).status).toBe(401);
  expect((await pull('Bearer wrong')).status).toBe(401);

  // The default mock: no valid credential.
  expect((await revoke(revocationRequest())).status).toBe(401);
  for (const restricted of [
    { ...apiUser, isAnonymous: true },
    { ...apiUser, isServiceAccount: true },
    { ...apiUser, apiKeySource: 'GUEST' as const },
  ]) {
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValue({ ok: true, user: restricted });
    expect((await revoke(revocationRequest())).status).toBe(403);
  }
  signedInDesktop();
  expect(
    (await revoke(revocationRequest({ deviceId: 'nope', idempotencyKey: 'x' })))
      .status,
  ).toBe(400);
  expect(mockDb.tables.deviceRelayRevocation ?? []).toEqual([]);

  // Rows are written even while the relay's pull is not configured.
  jest.mocked(readDeviceRelayRevocationsSecret).mockReturnValue(null);
  expect((await revoke(revocationRequest())).status).toBe(204);
  expect(mockDb.tables.deviceRelayRevocation).toHaveLength(1);
});
