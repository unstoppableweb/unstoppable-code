// ---------------------------------------------------------------------------
// Golden: failed bearer authentication is limited before the auth work
// (CAN-8014).
//
// Requests go through the real `api/v1` route wrapper and the real API-key
// resolver; only Prisma and the logger are faked. A burst of unknown or expired
// tokens is refused with 429 and Retry-After without another key lookup, even
// when the burst arrives concurrently; an IPv6 client is one /64; a token that
// authenticates is never penalized; a token never reaches a log line; and a
// request with no resolvable client IP falls back to one shared bucket that
// still serves tokens that authenticated recently.
//
// CAN-8220: the hosted MCP access token (`resolveMcpBearer`) and the web core
// connection token (`cwc_`) are held to the same limiter and buckets; the
// handler's error-code header survives the normalized 429; a lookup in flight
// past its age cap is not joined; a burst joins an in-flight lookup before
// the per-token check; and Slack desktop-connect answers its own 429.
// ---------------------------------------------------------------------------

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
    userApiKey: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        mockLookups.push(where.tokenHash);
        if (mockLookupState.pending) await mockLookupState.pending;
        if (mockLookupState.fail) throw new Error('database unavailable');
        if (mockLookupState.failOnce) {
          mockLookupState.failOnce = false;
          throw new Error('database unavailable');
        }
        const expired = where.tokenHash === EXPIRED_HASH;
        if (!expired && !VALID_HASHES.has(where.tokenHash)) return null;
        return {
          id: 11,
          tokenHash: where.tokenHash,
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
                organization: { externalId: 'org-3', personalOwnerUserId: 7 },
              },
            ],
            organizationTeamUsers: [],
          },
        };
      },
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
        // A connection past its expiry, or a live one whose desktop key has
        // since expired.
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
jest.mock('@/lib/llm-proxy/proxy-auth', () => ({
  loadProxyAuthKey: async () => null,
}));

import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { resolveMcpBearer } from '@/lib/oauth-server/bearer';
import { resolveWebCoreSession } from '@/lib/web-core/connections';
import {
  prepareSlackDesktopConnect,
  type DesktopConnectDeps,
} from '@/lib/slack/link/desktop-connect';
import { desktopConnectRefusalResponse } from '@/lib/slack/link/desktop-connect-http';
import { POST as prepareDesktopConnectRoute } from '@/app/api/v1/slack/link/desktop-connect/prepare/route';

const WINDOW_SECONDS = 60;
const MAX_PER_TOKEN = 20;
const MAX_PER_IP = 60;

// The common route shape: forward the resolver's status and error.
const forwardingRoute = v1Route('golden/forwarding', async (request) => {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return Response.json({ userId: auth.user.id });
});

// A route that maps every refusal to its own 401.
const collapsingRoute = v1Route('golden/collapsing', async (request) => {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ userId: auth.user.id });
});

// A route that falls through to its own 404 whatever the resolver said.
const notFoundRoute = v1Route('golden/not-found', async (request) => {
  await getCurrentCanopyApiUser(request);
  return Response.json({ error: 'Not found' }, { status: 404 });
});

// A route whose handler resolves the same request twice with scoped options,
// which are not memoized by the resolver.
const doubleResolvingRoute = v1Route('golden/double', async (request) => {
  await getCurrentCanopyApiUser(request, { requireExplicitScope: false });
  const auth = await getCurrentCanopyApiUser(request, {
    requireExplicitScope: false,
  });
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  return Response.json({ userId: auth.user.id });
});

// A route that marks its refusal with an error code for the observer.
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

const MCP_ENDPOINT = {
  server: 'account',
  resourceUrl: 'https://canopy.test/api/v1/mcp/account',
  issuerUrl: 'https://canopy.test',
  brand: 'canopy',
} as const;

// The hosted MCP endpoint's shape: every refusal is its own 401.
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

// A route that retries the resolver once after a lookup error.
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
  // The web Jest config restores spies before each test, so pin the clock here.
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  // Every case starts in a fresh window.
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

test('a repeated invalid token is refused with 429 and Retry-After before another lookup', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, '198.51.100.10')).status).toBe(401);
  }
  expect(mockLookups).toHaveLength(MAX_PER_TOKEN);

  const throttled = await send(token, '198.51.100.10');
  expect(throttled.status).toBe(429);
  expect(Number(throttled.retryAfter)).toBeGreaterThanOrEqual(1);
  expect(Number(throttled.retryAfter)).toBeLessThanOrEqual(WINDOW_SECONDS);
  expect(mockLookups).toHaveLength(MAX_PER_TOKEN);

  // The same bad token from another address is still refused: the per-token
  // bucket follows the token, and it costs no lookup.
  expect((await send(token, '198.51.100.11')).status).toBe(429);
  expect(mockLookups).toHaveLength(MAX_PER_TOKEN);

  // Another caller behind the first address is not affected by one bad key.
  expect((await send(VALID_TOKEN, '198.51.100.10')).status).toBe(200);

  // The lockout ends with the window.
  now += WINDOW_SECONDS * 1000;
  expect((await send(token, '198.51.100.10')).status).toBe(401);
  expect(mockLookups).toHaveLength(MAX_PER_TOKEN + 2);
});

test('rotating invalid tokens from one address is refused per IP, while a token that authenticated keeps being served', async () => {
  const ip = '198.51.100.20';
  expect((await send(VALID_TOKEN, ip)).status).toBe(200);

  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  const lookupsAtLimit = mockLookups.length;

  const throttled = await send(junkToken(), ip);
  expect(throttled.status).toBe(429);
  expect(throttled.retryAfter).not.toBeNull();
  expect(mockLookups).toHaveLength(lookupsAtLimit);

  // The recently authenticated token is exempt from the IP bucket.
  expect((await send(VALID_TOKEN, ip)).status).toBe(200);
  expect(mockLookups).toHaveLength(lookupsAtLimit + 1);

  // Other addresses are untouched.
  expect((await send(junkToken(), '198.51.100.21')).status).toBe(401);
});

test('successful authentications are never counted', async () => {
  const ip = '198.51.100.30';
  for (let attempt = 0; attempt < MAX_PER_IP * 2; attempt += 1) {
    expect((await send(SECOND_VALID_TOKEN, ip)).status).toBe(200);
  }
  // A real failure from the same address still has its full allowance.
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
});

test('a route that maps refusals to its own status still answers 429 with Retry-After', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, '198.51.100.40', collapsingRoute)).status).toBe(
      401,
    );
  }
  const throttled = await send(token, '198.51.100.40', collapsingRoute);
  expect(throttled.status).toBe(429);
  expect(throttled.retryAfter).not.toBeNull();
  expect(JSON.parse(throttled.body)).toEqual({
    error: 'Too many failed authentication attempts. Try again later.',
  });
});

test('without a resolvable client IP, failures share one global bucket that recent tokens skip', async () => {
  process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL = '5';
  const warningsBefore = mockLogLines.filter(
    (line) => line.message === 'bearer_auth_failure_limit.global_fallback',
  ).length;
  expect((await send(VALID_TOKEN, null)).status).toBe(200);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect((await send(junkToken(), null)).status).toBe(401);
  }
  const lookupsAtLimit = mockLookups.length;
  const throttled = await send(junkToken(), null);
  expect(throttled.status).toBe(429);
  expect(throttled.retryAfter).not.toBeNull();
  expect(mockLookups).toHaveLength(lookupsAtLimit);

  // Valid traffic is never locked out wholesale: a recently authenticated
  // token is served, and callers with a resolvable IP are unaffected.
  expect((await send(VALID_TOKEN, null)).status).toBe(200);
  expect((await send(junkToken(), '198.51.100.50')).status).toBe(401);

  // The fallback is logged at most once a minute, however many requests use it.
  const warnings = mockLogLines.filter(
    (line) => line.message === 'bearer_auth_failure_limit.global_fallback',
  );
  expect(warnings.length - warningsBefore).toBe(1);
  expect(warnings.at(-1)?.level).toBe('warn');

  delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL;
});

test('no token, nor its database lookup hash, ever reaches a log line or a refusal body', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt <= MAX_PER_TOKEN; attempt += 1) {
    const result = await send(token, '198.51.100.60');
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
    // The token body without its prefix, in case a line strips `csk_`.
    expect(logged).not.toContain(sent.slice(4));
  }
});

test('an expired key counts as a failure', async () => {
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    const result = await send(EXPIRED_TOKEN, '198.51.100.70');
    expect(result.status).toBe(401);
    expect(JSON.parse(result.body)).toEqual({ error: 'API key has expired' });
  }
  expect((await send(EXPIRED_TOKEN, '198.51.100.70')).status).toBe(429);
  expect(mockLookups).toHaveLength(MAX_PER_TOKEN);
});

test('a concurrent burst of invalid tokens cannot pass the gate while lookups are in flight', async () => {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const burst = Array.from({ length: MAX_PER_IP + 40 }, () =>
    send(junkToken(), '198.51.100.80'),
  );
  // Every gate decision is made before any lookup settles.
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockLookups).toHaveLength(MAX_PER_IP);
  release();
  const results = await Promise.all(burst);
  expect(results.filter((result) => result.status === 401)).toHaveLength(
    MAX_PER_IP,
  );
  expect(results.filter((result) => result.status === 429)).toHaveLength(40);
  expect(mockLookups).toHaveLength(MAX_PER_IP);
});

test('an IPv6 client is one /64, so rotating addresses inside it does not reset the count', async () => {
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    const address = `2001:db8:1:2::${(attempt + 1).toString(16)}`;
    expect((await send(junkToken(), address)).status).toBe(401);
  }
  expect((await send(junkToken(), '2001:db8:1:2:ffff::9')).status).toBe(429);
  // Another /64 has its own allowance.
  expect((await send(junkToken(), '2001:db8:1:3::1')).status).toBe(401);
});

test('a lookup error is not counted against the token or the client', async () => {
  mockLookupState.fail = true;
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_IP + 5; attempt += 1) {
    await expect(send(token, '198.51.100.90')).rejects.toThrow(
      'database unavailable',
    );
  }
  mockLookupState.fail = false;
  expect((await send(token, '198.51.100.90')).status).toBe(401);
});

test('resolving the same request twice counts its token once', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect(
      (await send(token, '198.51.100.100', doubleResolvingRoute)).status,
    ).toBe(401);
  }
  expect(
    (await send(token, '198.51.100.100', doubleResolvingRoute)).status,
  ).toBe(429);
});

test('a throttled request whose handler answers an unrelated status keeps it', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, '198.51.100.110')).status).toBe(401);
  }
  const result = await send(token, '198.51.100.110', notFoundRoute);
  expect(result.status).toBe(404);
  expect(result.retryAfter).toBeNull();
});

async function burst(
  count: number,
  token: () => string,
  ip: string,
): Promise<Array<{ status: number }>> {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = Array.from({ length: count }, () => send(token(), ip));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  return Promise.all(requests);
}

test('a concurrent burst on one valid token that this process has not seen is served in full with one lookup', async () => {
  const results = await burst(
    MAX_PER_IP * 2,
    () => COLD_VALID_TOKEN,
    '198.51.100.120',
  );
  expect(results.every((result) => result.status === 200)).toBe(true);
  expect(mockLookups).toHaveLength(1);
});

test('a concurrent burst on one invalid token costs one lookup', async () => {
  const token = junkToken();
  const results = await burst(MAX_PER_IP * 2, () => token, '198.51.100.130');
  expect(results.every((result) => result.status === 401)).toBe(true);
  expect(mockLookups).toHaveLength(1);
});

test('a busy known-good client leaves its address the full failure allowance', async () => {
  const ip = '198.51.100.140';
  expect((await send(VALID_TOKEN, ip)).status).toBe(200);
  mockLookups.length = 0;
  const results = await burst(MAX_PER_IP * 2, () => VALID_TOKEN, ip);
  expect(results.every((result) => result.status === 200)).toBe(true);
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  expect((await send(junkToken(), ip)).status).toBe(429);
});

test('a retry after a lookup error on the same request still counts the failure', async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    mockLookupState.failOnce = true;
    expect((await send(token, '198.51.100.150', retryingRoute)).status).toBe(
      401,
    );
  }
  expect((await send(token, '198.51.100.150', retryingRoute)).status).toBe(429);
});

test('a flood of bearers that are not API keys costs no lookups and leaves a fresh key its full allowance', async () => {
  const ip = '198.51.100.160';
  for (let attempt = 0; attempt < MAX_PER_IP * 2; attempt += 1) {
    const result = await send(`session-token-${attempt}`, ip);
    expect(result.status).toBe(401);
  }
  expect(mockLookups).toHaveLength(0);
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  expect((await send(junkToken(), ip)).status).toBe(429);
});

// ---------------------------------------------------------------------------
// CAN-8220
// ---------------------------------------------------------------------------

const CONNECTION_ID = '00000000-0000-4000-8000-000000000001';

async function resolveConnection(
  token: string,
  ip: string,
): Promise<{ status: number; retryAfter: string | null }> {
  const answer = await resolveWebCoreSession(
    bearerRequest(token, ip),
    CONNECTION_ID,
  );
  if (!(answer instanceof Response)) throw new Error('expected a refusal');
  return {
    status: answer.status,
    retryAfter: answer.headers.get('retry-after'),
  };
}

test('a repeated unknown hosted MCP access token is throttled before another lookup', async () => {
  const token = mcpToken();
  const ip = '198.51.100.170';
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, ip, mcpRoute)).status).toBe(401);
  }
  expect(mockMcpLookups).toHaveLength(MAX_PER_TOKEN);
  const resolution = await resolveMcpBearer({
    request: bearerRequest(token, ip),
    authorization: `Bearer ${token}`,
    endpoint: MCP_ENDPOINT,
  });
  expect(resolution).toMatchObject({ ok: false, reason: 'throttled' });
  const throttled = await send(token, ip, mcpRoute);
  expect(throttled.status).toBe(429);
  expect(Number(throttled.retryAfter)).toBeGreaterThanOrEqual(1);
  expect(mockMcpLookups).toHaveLength(MAX_PER_TOKEN);
});

test('unknown MCP access tokens share the client bucket with API keys', async () => {
  const ip = '198.51.100.180';
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    const token = attempt % 2 === 0 ? junkToken() : mcpToken();
    const route = token.startsWith('csk_') ? forwardingRoute : mcpRoute;
    expect((await send(token, ip, route)).status).toBe(401);
  }
  // Rotating junk across both kinds from one address reaches one limit.
  expect((await send(junkToken(), ip)).status).toBe(429);
  expect((await send(mcpToken(), ip, mcpRoute)).status).toBe(429);
});

test('an expired or revoked MCP access token keeps its 401, counts against itself only, and never fills the client bucket', async () => {
  // A row proves the token was real; its client refreshes on the 401, and
  // many such clients behind one egress address must not throttle anyone
  // else. A client looping on one refused token is still held to its token.
  const ip = '198.51.100.185';
  for (const token of [EXPIRED_MCP_TOKEN, REVOKED_MCP_TOKEN]) {
    for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
      expect((await send(token, ip, mcpRoute)).status).toBe(401);
    }
    const lookups = mockMcpLookups.length;
    expect((await send(token, ip, mcpRoute)).status).toBe(429);
    expect(mockMcpLookups).toHaveLength(lookups);
  }
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  expect((await send(junkToken(), ip)).status).toBe(429);
});

test('a concurrent burst on one unknown MCP access token costs one lookup', async () => {
  const token = mcpToken();
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = Array.from({ length: MAX_PER_IP }, () =>
    send(token, '198.51.100.190', mcpRoute),
  );
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all(requests);
  expect(results.every((result) => result.status === 401)).toBe(true);
  expect(mockMcpLookups).toHaveLength(1);
});

test('a repeated unknown web core connection token is throttled before another lookup', async () => {
  const token = connectionToken();
  const ip = '198.51.100.200';
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await resolveConnection(token, ip)).status).toBe(401);
  }
  expect(mockConnectionLookups).toHaveLength(MAX_PER_TOKEN);
  const throttled = await resolveConnection(token, ip);
  expect(throttled.status).toBe(429);
  expect(Number(throttled.retryAfter)).toBeGreaterThanOrEqual(1);
  expect(mockConnectionLookups).toHaveLength(MAX_PER_TOKEN);
  // The same client's API-key failures count toward the same client bucket.
  for (let attempt = MAX_PER_TOKEN; attempt < MAX_PER_IP; attempt += 1) {
    expect((await resolveConnection(connectionToken(), ip)).status).toBe(401);
  }
  expect((await send(junkToken(), ip)).status).toBe(429);
});

test("the normalized 429 keeps the handler's error-code header", async () => {
  const token = junkToken();
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, '198.51.100.210', codedRoute)).status).toBe(401);
  }
  const response = await codedRoute(bearerRequest(token, '198.51.100.210'));
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).not.toBeNull();
  expect(response.headers.get(INSTRUMENTED_ERROR_CODE_HEADER)).toBe(
    'golden_refusal',
  );
});

test('a lookup in flight past its age cap is not joined', async () => {
  let release: () => void = () => undefined;
  mockLookupState.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token = junkToken();
  const ip = '198.51.100.220';
  try {
    const first = send(token, ip);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockLookups).toHaveLength(1);
    // A second request within the cap joins the lookup already running.
    const joined = send(token, ip);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockLookups).toHaveLength(1);
    // Past the cap a stuck lookup is no longer shared: a new one starts.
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

test('a concurrent burst joins the lookup in flight before the per-token check', async () => {
  process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN = '1';
  try {
    const results = await burst(10, () => BURST_VALID_TOKEN, '198.51.100.230');
    expect(results.map((result) => result.status)).toEqual(
      Array.from({ length: 10 }, () => 200),
    );
    expect(mockLookups).toHaveLength(1);
  } finally {
    delete process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN;
  }
});

test('Slack desktop-connect answers a throttled key with its own 429 refusal', async () => {
  const token = junkToken();
  const ip = '198.51.100.240';
  for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
    expect((await send(token, ip)).status).toBe(401);
  }
  const unreachable = (): never => {
    throw new Error('a throttled key reaches nothing past authentication');
  };
  const deps: DesktopConnectDeps = {
    authenticate: (request) => getCurrentCanopyApiUser(request),
    slackEnabled: unreachable,
    loadAdmissionUser: unreachable,
    resolveRelayDeviceIds: unreachable,
    admission: unreachable,
    getRoot: unreachable,
    admitPairing: unreachable,
    findPairedIdentity: unreachable,
    identityIdForRemote: unreachable,
    mintIntent: unreachable,
    pairingTimeoutMs: 1_000,
  };
  const outcome = await prepareSlackDesktopConnect(
    bearerRequest(token, ip),
    { deviceId: 'device-1', installId: 'install-1' },
    deps,
  );
  expect(outcome).toEqual({ ok: false, refusal: 'rate_limited' });
  if (outcome.ok) return;
  const response = desktopConnectRefusalResponse(outcome.refusal);
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({
    error: 'rate_limited',
    code: 'rate_limited',
  });
});

test('an expired connection, or one whose desktop key no longer stands, keeps its 401 and never fills the client bucket', async () => {
  const ip = '198.51.100.205';
  for (const token of [STALE_CONNECTION_TOKEN, EXPIRED_CONNECTION_TOKEN]) {
    for (let attempt = 0; attempt < MAX_PER_TOKEN; attempt += 1) {
      expect((await resolveConnection(token, ip)).status).toBe(401);
    }
    // Still held to its own token bucket.
    expect((await resolveConnection(token, ip)).status).toBe(429);
  }
  for (let attempt = 0; attempt < MAX_PER_IP; attempt += 1) {
    expect((await send(junkToken(), ip)).status).toBe(401);
  }
  expect((await send(junkToken(), ip)).status).toBe(429);
});

test('the Slack desktop-connect route keeps its rate_limited body through the route wrapper', async () => {
  const token = junkToken();
  const ip = '198.51.100.250';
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
  // The desktop reads `code`; the wrapper must not swap the body for its own.
  expect(await response.json()).toEqual({
    error: 'rate_limited',
    code: 'rate_limited',
  });
});
