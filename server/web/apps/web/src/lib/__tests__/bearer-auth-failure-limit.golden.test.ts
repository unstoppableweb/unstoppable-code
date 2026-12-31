import { createHash } from 'node:crypto';

const mockLogLines: Array<{
  level: string;
  message: string;
  meta: unknown;
  bindings: unknown;
}> = [];
const mockLookups: string[] = [];
const mockMcpLookups: string[] = [];
const mockConnectionLookups: string[] = [];
const mockLookupState: {
  pending: Promise<void> | null;
  fail: boolean;
  failOnce: boolean;
} = { pending: null, fail: false, failOnce: false };

jest.mock('@/lib/logger', () => {
  type Meta = Record<string, unknown> | undefined;
  function make(bindings: Meta): unknown {
    const record =
      (level: string) =>
      (message: string, meta?: Meta): void => {
        mockLogLines.push({ level, message, meta, bindings });
      };
    return {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      child: (more: Meta) => make({ ...(bindings ?? {}), ...(more ?? {}) }),
    };
  }
  return {
    loggerFor: (scope: string, meta?: Meta) => make({ ...(meta ?? {}), scope }),
    logger: make({ scope: 'web' }),
  };
});

const VALID_TOKEN = `csk_${'v'.repeat(43)}`;
const SECOND_VALID_TOKEN = `csk_${'w'.repeat(43)}`;
const sha = (token: string): string =>
  createHash('sha256').update(token).digest('hex');
const COLD_VALID_TOKEN = `csk_${'c'.repeat(43)}`;
const BURST_VALID_TOKEN = `csk_${'b'.repeat(43)}`;
const VALID_HASHES = new Set([
  sha(VALID_TOKEN),
  sha(SECOND_VALID_TOKEN),
  sha(COLD_VALID_TOKEN),
  sha(BURST_VALID_TOKEN),
]);
const REVOKED_MCP_TOKEN = `camcp_at_${'r'.repeat(43)}`;
const EXPIRED_MCP_TOKEN = `camcp_at_${'x'.repeat(43)}`;
const STALE_CONNECTION_TOKEN = `cwc_${'s'.repeat(43)}`;
const EXPIRED_CONNECTION_TOKEN = `cwc_${'t'.repeat(43)}`;
const EXPIRED_TOKEN = `csk_${'e'.repeat(43)}`;
const EXPIRED_HASH = sha(EXPIRED_TOKEN);

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: async (_sql: TemplateStringsArray, tokenHash: string) => {
      mockLookups.push(tokenHash);
      if (mockLookupState.pending) await mockLookupState.pending;
      if (mockLookupState.fail) throw new Error('database unavailable');
      if (mockLookupState.failOnce) {
        mockLookupState.failOnce = false;
        throw new Error('database unavailable');
      }
      const expired = tokenHash === EXPIRED_HASH;
      if (!expired && !VALID_HASHES.has(tokenHash)) return [];
      return [
        {
          id: 11,
          tokenHash,
          source: 'OAUTH_DESKTOP',
          scope: null,
          expiresAt: expired ? new Date(0) : null,
          lastUsedAt: new Date(),
          coreSessionId: null,
          sessionSpentCredits: 0,
          sessionCeilingCredits: null,
          user: {
            id: 7,
            externalId: 'user-7',
            name: 'Golden',
            email: 'golden@example.test',
            image: null,
            role: 'DEVELOPER',
            status: 'ACTIVE',
            isAnonymous: false,
            isServiceAccount: false,
            organizationUsers: [
              {
                organizationId: 3,
                role: 'OWNER',
                organization: {
                  externalId: 'org-3',
                  personalOwnerUserId: 7,
                  deletedAt: null,
                },
              },
            ],
            organizationTeamUsers: [],
          },
        },
      ];
    },
    userApiKey: {
      updateMany: async () => ({ count: 1 }),
    },
    agentConnectionToken: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        mockMcpLookups.push(where.tokenHash);
        if (mockLookupState.pending) await mockLookupState.pending;
        const revoked = where.tokenHash === sha(REVOKED_MCP_TOKEN);
        if (!revoked && where.tokenHash !== sha(EXPIRED_MCP_TOKEN)) return null;
        return {
          id: 5,
          externalId: 'token-5',
          familyId: 'family-5',
          kind: 'ACCESS',
          revokedAt: revoked ? new Date(0) : null,
          expiresAt: revoked ? new Date(Date.UTC(2100, 0, 1)) : new Date(0),
          agentConnection: {},
        };
      },
    },
    webCoreConnection: {
      findFirst: async ({ where }: { where: { tokenHash: string } }) => {
        mockConnectionLookups.push(where.tokenHash);
        if (mockLookupState.pending) await mockLookupState.pending;
        const expired = where.tokenHash === sha(EXPIRED_CONNECTION_TOKEN);
        if (!expired && where.tokenHash !== sha(STALE_CONNECTION_TOKEN))
          return null;
        return {
          id: 9,
          expiresAt: expired ? new Date(0) : new Date(Date.UTC(2100, 0, 1)),
          userApiKey: {
            id: 11,
            userId: 7,
            source: 'OAUTH_DESKTOP',
            scope: null,
            expiresAt: new Date(0),
          },
        };
      },
    },
  },
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  loadCurrentAccountUser: async () => null,
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: false,
    response: Response.json({ error: 'Unauthorized' }, { status: 401 }),
  }),
  getCurrentBrowserSessionRowId: async () => null,
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () => ({ id: 'canopy' }),
}));
jest.mock('@/lib/web-core/identity', () => ({
  WebCoreIdentityUnavailableError: class extends Error {},
  webCoreIdentity: () => ({
    runtimeId: 'web-core',
    authorityId: 'web-core:canopy',
    runtimeKind: 'hosted',
  }),
  webCorePrincipalId: () => null,
}));
jest.mock('@/lib/web-core/manifest', () => ({
  isWebCoreOperation: () => false,
  WEB_CORE_HANDLERS: {},
  webCoreGrants: () => new Set<string>(),
  webCoreRetryAfterTransient: () => undefined,
  webCoreManifestOperations: () => [],
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
jest.mock('@/lib/web-core/pushes', () => ({ enqueueWebCorePush: jest.fn() }));
jest.mock('@/lib/web-core/streams', () => ({
  openWebCoreSubscription: jest.fn(),
}));
jest.mock('@/lib/teams/personal-organization', () => ({
  ensurePersonalOrganization: async () => null,
}));
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { resolveMcpBearer } from '@/lib/oauth-server/bearer';
import { resolveWebCoreSession } from '@/lib/web-core/connections';
import { POST as prepareDesktopConnectRoute } from '@/app/api/v1/slack/link/desktop-connect/prepare/route';

const WINDOW_SECONDS = 60;
const MAX_PER_TOKEN = 20;
const MAX_PER_IP = 60;
const CONNECTION_ID = '00000000-0000-4000-8000-000000000001';

const forwardingRoute = v1Route('golden/forwarding', async (request) => {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return Response.json({ userId: auth.user.id });
});

const codedRoute = v1Route('golden/coded', async (request) => {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json(
      { error: 'Unauthorized' },
      {
        status: 401,
        headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: 'golden_refusal' },
      },
    );
  return Response.json({ userId: auth.user.id });
});

const notFoundRoute = v1Route('golden/not-found', async (request) => {
  await getCurrentCanopyApiUser(request);
  return Response.json({ error: 'Not found' }, { status: 404 });
});

const doubleResolvingRoute = v1Route('golden/double', async (request) => {
  await getCurrentCanopyApiUser(request, { requireExplicitScope: false });
  const auth = await getCurrentCanopyApiUser(request, {
    requireExplicitScope: false,
  });
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return Response.json({ userId: auth.user.id });
});

const MCP_ENDPOINT = {
  server: 'account',
  resourceUrl: 'https://canopy.test/api/v1/mcp/account',
  issuerUrl: 'https://canopy.test',
  brand: 'canopy',
} as const;

const mcpRoute = v1Route('golden/mcp', async (request) => {
  const bearer = await resolveMcpBearer({
    request,
    authorization: request.headers.get('authorization'),
    endpoint: MCP_ENDPOINT,
  });
  if (!bearer.ok)
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  return Response.json({ ok: true });
});

const retryingRoute = v1Route('golden/retrying', async (request) => {
  const options = { requireExplicitScope: false };
  const auth = await getCurrentCanopyApiUser(request, options).catch(() =>
    getCurrentCanopyApiUser(request, options),
  );
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return Response.json({ userId: auth.user.id });
});

let now = Date.UTC(2026, 10, 28, 12);
let tokenCounter = 0;
const sentTokens: string[] = [];
const savedEnv = {
  hops: process.env.CANOPY_TRUSTED_PROXY_HOPS,
  gateway: process.env.BACKEND_API_GATEWAY_HOSTS,
  global: process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL,
  perToken: process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN,
};

function junkToken(): string {
  tokenCounter += 1;
  return `csk_junk${String(tokenCounter).padStart(6, '0')}${'x'.repeat(30)}`;
}

function mcpToken(): string {
  tokenCounter += 1;
  return `camcp_at_junk${String(tokenCounter).padStart(6, '0')}${'m'.repeat(33)}`;
}

function connectionToken(): string {
  tokenCounter += 1;
  return `cwc_junk${String(tokenCounter).padStart(6, '0')}${'n'.repeat(30)}`;
}

function bearerRequest(token: string, ip: string | null): Request {
  sentTokens.push(token);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (ip !== null) headers['x-forwarded-for'] = ip;
  return new Request('https://canopy.test/api/v1/golden', { headers });
}

async function send(
  token: string,
  ip: string | null,
  route = forwardingRoute,
): Promise<{ status: number; retryAfter: string | null; body: string }> {
  const response = await route(bearerRequest(token, ip));
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: await response.text(),
  };
}

function restore(name: keyof typeof savedEnv, key: string): void {
  const value = savedEnv[name];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeAll(() => {
  process.env.CANOPY_TRUSTED_PROXY_HOPS = '0';
  delete process.env.BACKEND_API_GATEWAY_HOSTS;
  delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL;
  delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN;
});

beforeEach(() => {
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  now += 10 * 60_000;
  mockLookups.length = 0;
  mockMcpLookups.length = 0;
  mockConnectionLookups.length = 0;
  mockLookupState.pending = null;
  mockLookupState.fail = false;
  mockLookupState.failOnce = false;
});

afterAll(() => {
  jest.restoreAllMocks();
  restore('hops', 'CANOPY_TRUSTED_PROXY_HOPS');
  restore('gateway', 'BACKEND_API_GATEWAY_HOSTS');
  restore('global', 'CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL');
  restore('perToken', 'CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN');
});

interface Attempt {
  status: number;
  retryAfter: string | null;
  body: string;
}

async function viaConnection(token: string, ip: string): Promise<Attempt> {
  const answer = await resolveWebCoreSession(
    bearerRequest(token, ip),
    CONNECTION_ID,
  );
  if (!(answer instanceof Response)) throw new Error('expected a refusal');
  return {
    status: answer.status,
    retryAfter: answer.headers.get('retry-after'),
    body: await answer.text(),
  };
}

interface Kind {
  name: string;
  token: () => string;
  attempt: (token: string, ip: string) => Promise<Attempt>;
  lookups: () => number;
  firstBody?: unknown;
  client: 'fills' | 'spares' | 'unchecked';
}

const KINDS: Kind[] = [
  {
    name: 'an unknown API key',
    token: junkToken,
    attempt: (token, ip) => send(token, ip),
    lookups: () => mockLookups.length,
    client: 'fills',
  },
  {
    name: 'an expired API key',
    token: () => EXPIRED_TOKEN,
    attempt: (token, ip) => send(token, ip),
    lookups: () => mockLookups.length,
    firstBody: { error: 'API key has expired' },
    client: 'unchecked',
  },
  {
    name: 'an unknown MCP access token',
    token: mcpToken,
    attempt: (token, ip) => send(token, ip, mcpRoute),
    lookups: () => mockMcpLookups.length,
    client: 'fills',
  },
  {
    name: 'an expired MCP access token',
    token: () => EXPIRED_MCP_TOKEN,
    attempt: (token, ip) => send(token, ip, mcpRoute),
    lookups: () => mockMcpLookups.length,
    client: 'spares',
  },
  {
    name: 'a revoked MCP access token',
    token: () => REVOKED_MCP_TOKEN,
    attempt: (token, ip) => send(token, ip, mcpRoute),
    lookups: () => mockMcpLookups.length,
    client: 'spares',
  },
  {
    name: 'an unknown web core connection token',
    token: connectionToken,
    attempt: viaConnection,
    lookups: () => mockConnectionLookups.length,
    client: 'fills',
  },
  {
    name: 'a connection token whose desktop key no longer stands',
    token: () => STALE_CONNECTION_TOKEN,
    attempt: viaConnection,
    lookups: () => mockConnectionLookups.length,
    client: 'spares',
  },
  {
    name: 'an expired connection token',
    token: () => EXPIRED_CONNECTION_TOKEN,
    attempt: viaConnection,
    lookups: () => mockConnectionLookups.length,
    client: 'spares',
  },
];

const failing = (client: Kind['client']): Kind[] =>
  KINDS.filter((kind) => kind.client === client);

it.each(KINDS.map((kind, index) => [kind.name, kind, index] as const))(
  'refuses %s with 429 and Retry-After before another lookup, from any address, until the window passes',
  async (_name, kind, index) => {
    const token = kind.token();
    const ip = `198.51.100.${10 + index}`;
    for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
      const result = await kind.attempt(token, ip);
      expect(result.status).toBe(401);
      if (attempt === 0 && kind.firstBody !== undefined)
        expect(JSON.parse(result.body)).toEqual(kind.firstBody);
    }
    expect(kind.lookups()).toBe(MAX_PER_TOKEN);

    const throttled = await kind.attempt(token, ip);
    expect(throttled.status).toBe(429);
    expect(Number(throttled.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(throttled.retryAfter)).toBeLessThanOrEqual(WINDOW_SECONDS);
    expect((await kind.attempt(token, `203.0.113.${index}`)).status).toBe(429);
    expect(kind.lookups()).toBe(MAX_PER_TOKEN);

    now += WINDOW_SECONDS * 1000;
    expect((await kind.attempt(token, ip)).status).toBe(401);
    expect(kind.lookups()).toBe(MAX_PER_TOKEN + 1);
  },
);

test('unknown tokens of every kind share one allowance per address, while expired and revoked ones never use it', async () => {
  const ip = '198.51.100.100';
  const spent = failing('fills');
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    const kind = spent[attempt % spent.length];
    expect((await kind.attempt(kind.token(), ip)).status).toBe(401);
  }
  for (const kind of spent) {
    const throttled = await kind.attempt(kind.token(), ip);
    expect(throttled.status).toBe(429);
    expect(throttled.retryAfter).not.toBeNull();
  }
  expect((await send(junkToken(), '198.51.100.101')).status).toBe(401);

  const other = '198.51.100.102';
  for (const kind of failing('spares')) {
    for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
      expect((await kind.attempt(kind.token(), other)).status).toBe(401);
    }
  }
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), other)).status).toBe(401);
  }
  expect((await send(junkToken(), other)).status).toBe(429);
});

test('a token that authenticated keeps being served from a throttled address, and neither successes nor bearers that are not API keys use the allowance', async () => {
  const ip = '198.51.100.110';
  for (let attempt = 0; attempt < MAX_PER_IP * 2; attempt += 1) {
    expect((await send(SECOND_VALID_TOKEN, ip)).status).toBe(200);
  }
  const before = mockLookups.length;
  for (let attempt = 0; attempt < MAX_PER_IP * 2; attempt += 1) {
    expect((await send(`session-token-${attempt}`, ip)).status).toBe(401);
  }
  expect(mockLookups).toHaveLength(before);

  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  const lookupsAtLimit = mockLookups.length;
  const throttled = await send(junkToken(), ip);
  expect(throttled.status).toBe(429);
  expect(throttled.retryAfter).not.toBeNull();
  expect(mockLookups).toHaveLength(lookupsAtLimit);
  expect((await send(SECOND_VALID_TOKEN, ip)).status).toBe(200);
  expect((await send(junkToken(), '198.51.100.111')).status).toBe(401);
});

test('an IPv6 client is one /64, so rotating addresses inside it does not reset the count', async () => {
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    const address = `2001:db8:1:2::${(attempt + 1).toString(16)}`;
    expect((await send(junkToken(), address)).status).toBe(401);
  }
  expect((await send(junkToken(), '2001:db8:1:2:ffff::9')).status).toBe(429);
  expect((await send(junkToken(), '2001:db8:1:3::1')).status).toBe(401);
});

test('without a resolvable client IP, failures share one global bucket that recent tokens skip', async () => {
  process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL = '5';
  try {
    expect((await send(VALID_TOKEN, null)).status).toBe(200);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await send(junkToken(), null)).status).toBe(401);
    }
    const lookupsAtLimit = mockLookups.length;
    const throttled = await send(junkToken(), null);
    expect(throttled.status).toBe(429);
    expect(throttled.retryAfter).not.toBeNull();
    expect(mockLookups).toHaveLength(lookupsAtLimit);
    expect((await send(VALID_TOKEN, null)).status).toBe(200);
    expect((await send(junkToken(), '198.51.100.120')).status).toBe(401);
  } finally {
    delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL;
  }
});

test('no token, nor its database lookup hash, ever reaches a log line or a refusal body', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt <= MAX_PER_TOKEN; attempt += 1) {
    const result = await send(token, '198.51.100.130');
    expect(result.body).not.toContain(token);
  }
  expect(
    mockLogLines.some(
      (line) => line.message === 'bearer_auth_failure_limit.throttled',
    ),
  ).toBe(true);

  const logged = JSON.stringify(mockLogLines);
  for (const sent of new Set(sentTokens)) {
    expect(logged).not.toContain(sent);
    expect(logged).not.toContain(sha(sent));
    expect(logged).not.toContain(sent.slice(4));
  }
});

test('a throttled request keeps its route’s error code, and a handler that answers an unrelated status keeps it', async () => {
  const token = junkToken();
  const ip = '198.51.100.140';
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, ip)).status).toBe(401);
  }
  const response = await codedRoute(bearerRequest(token, ip));
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).not.toBeNull();
  expect(response.headers.get(INSTRUMENTED_ERROR_CODE_HEADER)).toBe(
    'golden_refusal',
  );
  expect(await response.json()).toEqual({
    error: 'Too many failed authentication attempts. Try again later.',
  });
  const unrelated = await send(token, ip, notFoundRoute);
  expect(unrelated.status).toBe(404);
  expect(unrelated.retryAfter).toBeNull();
});

test('a lookup error is never counted, and a request resolved twice or retried after an error counts its token once', async () => {
  mockLookupState.fail = true;
  const failed = junkToken();
  for (let attempt = 0; attempt < MAX_PER_IP + 5; attempt += 1) {
    await expect(send(failed, '198.51.100.150')).rejects.toThrow(
      'database unavailable',
    );
  }
  mockLookupState.fail = false;
  expect((await send(failed, '198.51.100.150')).status).toBe(401);

  const twice = junkToken();
  const retried = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect(
      (await send(twice, '198.51.100.151', doubleResolvingRoute)).status,
    ).toBe(401);
    mockLookupState.failOnce = true;
    expect((await send(retried, '198.51.100.152', retryingRoute)).status).toBe(
      401,
    );
  }
  expect(
    (await send(twice, '198.51.100.151', doubleResolvingRoute)).status,
  ).toBe(429);
  expect((await send(retried, '198.51.100.152', retryingRoute)).status).toBe(
    429,
  );
});

async function burst(
  count: number,
  token: () => string,
  ip: string,
  route = forwardingRoute,
): Promise<Attempt[]> {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = Array.from({ length: count }, () =>
    send(token(), ip, route),
  );
  await new Promise((resolve) => setImmediate(resolve));
  release();
  return Promise.all(requests);
}

test('an MCP bearer resolution answers a throttled unknown access token as throttled, not as invalid', async () => {
  const token = mcpToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, '198.51.100.155', mcpRoute)).status).toBe(401);
  }
  await expect(
    resolveMcpBearer({
      request: bearerRequest(token, '198.51.100.155'),
      authorization: `Bearer ${token}`,
      endpoint: MCP_ENDPOINT,
    }),
  ).resolves.toMatchObject({ ok: false, reason: 'throttled' });
});

test('a concurrent burst of invalid tokens cannot pass the gate while lookups are in flight', async () => {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = Array.from({ length: MAX_PER_IP + 40 }, () =>
    send(junkToken(), '198.51.100.160'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockLookups).toHaveLength(MAX_PER_IP);
  release();
  const results = await Promise.all(requests);
  expect(results.filter((result) => result.status === 401)).toHaveLength(
    MAX_PER_IP,
  );
  expect(results.filter((result) => result.status === 429)).toHaveLength(40);
  expect(mockLookups).toHaveLength(MAX_PER_IP);
});

test('a concurrent burst on one unknown token costs one lookup, whatever kind it is', async () => {
  const key = junkToken();
  const keyResults = await burst(MAX_PER_IP * 2, () => key, '198.51.100.170');
  expect(keyResults.every((result) => result.status === 401)).toBe(true);
  expect(mockLookups).toHaveLength(1);

  const mcp = mcpToken();
  const mcpResults = await burst(
    MAX_PER_IP,
    () => mcp,
    '198.51.100.171',
    mcpRoute,
  );
  expect(mcpResults.every((result) => result.status === 401)).toBe(true);
  expect(mockMcpLookups).toHaveLength(1);
});

test('a concurrent burst on one valid token this process has not seen is served in full with one lookup, and leaves its address the full failure allowance', async () => {
  process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN = '1';
  const ip = '198.51.100.180';
  try {
    const results = await burst(MAX_PER_IP * 2, () => COLD_VALID_TOKEN, ip);
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(mockLookups).toHaveLength(1);
    for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
      expect((await send(junkToken(), ip)).status).toBe(401);
    }
    expect((await send(junkToken(), ip)).status).toBe(429);
  } finally {
    delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN;
  }
});

test('a lookup in flight past its age cap is not joined', async () => {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token = junkToken();
  const ip = '198.51.100.190';
  try {
    const first = send(token, ip);
    await new Promise((resolve) => setImmediate(resolve));
    const joined = send(token, ip);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockLookups).toHaveLength(1);
    now += 10_001;
    const late = send(token, ip);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockLookups).toHaveLength(2);
    release();
    const results = await Promise.all([first, joined, late]);
    expect(results.map((result) => result.status)).toEqual([401, 401, 401]);
  } finally {
    release();
  }
});

test('the Slack desktop-connect route answers a throttled key with its rate_limited refusal', async () => {
  const token = junkToken();
  const ip = '198.51.100.200';
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, ip)).status).toBe(401);
  }
  sentTokens.push(token);
  const response = await prepareDesktopConnectRoute(
    new Request(
      'https://canopy.test/api/v1/slack/link/desktop-connect/prepare',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-forwarded-for': ip,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          deviceId: 'd'.repeat(22),
          installId: '00000000-0000-4000-8000-000000000002',
        }),
      },
    ),
  );
  expect(response.status).toBe(429);
  expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: 'rate_limited',
    code: 'rate_limited',
  });
});
