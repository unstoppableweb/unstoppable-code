/**
 * In-app desktop sign-in through an identity provider (CAN-10018). The
 * desktop registers a flow over HTTPS, the browser opens its single-use start
 * link and goes straight to the provider, and completion mints an ordinary
 * desktop authorization code to the registered loopback callback. Removing the
 * consent page must not let any browser link authorize a desktop: a replayed
 * start link, a completion without the starting browser's nonce, a session
 * that predates the flow or that its own provider callback did not create, an expired, cancelled or completed flow, and an
 * identity from another provider all mint nothing. A pending account and a
 * second factor are enforced, the factor only behind the desktop's PKCE
 * verifier.
 */
import { createHash } from 'node:crypto';

interface FlowRow {
  id: number;
  startCodeHash: string;
  challengeCodeHash: string | null;
  provider: string;
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId: string | null;
  clientVersion: string | null;
  clientHostname: string | null;
  createdIp: string | null;
  userAgent: string | null;
  browserNonceHash: string | null;
  providerStateHash: string | null;
  sessionId: string | null;
  sessionTokenCiphertext: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  userId: number | null;
  guestUserId: number | null;
}

interface CodeRow {
  codeHash: string;
  codeChallenge: string;
  redirectUri: string;
  userId: number;
  guestUserId: number | null;
  expiresAt?: Date;
  consumedAt?: Date | null;
}

const mockDb: {
  flows: FlowRow[];
  codes: CodeRow[];
  tickets: Map<string, number>;
  accounts: Array<{ userId: number; providerId: string }>;
} = { flows: [], codes: [], tickets: new Map(), accounts: [] };

let mockSession: {
  id: string;
  token: string;
  createdAt: Date;
  userId: number;
} | null = null;
let mockProviderState = 0;
let mockSsoOffered = false;
let mockUser: {
  id: number;
  status: string;
  isAnonymous: boolean;
  twoFactorEnabled: boolean;
} = { id: 7, status: 'ACTIVE', isAnonymous: false, twoFactorEnabled: false };
let mockTwoFactorSatisfied = true;
let mockTotpValid = false;
/** Password sign-in's Better Auth answer, set per test. */
let mockSignInEmail: () => Response = () =>
  Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, { status: 401 });
/** Better Auth two-factor proofs: identifier -> the user it proves. */
const mockVerifications = new Map<string, number>();
const mockDeletedSessions: string[] = [];
let mockTotpCalls = 0;

function matches(row: FlowRow, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR' && Array.isArray(expected)) {
      if (
        !expected.some(
          (branch: unknown) =>
            typeof branch === 'object' &&
            branch !== null &&
            matches(row, { ...branch }),
        )
      )
        return false;
      continue;
    }
    const actual: unknown = Reflect.get(row, key);
    if (
      expected &&
      typeof expected === 'object' &&
      'not' in expected &&
      expected.not === null
    ) {
      if (actual === null) return false;
      continue;
    }
    if (expected && typeof expected === 'object' && 'gt' in expected) {
      const gt = expected.gt;
      if (!(actual instanceof Date) || !(gt instanceof Date) || actual <= gt)
        return false;
    } else if (expected === null) {
      if (actual !== null) return false;
    } else if (actual !== expected) return false;
  }
  return true;
}

jest.mock('server-only', () => ({}));
jest.mock('better-auth/api', () => ({
  APIError: class APIError extends Error {
    statusCode = 500;
    headers = {};
  },
  createAuthMiddleware: (handler: unknown) => handler,
}));
// Signed cookies are `signed:<value>`; the stand-in only strips the prefix.
jest.mock('@/lib/auth/signed-auth-cookie', () => ({
  emittedCookie: (headers: Headers, name: string) =>
    headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${name}=`))
      ?.split(';')[0]
      ?.slice(name.length + 1) ?? null,
  readSignedAuthCookie: (value: string) =>
    value.startsWith('signed:') ? value.slice('signed:'.length) : null,
}));
jest.mock('@/lib/auth/email-identity', () => ({
  resolveAuthEmail: async (_prisma: unknown, email: string) => ({ email }),
}));
jest.mock('@/lib/admin/service-accounts-service', () => ({
  isServiceAccountEmail: (email: string) => email.startsWith('svc-'),
}));
jest.mock('@/lib/guest-merge-service', () => ({
  mergeGuestIntoUser: async () => undefined,
}));
jest.mock('@/lib/canopy-account-response', () => ({
  buildCanopyAccountResponseForApiUser: async (user: { id: number }) => ({
    account: { id: `account-${String(user.id)}` },
    capabilities: [],
    organizations: [],
    teams: [],
  }),
}));
jest.mock('@/lib/prisma', () => {
  const client = {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const snapshot = {
        flows: mockDb.flows.map((row) => ({ ...row })),
        codes: [...mockDb.codes],
      };
      try {
        return await work(client);
      } catch (error) {
        mockDb.flows = snapshot.flows;
        mockDb.codes = snapshot.codes;
        throw error;
      }
    },
    $executeRaw: async () => 0,
    desktopAuthFlow: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: Partial<FlowRow> }) => {
        const row: FlowRow = {
          id: mockDb.flows.length + 1,
          challengeCodeHash: null,
          clientDeviceId: null,
          clientVersion: null,
          clientHostname: null,
          createdIp: null,
          userAgent: null,
          browserNonceHash: null,
          providerStateHash: null,
          sessionId: null,
          sessionTokenCiphertext: null,
          startedAt: null,
          completedAt: null,
          cancelledAt: null,
          createdAt: new Date(),
          userId: null,
          guestUserId: null,
          startCodeHash: '',
          provider: '',
          state: '',
          codeChallenge: '',
          redirectUri: '',
          clientName: '',
          expiresAt: new Date(),
          ...data,
        };
        mockDb.flows.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        mockDb.flows.find((row) => matches(row, where)) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<FlowRow>;
      }) => {
        const rows = mockDb.flows.filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    desktopOAuthCode: {
      create: async ({ data }: { data: CodeRow }) => {
        mockDb.codes.push({ consumedAt: null, ...data });
        return data;
      },
      findUnique: async ({ where }: { where: { codeHash: string } }) => {
        const index = mockDb.codes.findIndex(
          (row) => row.codeHash === where.codeHash,
        );
        const row = mockDb.codes[index];
        if (!row) return null;
        return {
          ...row,
          id: index + 1,
          stateCorrelationId: null,
          expiresAt: row.expiresAt ?? new Date(Date.now() + 60_000),
          consumedAt: row.consumedAt ?? null,
          user: {
            id: row.userId,
            externalId: `user-${String(row.userId)}`,
            name: 'Person',
            email: 'person@example.test',
            image: null,
            role: 'DEVELOPER',
            status: mockUser.status,
            organizationUsers: [],
            organizationTeamUsers: [],
          },
        };
      },
      updateMany: async ({ where }: { where: { id: number } }) => {
        const row = mockDb.codes[where.id - 1];
        if (!row || row.consumedAt) return { count: 0 };
        row.consumedAt = new Date();
        return { count: 1 };
      },
      update: async () => ({}),
    },
    userApiKey: {
      create: async ({ data }: { data: { name: string } }) => ({
        id: 501,
        externalId: '00000000-0000-4000-8000-000000000501',
        name: data.name,
        source: 'OAUTH_DESKTOP',
        createdAt: new Date(),
        lastUsedAt: null,
        revokedAt: null,
      }),
    },
    verification: {
      findFirst: async ({
        where,
      }: {
        where: { identifier: string; value?: string };
      }) => {
        const userId = mockVerifications.get(where.identifier);
        if (userId === undefined) return null;
        if (where.value !== undefined && where.value !== String(userId))
          return null;
        return { value: String(userId) };
      },
    },
    guestLinkTicket: {
      updateMany: async ({ where }: { where: { ticketHash: string } }) => ({
        count: mockDb.tickets.has(where.ticketHash) ? 1 : 0,
      }),
      findUnique: async ({ where }: { where: { ticketHash: string } }) => {
        const userId = mockDb.tickets.get(where.ticketHash);
        mockDb.tickets.delete(where.ticketHash);
        return userId === undefined ? null : { userId };
      },
    },
    account: {
      findFirst: async ({
        where,
      }: {
        where: { userId: number; providerId: string };
      }) =>
        mockDb.accounts.find(
          (row) =>
            row.userId === where.userId && row.providerId === where.providerId,
        ) ?? null,
    },
    user: {
      findUnique: async () => ({
        id: mockUser.id,
        email: 'person@example.test',
        emailVerified: true,
        twoFactorEnabled: mockUser.twoFactorEnabled,
        status: mockUser.status,
        isAnonymous: mockUser.isAnonymous,
        isServiceAccount: false,
      }),
    },
    session: {
      deleteMany: async ({
        where,
      }: {
        where: { token: string | { in: string[] } };
      }) => {
        const tokens =
          typeof where.token === 'string' ? [where.token] : where.token.in;
        mockDeletedSessions.push(...tokens);
        return { count: tokens.length };
      },
    },
  };
  return { prisma: client };
});

const mockAuthApi = {
  signInSocial: async (): Promise<Response> =>
    Response.json(
      {
        url: `https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=provider-state-${++mockProviderState}`,
      },
      { headers: { 'Set-Cookie': 'better-auth.state=s; Path=/; HttpOnly' } },
    ),
  getSession: async (): Promise<unknown> =>
    mockSession
      ? {
          session: {
            id: mockSession.id,
            token: mockSession.token,
            createdAt: mockSession.createdAt,
          },
          user: {
            id: String(mockSession.userId),
            email: 'person@example.test',
            emailVerified: true,
            isAnonymous: false,
            isServiceAccount: false,
          },
        }
      : null,
  verifyTOTP: async ({ headers }: { headers: Headers }): Promise<Response> => {
    mockTotpCalls += 1;
    if (!mockTotpValid) return Response.json({ ok: false }, { status: 401 });
    // A replayed password two-factor cookie creates the session it proves.
    const cookie = headers.get('cookie');
    if (cookie?.startsWith('two_factor=signed:')) {
      const userId = mockVerifications.get(
        cookie.slice('two_factor=signed:'.length),
      );
      return Response.json(
        { token: 'password-session-2fa', user: { id: userId } },
        {
          headers: {
            'Set-Cookie': 'session_token=signed:password-session-2fa',
          },
        },
      );
    }
    return Response.json({ ok: true });
  },
  signInEmail: async (): Promise<Response> => mockSignInEmail(),
  verifyBackupCode: async (): Promise<Response> =>
    Response.json({ ok: false }, { status: 401 }),
};
jest.mock('@/lib/auth', () => ({
  auth: {
    get api() {
      return mockAuthApi;
    },
    get $context() {
      return Promise.resolve({
        secret: 'golden-secret',
        authCookies: { sessionToken: { name: 'session_token' } },
        createAuthCookie: () => ({ name: 'two_factor' }),
      });
    },
  },
  authForRequest: () => ({
    get api() {
      return mockAuthApi;
    },
  }),
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: async () =>
    mockSession ? { ...mockUser, id: mockSession.userId } : null,
  hasSatisfiedTwoFactorGate: () => mockTwoFactorSatisfied,
}));
jest.mock('@/lib/account/two-factor-session-service', () => ({
  consumeTwoFactorRateLimitForKey: () => null,
}));
jest.mock('@/lib/auth/security-state', () => ({
  requireRequestBudget: async () => undefined,
}));
jest.mock('@/lib/auth/social-providers', () => ({
  browserSocialProviders: () => ['google', 'github'],
}));
jest.mock('@/lib/auth/sign-up-policy', () => ({ isSignUpClosed: () => false }));
jest.mock('@/lib/feature-flags/sso-redirect', () => ({
  isSsoRedirectEnabledForAnonymous: async () => false,
}));
jest.mock('@/lib/feature-flags/email-password-auth', () => ({
  isEmailPasswordAuthEnabledForAnonymous: async () => true,
}));
jest.mock('@/lib/web-signin/config', () => ({
  resolveWebSignInUiConfig: () =>
    mockSsoOffered
      ? { mode: 'legacy-ud', providerId: 'sso-server', signInEnabled: true }
      : {
          mode: 'legacy-ud',
          providerId: null,
          signInEnabled: false,
          errorMessage: 'x',
        },
}));
jest.mock('@/lib/request-origin', () => ({
  getRequestOriginFromHeaders: () => new URL('https://app.example.test'),
  getRawRequestHostFromHeaders: () => 'app.example.test',
}));
jest.mock('@/lib/client-ip', () => ({
  resolveTrustedClientIp: () => '203.0.113.9',
  CLIENT_IP_HEADER: 'x-canopy-client-ip',
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route:
    (_name: string, handler: (request: Request) => Promise<Response>) =>
    (request: Request) =>
      handler(request),
}));
jest.mock('@/lib/mobile/oauth-service', () => ({
  buildCleanAuthHeaders: () => new Headers(),
}));

process.env.BETTER_AUTH_SECRET = 'golden-secret-for-desktop-in-app-sign-in';

import { POST as createFlow } from '@/app/api/v1/desktop-auth/flows/route';
import { POST as cancelFlow } from '@/app/api/v1/desktop-auth/flows/cancel/route';
import { GET as startFlow } from '@/app/api/v1/desktop-auth/flows/start/route';
import { GET as completeFlow } from '@/app/api/v1/desktop-auth/flows/complete/route';
import { GET as errorFlow } from '@/app/api/v1/desktop-auth/flows/error/route';
import { POST as verifyTwoFactor } from '@/app/api/v1/desktop-auth/two-factor/route';
import { GET as options } from '@/app/api/v1/desktop-auth/options/route';
import { hashApiKey } from '@/lib/api-keys';
import { resetDesktopAuthRateLimitForTests } from '../rate-limit';
import { desktopSignInCallbackBindingPlugin } from '../callback-binding-plugin';
import { POST as emailSignIn } from '@/app/api/v1/desktop-auth/email/sign-in/route';
import {
  DESKTOP_DIRECT_REDIRECT_URI,
  exchangeDesktopOAuthCode,
} from '@/lib/desktop-oauth-service';

const ORIGIN = 'https://app.example.test';
const LOOPBACK = 'http://127.0.0.1:53123/desktop-connect';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function post(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function register(
  overrides: Record<string, unknown> = {},
): Promise<{ startUrl: string; flowId: string }> {
  const response = await createFlow(
    post('/api/v1/desktop-auth/flows', {
      provider: 'google',
      state: 'desktop-state',
      codeChallenge: CHALLENGE,
      codeChallengeMethod: 'S256',
      redirectUri: LOOPBACK,
      clientName: 'Desktop',
      clientDeviceId: 'device-1',
      ...overrides,
    }),
  );
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('startUrl' in body) ||
    !('flowId' in body) ||
    typeof body.startUrl !== 'string' ||
    typeof body.flowId !== 'string'
  ) {
    throw new Error('unexpected create body');
  }
  return { startUrl: body.startUrl, flowId: body.flowId };
}

/** The browser opens the start link; returns its nonce cookie. */
async function start(startUrl: string): Promise<{
  response: Response;
  nonceCookie: string | null;
}> {
  const response = await startFlow(new Request(startUrl));
  const nonceCookie =
    response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('desktop_auth_nonce_'))
      ?.split(';')[0] ?? null;
  return { response, nonceCookie };
}

function complete(flowId: string, cookie: string | null): Promise<Response> {
  return completeFlow(
    new Request(
      `${ORIGIN}/api/v1/desktop-auth/flows/complete?flow=${encodeURIComponent(flowId)}`,
      cookie ? { headers: { cookie } } : {},
    ),
  );
}

function loopbackParams(response: Response): URLSearchParams {
  const location = response.headers.get('location');
  if (!location) throw new Error('expected a redirect');
  const target = new URL(location);
  expect(`${target.origin}${target.pathname}`).toBe(LOOPBACK);
  return target.searchParams;
}

/**
 * Runs the callback binding plugin's after-hook the way Better Auth does once
 * an endpoint finishes: the matcher sees the endpoint path, and the handler
 * reads `state` from the query (GET callback) or body (form POST callback)
 * and the session the callback created from `context.newSession`.
 * `createAuthMiddleware` is the identity here, so the handler is the plain
 * function the plugin wrote.
 */
async function runCallbackHook(input: {
  path: string;
  query?: Record<string, string>;
  body?: Record<string, string>;
  newSessionId?: string;
}): Promise<void> {
  const hook = desktopSignInCallbackBindingPlugin.hooks.after[0];
  const context = {
    path: input.path,
    query: input.query,
    body: input.body,
    context: {
      newSession:
        input.newSessionId === undefined
          ? null
          : { session: { id: input.newSessionId }, user: { id: 7 } },
    },
  };
  // A partial Better Auth context: only the fields the hook reads.
  const endpointContext = context as unknown as Parameters<
    typeof hook.matcher
  >[0];
  if (!hook.matcher(endpointContext)) return;
  await (hook.handler as unknown as (ctx: unknown) => Promise<void>)(context);
}

/**
 * Better Auth's callback for this flow's provider state created a fresh
 * session, and the callback binding plugin recorded it on the flow.
 */
async function signInFresh(userId = 7, bind = true): Promise<void> {
  mockSession = {
    id: `${100 + userId}`,
    token: `session-${userId}`,
    createdAt: new Date(Date.now() + 5),
    userId,
  };
  if (bind) {
    await runCallbackHook({
      path: '/callback/google',
      query: { state: `provider-state-${String(mockProviderState)}` },
      newSessionId: mockSession.id,
    });
  }
  if (!mockDb.accounts.some((row) => row.userId === userId))
    mockDb.accounts.push({ userId, providerId: 'google' });
}

beforeEach(() => {
  mockDb.flows = [];
  mockDb.codes = [];
  mockDb.tickets = new Map();
  mockDb.accounts = [];
  mockSession = null;
  mockProviderState = 0;
  mockSsoOffered = false;
  mockUser = {
    id: 7,
    status: 'ACTIVE',
    isAnonymous: false,
    twoFactorEnabled: false,
  };
  mockTwoFactorSatisfied = true;
  mockTotpValid = false;
  mockTotpCalls = 0;
  mockVerifications.clear();
  mockDeletedSessions.length = 0;
  mockSignInEmail = () =>
    Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, { status: 401 });
  resetDesktopAuthRateLimitForTests();
});

it('reports the configured methods as the version-1 capability', async () => {
  const response = await options(
    new Request(`${ORIGIN}/api/v1/desktop-auth/options`),
  );
  expect(await response.json()).toEqual({
    version: 1,
    providers: ['google', 'github'],
    emailPassword: true,
    signUpClosed: false,
  });
});

it('goes straight to the provider with its account chooser and mints a code only for the loopback the desktop registered', async () => {
  mockDb.tickets.set(hashApiKey('guest-ticket'), 99);
  const { startUrl, flowId } = await register({
    guestLinkTicket: 'guest-ticket',
  });
  expect(new URL(startUrl).origin).toBe(ORIGIN);

  const { response: started, nonceCookie } = await start(startUrl);
  expect(started.status).toBe(302);
  const provider = new URL(started.headers.get('location') ?? '');
  expect(provider.hostname).toBe('accounts.google.com');
  expect(provider.searchParams.get('prompt')).toBe('select_account');
  // Better Auth's state cookie lands in this same browser.
  expect(started.headers.getSetCookie().join('\n')).toContain(
    'better-auth.state',
  );
  expect(nonceCookie).not.toBeNull();

  await signInFresh();
  const completed = await complete(flowId, nonceCookie);
  const params = loopbackParams(completed);
  expect(params.get('state')).toBe('desktop-state');
  const code = params.get('code');
  expect(code).toBeTruthy();
  expect(mockDb.codes).toHaveLength(1);
  expect(mockDb.codes[0]).toMatchObject({
    codeHash: hashApiKey(code ?? ''),
    codeChallenge: CHALLENGE,
    redirectUri: LOOPBACK,
    userId: 7,
    // The guest merges only at the token exchange, behind the verifier.
    guestUserId: 99,
  });

  // A second completion of the same flow mints nothing more.
  const again = await complete(flowId, nonceCookie);
  expect(loopbackParams(again).get('code')).toBeNull();
  expect(mockDb.codes).toHaveLength(1);
});

it('refuses a replayed start link without telling any desktop anything', async () => {
  const { startUrl } = await register();
  await start(startUrl);
  const replay = await start(startUrl);
  expect(replay.response.status).toBe(400);
  expect(replay.response.headers.get('location')).toBeNull();
  expect(replay.nonceCookie).toBeNull();
});

it('refuses a completion without the starting browser nonce and leaves the real attempt usable', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  await signInFresh();

  const forged = await complete(flowId, null);
  expect(forged.status).toBe(400);
  expect(forged.headers.get('location')).toBeNull();
  const wrongNonce = await complete(
    flowId,
    `${nonceCookie?.split('=')[0]}=not-the-nonce`,
  );
  expect(wrongNonce.status).toBe(400);
  expect(mockDb.codes).toHaveLength(0);

  const real = await complete(flowId, nonceCookie);
  expect(loopbackParams(real).get('code')).toBeTruthy();
});

it('never authorizes from a browser session that predates the flow', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  mockDb.accounts.push({ userId: 7, providerId: 'google' });
  mockSession = {
    id: '1',
    token: 'old-session',
    createdAt: new Date(Date.now() - 60_000),
    userId: 7,
  };
  // Even bound to this flow's callback, a session older than the start (past
  // the clock allowance) is refused: the freshness check stands on its own.
  await runCallbackHook({
    path: '/callback/google',
    query: { state: `provider-state-${String(mockProviderState)}` },
    newSessionId: mockSession.id,
  });
  const response = await complete(flowId, nonceCookie);
  expect(loopbackParams(response).get('error')).toBe('invalid_flow');
  expect(mockDb.codes).toHaveLength(0);
});

it('refuses a fresh session that this flow provider callback did not create', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  // The flow recorded its provider round trip...
  expect(mockDb.flows.at(-1)?.providerStateHash).toBe(
    hashApiKey('provider-state-' + String(mockProviderState)),
  );
  // ...but the session in this browser came from somewhere else (another
  // tab's sign-in, a one-time auth link), however fresh.
  await signInFresh(8, false);
  mockDb.accounts.push({ userId: 8, providerId: 'google' });
  const response = await complete(flowId, nonceCookie);
  expect(loopbackParams(response).get('error')).toBe('invalid_flow');
  expect(mockDb.codes).toHaveLength(0);
});

it('refuses an identity that did not come from the flow provider', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  await signInFresh();
  mockDb.accounts = [{ userId: 7, providerId: 'github' }];
  const response = await complete(flowId, nonceCookie);
  expect(loopbackParams(response).get('error')).toBe('invalid_flow');
  expect(mockDb.codes).toHaveLength(0);
});

it('refuses expired and cancelled flows, and only the verifier holder can cancel', async () => {
  const expired = await register();
  const { nonceCookie } = await start(expired.startUrl);
  for (const row of mockDb.flows) row.expiresAt = new Date(Date.now() - 1);
  await signInFresh();
  const late = await complete(expired.flowId, nonceCookie);
  expect(loopbackParams(late).get('error')).toBe('flow_expired');

  const cancelled = await register();
  await cancelFlow(
    post('/api/v1/desktop-auth/flows/cancel', {
      flowId: cancelled.flowId,
      codeVerifier: 'w'.repeat(64),
    }),
  );
  expect(mockDb.flows.at(-1)?.cancelledAt).toBeNull();
  await cancelFlow(
    post('/api/v1/desktop-auth/flows/cancel', {
      flowId: cancelled.flowId,
      codeVerifier: VERIFIER,
    }),
  );
  const refused = await start(cancelled.startUrl);
  expect(refused.response.status).toBe(400);
  expect(mockDb.codes).toHaveLength(0);
});

it('reports a pending account and a provider cancellation to the desktop, minting nothing', async () => {
  const pending = await register();
  const started = await start(pending.startUrl);
  await signInFresh();
  mockUser.status = 'PENDING';
  const response = await complete(pending.flowId, started.nonceCookie);
  expect(loopbackParams(response).get('error')).toBe('account_pending');

  const backedOut = await register();
  const second = await start(backedOut.startUrl);
  const cancelled = await errorFlow(
    new Request(
      `${ORIGIN}/api/v1/desktop-auth/flows/error?flow=${encodeURIComponent(backedOut.flowId)}&error=access_denied`,
      { headers: { cookie: second.nonceCookie ?? '' } },
    ),
  );
  expect(loopbackParams(cancelled).get('error')).toBe('access_denied');
  expect(mockDb.codes).toHaveLength(0);
});

it('refuses a provider this server does not offer', async () => {
  const response = await createFlow(
    post('/api/v1/desktop-auth/flows', {
      provider: 'sso-server',
      state: 's',
      codeChallenge: CHALLENGE,
      codeChallengeMethod: 'S256',
      redirectUri: LOOPBACK,
      clientName: 'Desktop',
    }),
  );
  expect(response.status).toBe(400);
  expect(mockDb.flows).toHaveLength(0);
});

it('stops at a second factor that only the PKCE verifier holder can satisfy', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  await signInFresh();
  mockUser.twoFactorEnabled = true;
  mockTwoFactorSatisfied = false;
  const response = await complete(flowId, nonceCookie);
  const params = loopbackParams(response);
  expect(params.get('code')).toBeNull();
  const challenge = params.get('two_factor_challenge');
  expect(challenge).toBeTruthy();
  expect(mockDb.codes).toHaveLength(0);

  const wrongVerifier = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: 'w'.repeat(64),
    }),
  );
  expect(await wrongVerifier.json()).toEqual({ error: 'flow_expired' });
  expect(mockTotpCalls).toBe(0);

  mockTotpValid = false;
  const wrongCode = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '000000',
      codeVerifier: VERIFIER,
    }),
  );
  expect(await wrongCode.json()).toEqual({ error: 'invalid_code' });
  expect(mockDb.codes).toHaveLength(0);

  mockTotpValid = true;
  const verified = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: VERIFIER,
    }),
  );
  const body: unknown = await verified.json();
  expect(body).toMatchObject({ result: 'code' });
  expect(mockDb.codes).toHaveLength(1);
  expect(mockDb.codes[0]).toMatchObject({ redirectUri: LOOPBACK, userId: 7 });

  // The challenge is spent.
  const replay = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: VERIFIER,
    }),
  );
  expect(await replay.json()).toEqual({ error: 'flow_expired' });
  expect(mockDb.codes).toHaveLength(1);
});

it('drops a waiting second factor when its desktop cancels it', async () => {
  const { startUrl, flowId } = await register();
  const { nonceCookie } = await start(startUrl);
  await signInFresh();
  mockUser.twoFactorEnabled = true;
  mockTwoFactorSatisfied = false;
  const challenge = loopbackParams(await complete(flowId, nonceCookie)).get(
    'two_factor_challenge',
  );
  expect(mockDb.flows.at(-1)?.sessionTokenCiphertext).toBeTruthy();
  await cancelFlow(
    post('/api/v1/desktop-auth/flows/cancel', {
      challenge,
      codeVerifier: VERIFIER,
    }),
  );
  expect(mockDb.flows.at(-1)?.sessionTokenCiphertext).toBeNull();
  mockTotpValid = true;
  const late = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: VERIFIER,
    }),
  );
  expect(await late.json()).toEqual({ error: 'flow_expired' });
  expect(mockDb.codes).toHaveLength(0);
});

it('makes GitHub show its own screen too, so no provider completes with zero clicks', async () => {
  const { startUrl } = await register({ provider: 'github' });
  const { response } = await start(startUrl);
  expect(
    new URL(response.headers.get('location') ?? '').searchParams.get('prompt'),
  ).toBe('select_account');
});

it('makes single sign-on ask for a fresh login, so a live identity-provider session cannot complete it unseen', async () => {
  mockSsoOffered = true;
  const { startUrl } = await register({ provider: 'sso-server' });
  const { response } = await start(startUrl);
  expect(
    new URL(response.headers.get('location') ?? '').searchParams.get('prompt'),
  ).toBe('login');
});

it('binds only the session a provider callback created, for GET and form POST callbacks alike', async () => {
  const state = () => `provider-state-${String(mockProviderState)}`;

  mockSsoOffered = true;
  const { startUrl } = await register({ provider: 'sso-server' });
  await start(startUrl);
  const flow = mockDb.flows.at(-1);
  // Not a callback endpoint, or no session created: nothing is bound.
  await runCallbackHook({
    path: '/sign-in/social',
    query: { state: state() },
    newSessionId: '900',
  });
  await runCallbackHook({
    path: '/oauth2/callback/sso-server',
    query: { state: state() },
  });
  expect(flow?.sessionId ?? null).toBeNull();
  // The SSO provider posts its callback as a form, so `state` is in the body.
  await runCallbackHook({
    path: '/oauth2/callback/sso-server',
    body: { state: state() },
    newSessionId: '901',
  });
  expect(flow?.sessionId).toBe('901');
  // A later callback can't rebind a flow that already has its session.
  await runCallbackHook({
    path: '/callback/google',
    query: { state: state() },
    newSessionId: '902',
  });
  expect(flow?.sessionId).toBe('901');
});

function emailBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    email: 'person@example.test',
    password: 'correct horse battery staple',
    codeChallenge: CHALLENGE,
    codeChallengeMethod: 'S256',
    state: 'desktop-state',
    clientName: 'Desktop',
    ...overrides,
  };
}

it('refuses a body a web page could send cross-site without a preflight', async () => {
  // text/plain is a CORS "simple" request: a page can send it from its
  // visitors' browsers with no preflight. Requiring JSON forces a preflight
  // these routes never answer.
  const simple = (path: string, body: unknown): Request =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(body),
    });
  let signInCalls = 0;
  mockSignInEmail = () => {
    signInCalls += 1;
    return Response.json(
      { code: 'INVALID_EMAIL_OR_PASSWORD' },
      { status: 401 },
    );
  };
  const created = await createFlow(
    simple('/api/v1/desktop-auth/flows', {
      provider: 'google',
      state: 's',
      codeChallenge: CHALLENGE,
      codeChallengeMethod: 'S256',
      redirectUri: LOOPBACK,
      clientName: 'Desktop',
    }),
  );
  expect(created.status).toBe(400);
  expect(mockDb.flows).toHaveLength(0);
  const signIn = await emailSignIn(
    simple('/api/v1/desktop-auth/email/sign-in', emailBody()),
  );
  expect(signIn.status).toBe(400);
  expect(signInCalls).toBe(0);
  // Refused before the per-IP budget is charged, so a page can't drain its
  // visitors' budget either: past the 60-a-minute cap, a real JSON request
  // from the same address still gets through.
  for (let i = 0; i < 61; i += 1) {
    await emailSignIn(
      simple('/api/v1/desktop-auth/email/sign-in', emailBody()),
    );
    await verifyTwoFactor(
      simple('/api/v1/desktop-auth/two-factor', {
        challenge: 'c',
        code: '123456',
        codeVerifier: VERIFIER,
      }),
    );
  }
  const real = await emailSignIn(
    post('/api/v1/desktop-auth/email/sign-in', emailBody()),
  );
  expect(real.status).not.toBe(429);
  expect(signInCalls).toBe(1);
});

it('signs in with a password over a direct code that only the verifier holder can redeem, and drops the password session', async () => {
  mockSessionForBearer('password-session', 7);
  mockSignInEmail = () =>
    Response.json(
      { token: 'password-session', user: { id: 7 } },
      { headers: { 'Set-Cookie': 'session_token=signed:password-session' } },
    );
  const response = await emailSignIn(
    post('/api/v1/desktop-auth/email/sign-in', emailBody()),
  );
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('code' in body) ||
    typeof body.code !== 'string'
  ) {
    throw new Error(`expected a code, got ${JSON.stringify(body)}`);
  }
  expect(mockDb.codes[0]).toMatchObject({
    redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
    codeChallenge: CHALLENGE,
    userId: 7,
  });
  expect(mockDeletedSessions).toContain('password-session');

  const exchange = (verifier: string, redirectUri: string) =>
    exchangeDesktopOAuthCode({
      code: String(body.code),
      codeVerifier: verifier,
      redirectUri,
      brandDisplayName: 'Brand',
      createdIp: null,
    });
  // A loopback redirect or another verifier cannot redeem a direct code.
  await expect(exchange(VERIFIER, LOOPBACK)).rejects.toThrow();
  await expect(
    exchange('w'.repeat(64), DESKTOP_DIRECT_REDIRECT_URI),
  ).rejects.toThrow();
  const redeemed = await exchange(VERIFIER, DESKTOP_DIRECT_REDIRECT_URI);
  expect(redeemed.token).toMatch(/\S/);
  // Single use.
  await expect(
    exchange(VERIFIER, DESKTOP_DIRECT_REDIRECT_URI),
  ).rejects.toThrow();
});

it('stops a password sign-in at the second factor, which the replayed cookie satisfies only for its own user', async () => {
  mockUser.twoFactorEnabled = true;
  mockVerifications.set('ident-7', 7);
  mockSignInEmail = () =>
    Response.json(
      { twoFactorRedirect: true },
      { headers: { 'Set-Cookie': 'two_factor=signed:ident-7' } },
    );
  const response = await emailSignIn(
    post('/api/v1/desktop-auth/email/sign-in', emailBody()),
  );
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('challenge' in body) ||
    typeof body.challenge !== 'string'
  ) {
    throw new Error(`expected a challenge, got ${JSON.stringify(body)}`);
  }
  const challenge = body.challenge;
  expect(mockDb.codes).toHaveLength(0);
  expect(mockDb.flows.at(-1)).toMatchObject({ provider: 'email', userId: 7 });

  // The proof now names another user: the replay must not mint.
  mockVerifications.set('ident-7', 8);
  mockTotpValid = true;
  const crossUser = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: VERIFIER,
    }),
  );
  expect(await crossUser.json()).toEqual({ error: 'flow_expired' });
  expect(mockDb.codes).toHaveLength(0);

  mockVerifications.set('ident-7', 7);
  const verified = await verifyTwoFactor(
    post('/api/v1/desktop-auth/two-factor', {
      challenge,
      code: '123456',
      codeVerifier: VERIFIER,
    }),
  );
  expect(await verified.json()).toMatchObject({ result: 'code' });
  expect(mockDb.codes[0]).toMatchObject({
    redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
    userId: 7,
  });
  // The session the replay created never reaches a browser.
  expect(mockDeletedSessions).toContain('password-session-2fa');
});

/** The password session resolves to `userId` as a bearer. */
function mockSessionForBearer(token: string, userId: number): void {
  mockSession = { id: '900', token, createdAt: new Date(), userId };
}
