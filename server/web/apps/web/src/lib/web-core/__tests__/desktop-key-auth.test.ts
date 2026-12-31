import { createHash } from 'node:crypto';
import { CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION } from '@canopy/protocol/canopy-core';
import {
  desktopKeyHolder,
  webCoreConnectionOwnerStands,
} from '../connection-owner';
import {
  openWebCoreConnection,
  resolveWebCoreSession,
  serveWebCoreMessage,
  WEB_CORE_CONNECTION_TOKEN_PREFIX,
  type WebCoreSession,
} from '../connections';
import { webCoreTestSession } from './outcome';

interface KeyRow {
  id: number;
  userId: number;
  source: string;
  scope: string | null;
  expiresAt: Date | null;
  user: { status: string; isServiceAccount: boolean };
}
interface ConnectionRow {
  id: number;
  externalId: string;
  expiresAt: Date;
  userApiKeyId: number | null;
  [field: string]: unknown;
}

const ACCOUNT = { ...webCoreTestSession(11).user, status: 'ACTIVE' };
const KEY: KeyRow = {
  id: 3,
  userId: ACCOUNT.id,
  source: 'OAUTH_DESKTOP',
  scope: null,
  expiresAt: null,
  user: { status: 'ACTIVE', isServiceAccount: false },
};
const API_USER = {
  apiKeyId: 3,
  apiKeySource: 'OAUTH_DESKTOP',
  id: ACCOUNT.id,
  isServiceAccount: false,
};
const mockState: {
  key: KeyRow | null;
  connections: ConnectionRow[];
  brand: { id: string };
  apiUser: object;
  account: object | null;
} = {
  key: KEY,
  connections: [],
  brand: { id: 'canopy' },
  apiUser: {},
  account: ACCOUNT,
};
const mockAccount = () => ACCOUNT;
type Where = Record<string, unknown>;

jest.mock('@/lib/prisma', () => {
  const keyOf = ({ userApiKeyId }: { userApiKeyId: number | null }) =>
    mockState.key?.id === userApiKeyId ? mockState.key : null;
  const find = (where: Where) => {
    const row = mockState.connections.find((each) =>
      Object.entries(where).every(([field, value]) =>
        typeof value === 'object' && value !== null && 'gt' in value
          ? Number(each[field]) > Number(value.gt)
          : each[field] === value,
      ),
    );
    return row ? { ...row, session: null, userApiKey: keyOf(row) } : null;
  };
  const prisma = {
    userApiKey: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        keyOf({ userApiKeyId: where.id }),
    },
    webCoreConnection: {
      create: async ({ data }: { data: { expiresAt: Date } }) => {
        const id = mockState.connections.length + 1;
        const externalId = `00000000-0000-4000-8000-00000000000${id}`;
        mockState.connections.push({
          protocolVersion: null,
          tokenHash: null,
          sessionId: null,
          userApiKeyId: null,
          ...data,
          id,
          externalId,
        });
        return { externalId };
      },
      findFirst: async ({ where }: { where: Where }) => find(where),
      findUnique: async ({ where }: { where: Where }) => find(where),
      update: async () => ({}),
    },
    webCoreClientLease: { findFirst: async () => null },
    $queryRaw: async ({
      strings,
      values,
    }: {
      strings: string[];
      values: unknown[];
    }) => {
      const where: Record<string, unknown> = {};
      for (const [at, value] of values.entries()) {
        const column = /"(\w+)" = $/.exec(strings[at] ?? '')?.[1] ?? '';
        const field = column.replace(/_(\w)/g, (_all, letter: string) =>
          letter.toUpperCase(),
        );
        where[field] = value;
      }
      const row = find(where);
      return row ? [{ id: row.id }] : [];
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return { prisma };
});
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => mockState.apiUser,
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  loadCurrentAccountUser: async (id: number) =>
    id === mockAccount().id ? mockState.account : null,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () => mockState.brand,
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockAccount() }),
  getCurrentBrowserSessionRowId: async () => 7,
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/web-core/identity', () => ({
  WebCoreIdentityUnavailableError: class extends Error {},
  webCoreIdentity: () => ({
    runtimeId: 'web-core',
    authorityId: 'web-core:canopy',
    runtimeKind: 'hosted',
  }),
  webCorePrincipalId: (user: { externalId: string }) =>
    `user:${user.externalId}`,
}));
jest.mock('@/lib/web-core/manifest', () => ({
  ...jest.requireActual('@/lib/web-core/manifest'),
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
jest.mock('@/lib/web-core/pushes', () => ({}));
jest.mock('@/lib/web-core/streams', () => ({}));

beforeEach(() => {
  Object.assign(mockState, {
    key: KEY,
    connections: [],
    brand: { id: 'canopy' },
    apiUser: { ok: true, user: API_USER },
    account: ACCOUNT,
  });
});

const signIn = (bearer?: string, connectionId?: string) =>
  resolveWebCoreSession(
    new Request('https://canopy.example.com/api/cloud/core/connections', {
      method: 'POST',
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    }),
    connectionId,
  );
async function status(
  ...args: Parameters<typeof signIn>
): Promise<number | 'ok'> {
  const answer = await signIn(...args);
  return answer instanceof Response ? answer.status : 'ok';
}
async function open(bearer?: string) {
  const session = await signIn(bearer);
  if (session instanceof Response) throw new Error('refused');
  const { connectionId, connectionToken } =
    await openWebCoreConnection(session);
  return { session, connectionId, token: connectionToken ?? '' };
}
const initialize = (
  session: WebCoreSession,
  connectionId: string,
  protocolVersion = 1,
) =>
  serveWebCoreMessage(session, connectionId, {
    jsonrpc: '2.0',
    id: 1,
    method: 'core.runtime.initialize',
    params: {
      client: {
        name: 'client',
        version: '1',
        protocolVersions: [protocolVersion],
        capabilities: [],
      },
    },
  });

it('opens a connection as the desktop key’s person, with a token it keeps only as a hash', async () => {
  const desktop = await open('csk_desktop');
  const browser = await open();
  expect(desktop.session.auth).toEqual({
    kind: 'desktop-key',
    userApiKeyId: 3,
  });
  for (const field of ['principalId', 'user', 'brandId'] as const)
    expect(desktop.session[field]).toEqual(browser.session[field]);
  expect(desktop.token.startsWith(WEB_CORE_CONNECTION_TOKEN_PREFIX)).toBe(true);
  expect(browser.token).toBe('');
  const [row] = mockState.connections;
  expect(row).toMatchObject({
    externalId: desktop.connectionId,
    userApiKeyId: 3,
    sessionId: null,
    tokenHash: createHash('sha256').update(desktop.token).digest('hex'),
  });
  expect(JSON.stringify(row)).not.toContain(desktop.token);
});

const user = (overrides: object) => ({
  apiUser: { ok: true, user: { ...API_USER, ...overrides } },
});
const failing = (code: number) => ({
  apiUser: { ok: false, status: code, error: 'No.' },
});
it.each<[string, Partial<typeof mockState>, number]>([
  ['an expired key', failing(401), 401],
  ['a scoped key', failing(403), 403],
  ['a key made by hand', user({ apiKeySource: 'MANUAL' }), 403],
  ['a guest’s key', user({ apiKeySource: 'GUEST' }), 403],
  ['an agent session’s key', user({ apiKeySource: 'COWORK_SESSION' }), 403],
  ['a service account’s key', user({ apiKeySource: 'SERVICE_ACCOUNT' }), 403],
  ['a service account', user({ isServiceAccount: true }), 403],
  [
    'an account that isn’t active',
    { account: { ...ACCOUNT, status: 'PENDING' } },
    403,
  ],
  ['a deleted account', { account: null }, 403],
])('refuses to open a connection for %s', async (_who, change, code) => {
  expect(await status('csk_desktop')).toBe('ok');
  Object.assign(mockState, change);
  expect(await status('csk_desktop')).toBe(code);
});

it('takes a connection’s token only for that connection, on its brand, until it expires', async () => {
  const { connectionId, token } = await open('csk_desktop');
  const other = await open('csk_desktop');
  expect(await status(token, connectionId)).toBe('ok');
  expect(await status(token, other.connectionId)).toBe(401);
  expect(await status('csk_desktop', connectionId)).toBe(401);
  expect(
    await status(`${WEB_CORE_CONNECTION_TOKEN_PREFIX}guess`, connectionId),
  ).toBe(401);
  mockState.brand = { id: 'unstoppable-code' };
  expect(await status(token, connectionId)).toBe(401);
  mockState.brand = { id: 'canopy' };
  const [row] = mockState.connections;
  if (row) row.expiresAt = new Date(Date.now() - 1_000);
  expect(await status(token, connectionId)).toBe(401);
});

it('serves a connection only to the key and brand that opened it', async () => {
  const mine = await open('csk_desktop');
  mockState.apiUser = { ok: true, user: { ...API_USER, apiKeyId: 4 } };
  const another = await open('csk_desktop');
  const browser = await open();
  for (const [session, connectionId] of [
    [another.session, mine.connectionId],
    [browser.session, mine.connectionId],
    [mine.session, another.connectionId],
    [mine.session, browser.connectionId],
    [{ ...mine.session, brandId: 'unstoppable-code' }, mine.connectionId],
  ] as const)
    expect(await initialize(session, connectionId)).toBe('not_found');
  expect(await initialize(mine.session, mine.connectionId)).toMatchObject({
    result: {},
  });
  expect(await desktopKeyHolder(4)).toBeNull();
});

const CLOSED = { status: 'INACTIVE', isServiceAccount: false };
it.each<[string, Partial<typeof mockState>, number]>([
  ['is revoked', { key: null }, 401],
  [
    'expires',
    { key: { ...KEY, expiresAt: new Date(Date.now() - 1_000) } },
    401,
  ],
  ['is scoped to something else', { key: { ...KEY, scope: 'llm-proxy' } }, 401],
  [
    'belongs to a closed account',
    {
      key: { ...KEY, user: CLOSED },
      account: { ...ACCOUNT, status: 'INACTIVE' },
    },
    403,
  ],
])(
  'ends everything a desktop key opened once it %s',
  async (_case, change, code) => {
    const { connectionId, token } = await open('csk_desktop');
    const stands = async () => [
      await status(token, connectionId),
      await webCoreConnectionOwnerStands(1),
      await desktopKeyHolder(3),
    ];
    expect(await stands()).toEqual(['ok', true, ACCOUNT.id]);
    Object.assign(mockState, change);
    expect(await stands()).toEqual([code, false, null]);
  },
);

it.each<[string, string | undefined, object]>([
  [
    'a desktop whose connection it is',
    'csk_desktop',
    {
      methods: [{ kind: 'desktop-key' }],
      principal: { userId: ACCOUNT.externalId, brandId: 'canopy' },
    },
  ],
  ['a browser it is signed in', undefined, { methods: [] }],
])(
  'tells %s, or to update when it is too old',
  async (_client, bearer, authentication) => {
    const { session, connectionId } = await open(bearer);
    expect(await initialize(session, connectionId)).toMatchObject({
      result: {
        authentication: { required: true, ...authentication },
        capabilities: {
          schemaRevisions: {
            'core.chat.events': CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
          },
        },
      },
    });
    const reply = await initialize(session, connectionId, 999);
    expect(reply).toMatchObject({
      error: {
        data: {
          kind: 'failed_precondition',
          details: { action: 'restart_or_update' },
          retry: { kind: 'never' },
        },
      },
    });
    expect(reply).not.toHaveProperty('result');
  },
);
