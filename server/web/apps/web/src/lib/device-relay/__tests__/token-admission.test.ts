import { randomUUID } from 'node:crypto';
import tokenVectors from '../../../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import {
  DeviceRelayTokenClaimsSchema,
  deviceRelayTokenMintedAt,
  type DeviceRelayTokenClaims,
} from '@canopy/protocol/device-relay';
import { GET as pull } from '@/app/api/internal/device-relay/revocations/route';
import { POST as revoke } from '@/app/api/v1/device-relay/revocations/route';
import { POST } from '@/app/api/v1/device-relay/token/route';
import { DELETE as deleteKey } from '@/app/api/v1/[brandNamespace]/desktop-auth/current-key/route';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { mintHostedDeviceRelayToken } from '../hosted-token';
import { signDeviceRelayToken } from '../token';

type Fields = Record<string, unknown>;
interface Row extends Fields {
  id: number;
  userId: number;
}
interface Lock {
  key: string;
  shared: boolean;
}
const CONFIG = { relayUrl: 'wss://relay.example.test/v2', secret: 'secret' };
interface Settings {
  cleanup: null | (() => Promise<void>);
  entitlement: string;
  config: null | typeof CONFIG;
  pullSecret: null | string;
}
const settings: Settings = {
  cleanup: null,
  entitlement: 'allowed',
  config: CONFIG,
  pullSecret: 'r'.repeat(40),
};
const newDb = () => ({
  ...settings,
  now: 1_800_000_000_000,
  clockStep: 0,
  second: 50,
  rows: new Map<string, Row[]>(),
  users: new Map<string, CurrentCanopyApiUser>(),
  locks: new Array<Lock>(),
  open: 0,
  peak: 0,
  failedStarts: 0,
  after: new Map<string, () => unknown>(),
  session: jest.fn((_request: Request): unknown => ({
    ok: true,
    user: { id: 1, externalId: 'account-1', isAnonymous: false },
  })),
  installs: jest.fn(),
});
let mockDb = newDb();
let lastId = 0;
const nextId = (): number => (lastId += 1);
const pause = (ms = 0): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !(value instanceof Date);
const matches = (row: Row, where: Fields): boolean =>
  Object.entries(where).every(([field, want]) => {
    if (!isFields(want)) return row[field] === want;
    if (field.includes('_')) return matches(row, want);
    const value = Number(row[field]);
    return (
      (want.lt === undefined || value < Number(want.lt)) &&
      (want.gt === undefined || value > Number(want.gt)) &&
      (want.gte === undefined || value >= Number(want.gte))
    );
  });
const rowsOf = (name: string): Row[] => mockDb.rows.get(name) ?? [];
const seed = (name: string, ...added: Omit<Row, 'id'>[]): void => {
  const rows = added.map((row): Row => ({
    id: nextId(),
    userId: 1,
    ...row,
  }));
  mockDb.rows.set(name, [...rowsOf(name), ...rows]);
};
async function connected<T>(work: () => Promise<T>): Promise<T> {
  mockDb.open += 1;
  mockDb.peak = Math.max(mockDb.peak, mockDb.open);
  try {
    return await work();
  } finally {
    mockDb.open -= 1;
  }
}

interface Query {
  where: Fields;
  data: Omit<Row, 'id'>;
  create: Omit<Row, 'id'>;
  update: Fields;
  orderBy?: { id?: string };
  take: number;
}
const table = (name: string) => {
  const find = (where: Fields): Row[] =>
    rowsOf(name).filter((row) => matches(row, where));
  const did = async <T>(what: string, result: T): Promise<T> => {
    const hook = mockDb.after.get(`${name}.${what}`);
    mockDb.after.delete(`${name}.${what}`);
    await hook?.();
    return result;
  };
  return {
    findUnique: async ({ where }: Query) => {
      await pause();
      return did('findUnique', find(where)[0] ?? null);
    },
    findMany: async ({ where, orderBy, take }: Query) => {
      const found = find(where);
      if (orderBy?.id === 'asc') found.sort((a, b) => a.id - b.id);
      return found.slice(0, take).map((row) => ({
        ...row,
        user: { externalId: `account-${row.userId}` },
      }));
    },
    count: async ({ where }: Query) => did('count', find(where).length),
    create: async ({ data }: Query) => seed(name, data),
    upsert: async ({ where, create, update }: Query) => {
      const [row] = find(where);
      if (row === undefined) seed(name, create);
      else Object.assign(row, update);
    },
    updateMany: async ({ where, data }: Query) => {
      for (const row of find(where)) Object.assign(row, data);
      await did('updateMany', null);
    },
    deleteMany: async ({ where }: Query) => {
      const found = find(where);
      mockDb.rows.set(
        name,
        rowsOf(name).filter((row) => !found.includes(row)),
      );
      return { count: found.length };
    },
  };
};
const tables = {
  deviceRelayRevocation: table('deviceRelayRevocation'),
  deviceRelayRevocationRequest: table('deviceRelayRevocationRequest'),
  userApiKey: table('userApiKey'),
  $queryRaw: async () => [{ ms: BigInt((mockDb.now += mockDb.clockStep)) }],
};
const pooled = (
  name: 'deviceRelayRevocation' | 'deviceRelayRevocationRequest',
) => ({
  ...tables[name],
  deleteMany: (query: Query) =>
    connected(async () => {
      await mockDb.cleanup?.();
      return tables[name].deleteMany(query);
    }),
});
const mockPrisma = {
  ...tables,
  deviceRelayRevocation: pooled('deviceRelayRevocation'),
  deviceRelayRevocationRequest: pooled('deviceRelayRevocationRequest'),
  $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
    if (mockDb.failedStarts > 0) {
      mockDb.failedStarts -= 1;
      throw Object.assign(
        new Error('Unable to start a transaction in the given time.'),
        { name: 'TransactionManagerError', code: 'P2028' },
      );
    }
    const mine: Lock[] = [];
    let wait = Infinity;
    const $executeRaw = async (sql: TemplateStringsArray, key: string) => {
      const text = sql.join('?');
      if (text.includes('lock_timeout')) {
        wait = Number(/\d+/.exec(text)) * mockDb.second;
        return;
      }
      if (!/^SELECT pg_advisory_xact_lock(_shared)?\(/.test(text))
        throw new Error(`Unexpected raw SQL: ${text}`);
      const lock = { key, shared: text.includes('_shared') };
      const until = Date.now() + wait;
      while (
        mockDb.locks.some((l) => l.key === key && !(l.shared && lock.shared))
      ) {
        if (Date.now() > until)
          throw Object.assign(new Error('lock timeout'), { code: '55P03' });
        await pause(1);
      }
      mine.push(lock);
      mockDb.locks.push(lock);
    };
    return connected(async () => {
      try {
        return await work({ ...tables, $executeRaw });
      } finally {
        mockDb.locks = mockDb.locks.filter((lock) => !mine.includes(lock));
      }
    });
  },
};

jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  internalRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async (request: Request) => {
    const user = mockDb.users.get(request.headers.get('authorization') ?? '');
    return user === undefined
      ? { ok: false, status: 401, error: 'Invalid API key' }
      : { ok: true, user };
  },
  isGuestPrincipal: (user: CurrentCanopyApiUser) =>
    user.isAnonymous || user.apiKeySource === 'GUEST',
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async (request: Request) => mockDb.session(request),
}));
jest.mock('../config', () => ({
  readDeviceRelayConfig: () => mockDb.config,
  readDeviceRelayRevocationsSecret: () => mockDb.pullSecret,
}));
jest.mock('../install-binding', () => ({
  rememberRelayInstall: async (...install: unknown[]) =>
    mockDb.installs(...install),
}));
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: async () => mockDb.entitlement,
}));
jest.mock('@/lib/brand', () => ({ requireBrandForRoute: async () => ({}) }));
jest.mock('@/lib/auth-origins', () => ({
  authTrustedOrigins: () => ['https://app.example.test'],
}));

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CUTOFFS = 'deviceRelayRevocation';
const REQUESTS = 'deviceRelayRevocationRequest';
const n = (index: number): string => {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32LE(index);
  return bytes.toString('base64url');
};
const deviceId = n(0);

function addKey(id: number, change: Partial<CurrentCanopyApiUser> = {}) {
  const user: CurrentCanopyApiUser = {
    apiKeyId: id,
    apiKeySource: 'OAUTH_DESKTOP',
    id: 1,
    externalId: `account-${change.id ?? 1}`,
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
    ...change,
  };
  mockDb.users.set(`Bearer key-${id}`, user);
  seed('userApiKey', { id, userId: user.id, source: user.apiKeySource });
  return user;
}
const post = (body: unknown, headers: HeadersInit, method = 'POST') =>
  new Request('http://internal:3000/api', {
    method,
    headers,
    body: JSON.stringify(body),
  });
const as = (key: number) => ({ authorization: `Bearer key-${key}` });
const mint = (key = 1): Promise<Response> => POST(post({ deviceId }, as(key)));
const revokeDevice = (
  device: string,
  { key = 1, idempotencyKey = randomUUID() } = {},
): Promise<Response> =>
  revoke(post({ deviceId: device, idempotencyKey }, as(key)));
const signOut = (body: unknown, key = 1): Promise<Response> =>
  deleteKey(post(body, as(key), 'DELETE'), {
    params: Promise.resolve({ brandNamespace: 'canopy' }),
  });
const signOutDevice = (relayDeviceId: string, key = 1): Promise<Response> =>
  signOut({ relayDeviceId }, key);

async function claimsOf(response: Response): Promise<DeviceRelayTokenClaims> {
  expect(response.status).toBe(200);
  const { token } = await response.json();
  const [payload = ''] = String(token).split('.');
  return DeviceRelayTokenClaimsSchema.parse(
    JSON.parse(Buffer.from(payload, 'base64url').toString()),
  );
}
const statuses = async (sent: Promise<Response>[]): Promise<number[]> =>
  (await Promise.all(sent)).map(({ status }) => status).sort();

async function page(after = 0) {
  const response = await pull(
    new Request(`http://internal:3000/api?after=${after}`, {
      headers: { authorization: `Bearer ${mockDb.pullSecret}` },
    }),
  );
  expect(response.status).toBe(200);
  return response.json();
}
const listed = async (): Promise<unknown> => (await page()).revocations;
const cutoff = (revokedAt = mockDb.now, device = deviceId) => ({
  userId: 'account-1',
  deviceId: device,
  revokedAt,
});
const seedCutoffs = (count: number, from = 1): void =>
  seed(
    CUTOFFS,
    ...Array.from({ length: count }, (_, i) => ({
      userId: 1,
      deviceId: n(from + i),
      revokedAt: new Date(mockDb.now),
    })),
  );
function holdAccount(shared = false): () => void {
  const lock = { key: 'device-relay-revocations:1', shared };
  mockDb.locks.push(lock);
  return () => {
    mockDb.locks = mockDb.locks.filter((held) => held !== lock);
  };
}
async function fillRevocationQueue(): Promise<() => Promise<void>> {
  mockDb.second = 5_000;
  const release = holdAccount();
  const queued = [1, 2, 3, 4, 5].map((i) => revokeDevice(n(i)));
  await pause(20);
  mockDb.peak = mockDb.open;
  return async () => {
    release();
    await Promise.all(queued);
  };
}

beforeEach(() => {
  mockDb = newDb();
  addKey(1);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await pause(20);
});

it('signs exactly the tokens the relay verifies', () => {
  expect(tokenVectors.length).toBeGreaterThan(5);
  for (const { claims, secret, token } of tokenVectors)
    expect(
      signDeviceRelayToken(DeviceRelayTokenClaimsSchema.parse(claims), secret),
    ).toBe(token);
});

const ORIGIN = 'https://app.example.test';
const WEB = {
  origin: ORIGIN,
  'x-forwarded-host': 'app.example.test',
  'x-forwarded-proto': 'https',
  cookie: 'session',
};
const EVIL = 'https://attacker.test';

describe('minting a token', () => {
  it('authenticates each kind of device only by its own credential', async () => {
    const both = { ...WEB, authorization: 'Bearer key-1' };
    const installId = 'legacy-portal-client';
    mockDb.entitlement = 'denied';
    const desktop = await POST(post({ deviceId, installId }, both));
    expect(desktop.headers.get('cache-control')).toBe('no-store');
    expect(await claimsOf(desktop)).toEqual({
      v: 1,
      userId: 'account-1',
      deviceId,
      expiresAt: mockDb.now + 10 * MINUTE,
    });
    expect(mockDb.installs).toHaveBeenCalledWith(1, installId, deviceId);
    expect(mockDb.session).not.toHaveBeenCalled();

    mockDb.entitlement = 'allowed';
    for (const kind of ['browser', 'mobile'])
      expect(
        await claimsOf(await POST(post({ deviceId, kind }, both))),
      ).toMatchObject({ userId: 'account-1', kind });
    expect(
      mockDb.session.mock.calls.map(([{ headers }]) => [
        headers.get('cookie'),
        headers.get('authorization'),
      ]),
    ).toEqual([
      ['session', null],
      [null, 'Bearer key-1'],
    ]);
  });

  it.each<[string, string, HeadersInit, number, string]>([
    ['a hosted device', 'hosted', as(1), 400, 'invalid_request'],
    ['an unknown kind', 'unknown', as(1), 400, 'invalid_request'],
    [
      'a desktop with a session',
      'desktop',
      { ...WEB, authorization: 'Bearer session' },
      401,
      'unauthorized',
    ],
    ['a phone with a cookie', 'mobile', WEB, 401, 'unauthorized'],
    ...[
      {},
      { ...WEB, origin: 'null' },
      { ...WEB, origin: EVIL },
      { ...WEB, origin: `${ORIGIN}/` },
      { ...WEB, origin: EVIL, 'x-forwarded-host': 'attacker.test' },
      { ...WEB, 'x-forwarded-host': 'attacker.test' },
      { ...WEB, 'x-forwarded-proto': 'http' },
    ].map((headers): [string, string, HeadersInit, number, string] => [
      `a browser from ${JSON.stringify(headers)}`,
      'browser',
      headers,
      403,
      'origin_mismatch',
    ]),
  ])(
    'refuses %s without asking for a session',
    async (_case, kind, headers, status, code) => {
      const refused = await POST(post({ deviceId, kind }, headers));
      expect(refused.status).toBe(status);
      expect(await refused.json()).toMatchObject({ code });
      expect(mockDb.session).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Partial<Settings>, string]>([
    ['without access', { entitlement: 'denied' }, 'entitlement_denied'],
    [
      'whose access is unknown',
      { entitlement: 'unavailable' },
      'entitlement_unavailable',
    ],
    [
      'when no relay is set up',
      { config: null },
      'device_relay_not_configured',
    ],
  ])('refuses a browser or hosted device %s', async (_case, change, code) => {
    const user = addKey(2);
    Object.assign(mockDb, change);
    const browser = await POST(post({ deviceId, kind: 'browser' }, WEB));
    expect(await browser.json()).toMatchObject({ code });
    expect(await mintHostedDeviceRelayToken(user, deviceId)).toEqual({
      ok: false,
      code,
    });
  });

  it('refuses a browser whose session ended', async () => {
    const response = new Response(null, { status: 401 });
    mockDb.session.mockReturnValue({ ok: false, response });
    const refused = await POST(post({ deviceId, kind: 'browser' }, WEB));
    expect(refused.status).toBe(401);
  });

  it.each([
    {
      reason: 'an anonymous account',
      session: {
        ok: true,
        user: { id: 1, externalId: 'account-1', isAnonymous: true },
      },
      status: 403,
      code: 'personal_account_required',
    },
    {
      reason: 'a rejected session',
      session: { ok: false, response: new Response(null, { status: 401 }) },
      status: 401,
      code: 'unauthorized',
    },
  ])('refuses a phone with $reason', async ({ session, status, code }) => {
    mockDb.session.mockReturnValue(session);
    const refused = await POST(
      post({ deviceId, kind: 'mobile' }, { authorization: 'Bearer session' }),
    );
    expect(refused.status).toBe(status);
    expect(await refused.json()).toMatchObject({ code });
  });

  it('gives a hosted device a hosted token', async () => {
    const minted = await mintHostedDeviceRelayToken(addKey(2), deviceId);
    if (!minted.ok) throw new Error(minted.code);
    expect(await claimsOf(Response.json(minted.token))).toMatchObject({
      kind: 'hosted',
      expiresAt: mockDb.now + 10 * MINUTE,
    });
  });
});

it.each<[string, Partial<CurrentCanopyApiUser>]>([
  ['an anonymous person', { isAnonymous: true }],
  ['a service account', { isServiceAccount: true }],
  ['a guest', { apiKeySource: 'GUEST' }],
])('needs a personal account, not %s', async (_case, change) => {
  const user = addKey(2, change);
  const minted = await mint(2);
  expect(minted.status).toBe(403);
  expect(await minted.json()).toMatchObject({
    code: 'personal_account_required',
  });
  expect(await mintHostedDeviceRelayToken(user, deviceId)).toEqual({
    ok: false,
    code: 'personal_account_required',
  });
  expect((await revokeDevice(deviceId, { key: 2 })).status).toBe(403);
  expect(await listed()).toEqual([]);
});

describe('revoking a device', () => {
  it('lists the cutoff for 24 hours, by the database clock, and never moves it for a retry', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(mockDb.now + 7 * MINUTE);
    const before = await claimsOf(await mint());
    const idempotencyKey = randomUUID();
    mockDb.now += 1;
    const revokedAt = mockDb.now;
    const send = () => revokeDevice(deviceId, { idempotencyKey });
    expect((await send()).status).toBe(204);
    expect(await listed()).toEqual([cutoff()]);
    expect(deviceRelayTokenMintedAt(before)).toBeLessThan(revokedAt);

    mockDb.now += 1;
    const after = await claimsOf(await mint());
    expect(deviceRelayTokenMintedAt(after)).toBeGreaterThan(revokedAt);
    seedCutoffs(63);
    expect((await revokeDevice(n(64))).status).toBe(429);
    expect((await send()).status).toBe(204);
    mockDb.now = revokedAt + DAY - 1;
    expect(await listed()).toContainEqual(cutoff(revokedAt));
    mockDb.now = revokedAt + DAY + 2;
    expect(await listed()).toEqual([]);
  });

  it('allows 64 devices a day, counting a device once and keeping 256 retry keys', async () => {
    for (let i = 0; i < 260; i += 1) {
      mockDb.now += 1;
      expect((await revokeDevice(deviceId)).status).toBe(204);
    }
    expect(await listed()).toEqual([cutoff()]);
    expect(rowsOf(REQUESTS)).toHaveLength(256);
    seedCutoffs(62);
    const last = [revokeDevice(n(100)), revokeDevice(n(101))];
    expect(await statuses(last)).toEqual([204, 429]);
    expect(rowsOf(CUTOFFS)).toHaveLength(64);
  });

  it('keeps the cutoff when the expiry sweep takes the device’s old one meanwhile', async () => {
    const revokedAt = new Date(mockDb.now - DAY);
    seed(CUTOFFS, { userId: 1, deviceId, revokedAt });
    mockDb.after.set(`${CUTOFFS}.findUnique`, () =>
      mockDb.rows.delete(CUTOFFS),
    );
    expect((await revokeDevice(deviceId)).status).toBe(204);
    expect(await listed()).toEqual([cutoff()]);
  });

  it('refuses a request it can’t authenticate or read', async () => {
    expect((await revokeDevice(deviceId, { key: 9 })).status).toBe(401);
    expect((await revokeDevice('nope')).status).toBe(400);
    expect(await listed()).toEqual([]);
  });
});

describe('while an account is busy', () => {
  it.each<
    [string, (device: string, key?: number) => Promise<Response>, number]
  >([
    ['tokens', (_device, key) => mint(key), 200],
    ['revocations', (device, key) => revokeDevice(device, { key }), 204],
  ])(
    'queues five %s on one connection, refuses more, and delays no other account',
    async (_what, send, done) => {
      addKey(2, { id: 2 });
      mockDb.second = 5_000;
      const release = holdAccount();
      const sent = Array.from({ length: 8 }, (_, i) => send(n(i)));
      await pause(20);
      expect(mockDb.open).toBe(1);
      expect((await send(n(9), 2)).status).toBe(done);
      release();
      expect(await statuses(sent)).toEqual([
        ...Array(5).fill(done),
        ...Array(3).fill(503),
      ]);

      mockDb.second = 50;
      holdAccount();
      expect((await send(n(1))).status).toBe(503);
      expect(mockDb.open).toBe(0);
    },
  );

  it.each<[string, () => unknown]>([
    ['a token being minted', () => holdAccount(true)],
    ['a token minted a moment later', () => setTimeout(holdAccount(true), 150)],
    ['a database slow to answer', () => (mockDb.failedStarts = 2)],
    ['a full queue of revocations', fillRevocationQueue],
  ])('signs out for good despite %s', async (_case, block) => {
    const release = await block();
    const later = mockDb.now + MINUTE;
    seed(CUTOFFS, { userId: 1, deviceId: n(9), revokedAt: new Date(later) });
    addKey(2);
    const twice = [signOutDevice(deviceId), signOutDevice(deviceId)];
    expect(await statuses(twice)).toEqual([204, 204]);
    expect((await signOutDevice(n(9), 2)).status).toBe(204);
    expect(rowsOf('userApiKey')).toEqual([]);
    expect(await listed()).toEqual([cutoff(later, n(9)), cutoff()]);
    if (typeof release === 'function') await release();
  });

  it('stamps a token minted during a sign-out no later than its cutoff', async () => {
    mockDb.clockStep = 1;
    let signedOut: Response | null = null;
    mockDb.after.set('userApiKey.findUnique', async () => {
      signedOut = await signOutDevice(deviceId);
    });
    const claims = await claimsOf(await mint());
    expect(signedOut).toMatchObject({ status: 204 });
    expect(rowsOf('userApiKey')).toEqual([]);
    expect(deviceRelayTokenMintedAt(claims)).toBeLessThanOrEqual(
      Number(rowsOf(CUTOFFS)[0]?.revokedAt),
    );
  });

  it('keeps the later cutoff when a revocation and a sign-out write one device at once', async () => {
    mockDb.clockStep = 1;
    let revokedAt = 0;
    let signingOut: Promise<Response> | null = null;
    let queued: Promise<Response>[] = [];
    mockDb.after.set(`${CUTOFFS}.updateMany`, async () => {
      revokedAt = mockDb.now;
      queued = [1, 2, 3, 4].map((i) => revokeDevice(n(i)));
      signingOut = signOutDevice(deviceId);
      await pause(40);
    });
    expect((await revokeDevice(deviceId)).status).toBe(204);
    expect(await signingOut).toMatchObject({ status: 204 });
    await Promise.all(queued);
    const row = rowsOf(CUTOFFS).find((each) => each.deviceId === deviceId);
    expect(Number(row?.revokedAt)).toBeGreaterThan(revokedAt);
  });

  it('keeps at most 128 cutoffs when sign-outs race, on two more connections', async () => {
    seedCutoffs(127);
    const release = await fillRevocationQueue();
    const busy = mockDb.open;
    const keys = [2, 3, 4, 5];
    for (const key of keys) addKey(key);
    expect(
      await statuses(keys.map((key) => signOutDevice(n(200 + key), key))),
    ).toEqual([204, 204, 204, 204]);
    expect(mockDb.peak - busy).toBeLessThanOrEqual(2);
    expect(rowsOf('userApiKey').map(({ id }) => id)).toEqual([1]);
    expect(rowsOf(CUTOFFS)).toHaveLength(128);
    await release();
  });
});

describe('signing out', () => {
  it('revokes the key and its device together', async () => {
    expect((await signOutDevice('not a device')).status).toBe(400);
    expect(rowsOf('userApiKey')).toHaveLength(1);
    expect((await signOutDevice(deviceId)).status).toBe(204);
    expect(rowsOf('userApiKey')).toEqual([]);
    expect(await listed()).toEqual([cutoff()]);
    expect((await mint()).status).toBe(401);
  });

  it('revokes only the key when no device is named', async () => {
    const request = new Request('http://internal:3000/api', {
      method: 'DELETE',
      headers: as(1),
    });
    const params = Promise.resolve({ brandNamespace: 'canopy' });
    expect((await deleteKey(request, { params })).status).toBe(204);
    expect(rowsOf('userApiKey')).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  it('moves no cutoff for a key already gone, so a device signed in again stays connected', async () => {
    await signOutDevice(deviceId);
    const first = await listed();
    addKey(2);
    mockDb.now += 1;
    expect((await signOutDevice(deviceId)).status).toBe(204);
    expect((await revokeDevice(deviceId)).status).toBe(204);
    expect(await listed()).toEqual(first);
    expect((await mint(2)).status).toBe(200);
  });

  it('records cutoffs past the 64 devices up to 128, and always deletes the key', async () => {
    seedCutoffs(127);
    for (const [key, device, count] of [
      [2, 200, 128],
      [3, 201, 128],
      [4, 1, 128],
    ] as const) {
      addKey(key);
      mockDb.now += 1;
      expect((await signOutDevice(n(device), key)).status).toBe(204);
      expect(rowsOf(CUTOFFS)).toHaveLength(count);
    }
    expect(rowsOf('userApiKey').map(({ id }) => id)).toEqual([1]);
    expect(await listed()).toContainEqual(cutoff(mockDb.now, n(1)));
  });
});

describe('expired revocations', () => {
  it.each<[string, () => Promise<Response | unknown>]>([
    ['a revocation', () => revokeDevice(deviceId)],
    ['a sign-out', () => signOutDevice(deviceId)],
    ['the relay asking', page],
  ])('of every account go after %s, which never waits', async (_case, act) => {
    const expired = new Date(mockDb.now - DAY - 1);
    seed(CUTOFFS, { userId: 2, deviceId: n(9), revokedAt: expired });
    seed(REQUESTS, { userId: 2, idempotencyKey: 'k', createdAt: expired });
    let sweep = (): void => undefined;
    mockDb.cleanup = () =>
      new Promise((resolve) => {
        sweep = resolve;
      });
    await act();
    await pause(5);
    expect(rowsOf(CUTOFFS).some(({ userId }) => userId === 2)).toBe(true);
    mockDb.cleanup = null;
    sweep();
    await pause(20);
    const left = [...rowsOf(CUTOFFS), ...rowsOf(REQUESTS)];
    expect(left.some(({ userId }) => userId === 2)).toBe(false);
  });

  it('keep the revocation when their cleanup fails', async () => {
    mockDb.cleanup = () => Promise.reject(new Error('database unavailable'));
    expect((await revokeDevice(deviceId)).status).toBe(204);
    await pause(20);
    expect(rowsOf(CUTOFFS)).toHaveLength(1);
  });
});

describe('the relay pulling revocations', () => {
  it('gets every one, a thousand at a time', async () => {
    seedCutoffs(1500);
    mockDb.rows.get(CUTOFFS)?.reverse();
    const first = await page();
    const second = await page(first.nextAfter);
    expect(first.revocations).toHaveLength(1000);
    expect(second.nextAfter).toBeNull();
    expect(
      new Set(
        [...first.revocations, ...second.revocations].map(
          (each: { deviceId: string }) => each.deviceId,
        ),
      ).size,
    ).toBe(1500);
  });

  it('needs its secret', async () => {
    const ask = async (headers: HeadersInit) =>
      (await pull(new Request('http://internal:3000/api', { headers }))).status;
    expect(await ask({})).toBe(401);
    expect(await ask({ authorization: 'Bearer wrong' })).toBe(401);
    mockDb.pullSecret = null;
    expect(await ask({ authorization: 'Bearer null' })).toBe(503);
  });
});
