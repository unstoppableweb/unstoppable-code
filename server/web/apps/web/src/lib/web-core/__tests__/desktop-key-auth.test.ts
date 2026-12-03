import { createHash } from 'node:crypto';

type KeyRow = {
  id: number;
  userId: number;
  source: string;
  scope: string | null;
  expiresAt: Date | null;
  user: { status: string; isServiceAccount: boolean };
};
type ConnectionRow = {
  id: number;
  externalId: string;
  brandId: string;
  expiresAt: Date;
  protocolVersion: number | null;
  tokenHash: string | null;
  sessionId: number | null;
  userApiKeyId: number | null;
};

const mockDb: { keys: Map<number, KeyRow>; connections: ConnectionRow[] } = {
  keys: new Map(),
  connections: [],
};
const keyOf = (row: ConnectionRow | undefined): KeyRow | null =>
  row?.userApiKeyId == null
    ? null
    : (mockDb.keys.get(row.userApiKeyId) ?? null);
type Where = Partial<ConnectionRow> & { expiresAt?: { gt: Date } };
const matches = (row: ConnectionRow, where: Where): boolean =>
  Object.entries(where).every(([field, value]) =>
    field === 'expiresAt' && typeof value === 'object' && value !== null
      ? row.expiresAt > (value as { gt: Date }).gt
      : row[field as keyof ConnectionRow] === value,
  );

jest.mock('@/lib/prisma', () => {
  const connection = {
    create: async ({
      data,
    }: {
      data: Pick<ConnectionRow, 'brandId' | 'expiresAt'> &
        Partial<ConnectionRow>;
    }) => {
      const row: ConnectionRow = {
        id: mockDb.connections.length + 1,
        externalId: `00000000-0000-4000-8000-00000000000${mockDb.connections.length + 1}`,
        protocolVersion: null,
        tokenHash: null,
        sessionId: null,
        userApiKeyId: null,
        ...data,
      };
      mockDb.connections.push(row);
      return { externalId: row.externalId };
    },
    findFirst: async ({ where }: { where: Where }) => {
      const row = mockDb.connections.find((each) => matches(each, where));
      return row === undefined
        ? null
        : { id: row.id, expiresAt: row.expiresAt, userApiKey: keyOf(row) };
    },
    findUnique: async ({ where }: { where: { id: number } }) => {
      const row = mockDb.connections.find((each) => each.id === where.id);
      if (row === undefined) return null;
      return { ...row, session: null, userApiKey: keyOf(row) };
    },
    update: async () => ({}),
  };
  return {
    prisma: {
      userApiKey: {
        findUnique: async ({ where }: { where: { id: number } }) =>
          mockDb.keys.get(where.id) ?? null,
      },
      webCoreConnection: connection,
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          $queryRaw: async () => {
            const row = mockDb.connections[0];
            return row ? [{ id: row.id }] : [];
          },
          webCoreConnection: connection,
          webCoreClientLease: { findFirst: async () => null },
        }),
    },
  };
});
const mockApiUser = jest.fn();
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: (...args: unknown[]) => mockApiUser(...args),
}));
const mockAccountUser = jest.fn();
jest.mock('@/lib/account/auth-gate-service', () => ({
  loadCurrentAccountUser: (...args: unknown[]) => mockAccountUser(...args),
}));
const mockBrand = { id: 'canopy' };
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () => mockBrand,
}));
const mockBrowserUser = jest.fn();
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockBrowserUser() }),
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
  webCorePrincipalId: (user: { externalId: string; isAnonymous: boolean }) =>
    user.isAnonymous ? null : `user:${user.externalId}`,
}));
/** On: initialize reads the production manifest (CAN-6924). */
const mockRealManifest = { on: false };
const mockActualManifest = () =>
  jest.requireActual<typeof import('@/lib/web-core/manifest')>(
    '@/lib/web-core/manifest',
  );
jest.mock('@/lib/web-core/manifest', () => ({
  isWebCoreOperation: () => false,
  WEB_CORE_HANDLERS: {},
  webCoreGrants: (...args: [string]) =>
    mockRealManifest.on
      ? mockActualManifest().webCoreGrants(...args)
      : new Set<string>(),
  webCoreRetryAfterTransient: () => undefined,
  webCoreManifestOperations: (
    ...args: [ReadonlySet<string>, ReadonlySet<string>, boolean]
  ) =>
    mockRealManifest.on
      ? mockActualManifest().webCoreManifestOperations(...args)
      : [],
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
jest.mock('@/lib/web-core/pushes', () => ({ enqueueWebCorePush: jest.fn() }));
jest.mock('@/lib/web-core/streams', () => ({
  openWebCoreSubscription: jest.fn(),
}));

import { CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION } from '@canopy/protocol/canopy-core';
import {
  openWebCoreConnection,
  resolveWebCoreSession,
  serveWebCoreMessage,
  WEB_CORE_CONNECTION_TOKEN_PREFIX,
  type WebCoreSession,
} from '../connections';
import {
  desktopKeyHolder,
  webCoreConnectionOwnerStands,
} from '../connection-owner';

const ACCOUNT = {
  id: 11,
  externalId: 'u-11',
  name: 'Desk User',
  email: 'desk@example.com',
  emailVerified: true,
  image: null,
  role: 'user',
  status: 'ACTIVE',
  twoFactorEnabled: true,
  isAnonymous: false,
  inviteLimit: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  personalOrganizationId: 5,
  personalOrganizationExternalId: 'org-personal',
  organizationExternalIds: ['org-personal', 'org-team'],
  organizationTeamExternalIds: [],
};

function desktopKey(overrides: Partial<KeyRow> = {}): KeyRow {
  return {
    id: 3,
    userId: ACCOUNT.id,
    source: 'OAUTH_DESKTOP',
    scope: null,
    expiresAt: null,
    user: { status: 'ACTIVE', isServiceAccount: false },
    ...overrides,
  };
}

function apiUser(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    user: {
      apiKeyId: 3,
      apiKeySource: 'OAUTH_DESKTOP',
      id: ACCOUNT.id,
      isServiceAccount: false,
      ...overrides,
    },
  };
}

const request = (bearer?: string): Request =>
  new Request('https://canopy.example.com/api/cloud/core/connections', {
    method: 'POST',
    headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
  });

async function openWithKey(): Promise<{
  session: WebCoreSession;
  connectionId: string;
  token: string;
}> {
  const session = await resolveWebCoreSession(request('csk_desktop'));
  if (session instanceof Response) throw new Error('refused');
  const opened = await openWebCoreConnection(session);
  if (opened.connectionToken === undefined) throw new Error('no token');
  return {
    session,
    connectionId: opened.connectionId,
    token: opened.connectionToken,
  };
}

describe('desktop key authentication on the web core (CAN-5989)', () => {
  beforeEach(() => {
    mockDb.keys = new Map([[3, desktopKey()]]);
    mockDb.connections = [];
    mockBrand.id = 'canopy';
    mockApiUser.mockReset();
    mockApiUser.mockResolvedValue(apiUser());
    mockAccountUser.mockReset();
    mockAccountUser.mockResolvedValue(ACCOUNT);
    mockBrowserUser.mockReturnValue(ACCOUNT);
    mockRealManifest.on = false;
  });

  it('opens a connection with an OAuth desktop key and returns its token once, stored only as a hash', async () => {
    const { session, connectionId, token } = await openWithKey();
    expect(session.auth).toEqual({ kind: 'desktop-key', userApiKeyId: 3 });
    expect(token.startsWith(WEB_CORE_CONNECTION_TOKEN_PREFIX)).toBe(true);
    const [row] = mockDb.connections;
    expect(row).toMatchObject({
      externalId: connectionId,
      userApiKeyId: 3,
      sessionId: null,
      brandId: 'canopy',
      tokenHash: createHash('sha256').update(token).digest('hex'),
    });
    expect(JSON.stringify(row)).not.toContain(token);
    // A browser session's connection gets no token.
    const browser = await resolveWebCoreSession(request());
    if (browser instanceof Response) throw new Error('refused');
    expect(await openWebCoreConnection(browser)).toEqual({
      connectionId: expect.any(String),
    });
  });

  it('refuses every key but an active OAuth desktop key, as the auth-link exchange refuses them', async () => {
    const status = async (): Promise<number | 'ok'> => {
      const answer = await resolveWebCoreSession(request('csk_desktop'));
      return answer instanceof Response ? answer.status : 'ok';
    };
    mockApiUser.mockResolvedValueOnce({
      ok: false,
      status: 401,
      error: 'API key has expired',
    });
    expect(await status()).toBe(401);
    mockApiUser.mockResolvedValueOnce({
      ok: false,
      status: 403,
      error: 'scoped',
    });
    expect(await status()).toBe(403);
    for (const source of [
      'MANUAL',
      'GUEST',
      'COWORK_SESSION',
      'SERVICE_ACCOUNT',
    ]) {
      mockApiUser.mockResolvedValueOnce(apiUser({ apiKeySource: source }));
      expect(await status()).toBe(403);
    }
    mockApiUser.mockResolvedValueOnce(apiUser({ isServiceAccount: true }));
    expect(await status()).toBe(403);
    mockAccountUser.mockResolvedValueOnce({ ...ACCOUNT, status: 'PENDING' });
    expect(await status()).toBe(403);
    mockAccountUser.mockResolvedValueOnce(null);
    expect(await status()).toBe(403);
    expect(await status()).toBe('ok');
  });

  it('a desktop key is refused on a connection route; only the open takes it', async () => {
    const answer = await resolveWebCoreSession(
      request('csk_desktop'),
      '00000000-0000-4000-8000-000000000001',
    );
    expect(answer).toBeInstanceOf(Response);
    expect(answer instanceof Response && answer.status).toBe(401);
  });

  it('a connection token works only for its own connection, brand and lifetime, and while its key stands', async () => {
    const { connectionId, token } = await openWithKey();
    const resolve = async (
      id: string,
      bearer = token,
    ): Promise<number | 'ok'> => {
      const answer = await resolveWebCoreSession(request(bearer), id);
      return answer instanceof Response ? answer.status : 'ok';
    };
    expect(await resolve(connectionId)).toBe('ok');
    expect(await resolve('00000000-0000-4000-8000-0000000000ff')).toBe(401);
    expect(
      await resolve(connectionId, `${WEB_CORE_CONNECTION_TOKEN_PREFIX}guess`),
    ).toBe(401);
    mockBrand.id = 'unstoppable-code';
    expect(await resolve(connectionId)).toBe(401);
    mockBrand.id = 'canopy';
    mockDb.keys.set(3, desktopKey({ scope: 'llm-proxy' }));
    expect(await resolve(connectionId)).toBe(401);
    mockDb.keys.set(3, desktopKey({ expiresAt: new Date(Date.now() - 1000) }));
    expect(await resolve(connectionId)).toBe(401);
    mockDb.keys.set(3, desktopKey());
    const [row] = mockDb.connections;
    if (row) row.expiresAt = new Date(Date.now() - 1000);
    expect(await resolve(connectionId)).toBe(401);
    if (row) row.expiresAt = new Date(Date.now() + 60_000);
    // Revoking the key: the cascade leaves the connection with no key.
    mockDb.keys.delete(3);
    expect(await resolve(connectionId)).toBe(401);
  });

  it("the push stream's owner check fails once the key is revoked, expires or its account deactivates", async () => {
    const { connectionId } = await openWithKey();
    const row = mockDb.connections.find(
      (each) => each.externalId === connectionId,
    );
    if (!row) throw new Error('missing row');
    expect(await webCoreConnectionOwnerStands(row.id)).toBe(true);
    mockDb.keys.set(
      3,
      desktopKey({ user: { status: 'INACTIVE', isServiceAccount: false } }),
    );
    expect(await webCoreConnectionOwnerStands(row.id)).toBe(false);
    mockDb.keys.set(3, desktopKey({ expiresAt: new Date(Date.now() - 1) }));
    expect(await webCoreConnectionOwnerStands(row.id)).toBe(false);
    mockDb.keys.delete(3);
    expect(await webCoreConnectionOwnerStands(row.id)).toBe(false);
  });

  it("shared-chat revalidation's key check answers the key's user only while the key stands", async () => {
    expect(await desktopKeyHolder(3)).toBe(ACCOUNT.id);
    mockDb.keys.set(
      3,
      desktopKey({ user: { status: 'INACTIVE', isServiceAccount: false } }),
    );
    expect(await desktopKeyHolder(3)).toBeNull();
    mockDb.keys.set(3, desktopKey({ scope: 'llm-proxy' }));
    expect(await desktopKeyHolder(3)).toBeNull();
    mockDb.keys.delete(3);
    expect(await desktopKeyHolder(3)).toBeNull();
  });

  it('a desktop-key session carries the same principal and organization context as a browser session', async () => {
    const { session } = await openWithKey();
    const browser = await resolveWebCoreSession(request());
    if (browser instanceof Response) throw new Error('refused');
    expect(session.principalId).toBe(browser.principalId);
    expect(session.user).toEqual(browser.user);
    expect(session.brandId).toBe(browser.brandId);
    expect(mockAccountUser).toHaveBeenCalledWith(ACCOUNT.id);
  });

  it('core.runtime.initialize tells a desktop-key connection whose it is', async () => {
    const { session, connectionId } = await openWithKey();
    const reply = await serveWebCoreMessage(session, connectionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.runtime.initialize',
      params: {
        client: {
          name: 'desktop',
          version: '1',
          protocolVersions: [1],
          capabilities: [],
        },
      },
    });
    expect(reply).toMatchObject({
      result: {
        authentication: {
          required: true,
          methods: [{ kind: 'desktop-key' }],
          principal: { userId: 'u-11', brandId: 'canopy' },
        },
      },
    });
  });

  // CAN-6924: the browser keeps a shared chat's recipient on REST unless
  // initialize offers core.chat.events revision 6, whose scope names a chat.
  it("core.runtime.initialize offers a browser session core.chat.events revision 6, as a shared chat's recipient needs", async () => {
    mockRealManifest.on = true;
    const session = await resolveWebCoreSession(request());
    if (session instanceof Response) throw new Error('refused');
    const { connectionId } = await openWebCoreConnection(session);
    const reply = await serveWebCoreMessage(session, connectionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.runtime.initialize',
      params: {
        client: {
          name: 'browser',
          version: '1',
          protocolVersions: [1],
          capabilities: [],
        },
      },
    });
    expect(reply).toMatchObject({
      result: {
        capabilities: {
          schemaRevisions: {
            'core.chat.events': CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
          },
        },
      },
    });
  });

  // CAN-4186: release compatibility is forward-only, so a desktop or browser
  // client the web core no longer speaks is told to update, never served.
  it('core.runtime.initialize refuses a client with no supported protocol version and tells it to update', async () => {
    const openDesktop = async () => {
      const { session, connectionId } = await openWithKey();
      return { session, connectionId };
    };
    const openBrowser = async () => {
      const session = await resolveWebCoreSession(request());
      if (session instanceof Response) throw new Error('refused');
      return {
        session,
        connectionId: (await openWebCoreConnection(session)).connectionId,
      };
    };
    for (const [kind, open] of [
      ['desktop-key', openDesktop],
      ['browser', openBrowser],
    ] as const) {
      // One connection per run: the gate's row lookup serves exactly it.
      mockDb.connections = [];
      const { session, connectionId } = await open();
      expect(session.auth.kind).toBe(kind);
      expect(mockDb.connections.map((row) => row.externalId)).toEqual([
        connectionId,
      ]);
      const reply = await serveWebCoreMessage(session, connectionId, {
        jsonrpc: '2.0',
        id: 1,
        method: 'core.runtime.initialize',
        params: {
          client: {
            name: 'old-client',
            version: '0',
            protocolVersions: [999],
            capabilities: [],
          },
        },
      });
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
    }
  });
});
