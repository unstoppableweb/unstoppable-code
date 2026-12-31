import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
const freshWorld = () => ({
  flows: Array<Row>(),
  codes: Array<Row>(),
  guestTickets: new Map<string, number>(),
  linkedProvider: 'google',
  ssoOffered: false,
  user: {
    id: 7,
    externalId: 'user-7',
    name: 'Person',
    email: 'person@example.test',
    emailVerified: true,
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    twoFactorEnabled: false,
    organizationUsers: [],
    organizationTeamUsers: [],
  },
  sessions: Array<{ id: string; token: string; createdAt: Date }>(),
  providerStates: 0,
  passwordAttempts: 0,
  password: () => Response.json({ code: 'INVALID' }, { status: 401 }),
  secondFactorUser: 7,
  secondFactorTries: 0,
  goodCode: '123456',
  deletedSessions: Array<string>(),
});
let world = freshWorld();

const holds = (row: Row, where: object): boolean =>
  Object.entries(where).every(([field, want]: [string, unknown]) => {
    const value = row[field] ?? null;
    if (Array.isArray(want)) return want.some((each: Row) => holds(row, each));
    if (typeof want !== 'object' || want === null) return value === want;
    if ('not' in want) return value !== want.not;
    return (
      'gt' in want &&
      value instanceof Date &&
      want.gt instanceof Date &&
      value > want.gt
    );
  });
function table(name: 'flows' | 'codes') {
  return {
    deleteMany: async () => ({ count: 0 }),
    create: async ({ data }: { data: Row }) => {
      const row = {
        id: world[name].length + 1,
        createdAt: new Date(),
        ...data,
      };
      world[name].push(row);
      return row;
    },
    findUnique: async ({ where }: { where: Row }) => {
      const row = world[name].find((each) => holds(each, where));
      return row ? { ...row, user: world.user } : null;
    },
    update: async () => ({}),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = world[name].filter((row) => holds(row, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  };
}

jest.mock('server-only', () => ({}));
jest.mock('better-auth/api', () => ({
  APIError: class APIError extends Error {},
  createAuthMiddleware: (handler: unknown) => handler,
}));
jest.mock('@/lib/auth/signed-auth-cookie', () => ({
  emittedCookie: (headers: Headers, name: string) =>
    headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? null,
  readSignedAuthCookie: (value: string) =>
    value.startsWith('signed:') ? value.slice('signed:'.length) : null,
}));
jest.mock('@/lib/auth/email-identity', () => ({
  resolveAuthEmail: async (_prisma: unknown, email: string) => ({ email }),
}));
jest.mock('@/lib/admin/service-accounts-service', () => ({
  isServiceAccountEmail: () => false,
}));
jest.mock('@/lib/guest-merge-service', () => ({
  mergeGuestIntoUser: async () => undefined,
}));
jest.mock('@/lib/canopy-account-response', () => ({
  buildCanopyAccountResponseForApiUser: async () => ({
    account: { id: 'account-7' },
    capabilities: [],
    organizations: [],
    teams: [],
  }),
}));
jest.mock('@/lib/prisma', () => {
  const prisma = {
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
    $executeRaw: async () => 0,
    desktopAuthFlow: table('flows'),
    desktopOAuthCode: table('codes'),
    userApiKey: {
      create: async ({ data }: { data: Row }) => ({
        ...data,
        id: 501,
        externalId: '00000000-0000-4000-8000-000000000501',
        createdAt: new Date(),
      }),
    },
    verification: {
      findFirst: async ({ where }: { where: { value?: string } }) => {
        const value = String(world.secondFactorUser);
        return (where.value ?? value) === value ? { value } : null;
      },
    },
    guestLinkTicket: {
      updateMany: async ({ where }: { where: { ticketHash: string } }) => ({
        count: world.guestTickets.has(where.ticketHash) ? 1 : 0,
      }),
      findUnique: async ({ where }: { where: { ticketHash: string } }) => ({
        userId: world.guestTickets.get(where.ticketHash),
      }),
    },
    account: {
      findFirst: async ({ where }: { where: { providerId: string } }) =>
        where.providerId === world.linkedProvider ? { id: 1 } : null,
    },
    user: { findUnique: async () => world.user },
    session: {
      deleteMany: async ({
        where: { token },
      }: {
        where: { token: string | { in: string[] } };
      }) => {
        world.deletedSessions.push(
          ...(typeof token === 'string' ? [token] : token.in),
        );
        return { count: 1 };
      },
    },
  };
  return { prisma };
});
jest.mock('@/lib/auth', () => {
  const api = {
    signInSocial: async () =>
      Response.json(
        {
          url: `https://provider.example/auth?state=state-${(world.providerStates += 1)}`,
        },
        { headers: { 'Set-Cookie': 'better-auth.state=s' } },
      ),
    getSession: async () =>
      world.sessions.length === 0
        ? null
        : { session: world.sessions[0], user: world.user },
    signInEmail: async () => {
      world.passwordAttempts += 1;
      return world.password();
    },
    verifyTOTP: async ({ body }: { body: { code: string } }) => {
      world.secondFactorTries += 1;
      return body.code === world.goodCode
        ? Response.json(
            { token: 'checked-session', user: { id: world.secondFactorUser } },
            { headers: { 'Set-Cookie': 'session=signed:checked-session' } },
          )
        : Response.json({}, { status: 401 });
    },
    verifyBackupCode: async () => Response.json({}, { status: 401 }),
  };
  const $context = Promise.resolve({
    secret: 'secret',
    authCookies: { sessionToken: { name: 'session' } },
    createAuthCookie: () => ({ name: 'two_factor' }),
  });
  return { auth: { api, $context }, authForRequest: () => ({ api }) };
});
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: async () => world.user,
  hasSatisfiedTwoFactorGate: () => !world.user.twoFactorEnabled,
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
  resolveWebSignInUiConfig: () => ({
    mode: 'legacy-ud',
    providerId: world.ssoOffered ? 'sso-server' : null,
    signInEnabled: world.ssoOffered,
  }),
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
  v1Route: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/mobile/oauth-service', () => ({
  buildCleanAuthHeaders: () => new Headers(),
}));

process.env.BETTER_AUTH_SECRET = 'golden-secret-for-desktop-in-app-sign-in';

import { POST as emailSignIn } from '@/app/api/v1/desktop-auth/email/sign-in/route';
import { POST as cancelFlow } from '@/app/api/v1/desktop-auth/flows/cancel/route';
import { GET as completeFlow } from '@/app/api/v1/desktop-auth/flows/complete/route';
import { GET as errorFlow } from '@/app/api/v1/desktop-auth/flows/error/route';
import { POST as createFlow } from '@/app/api/v1/desktop-auth/flows/route';
import { GET as startFlow } from '@/app/api/v1/desktop-auth/flows/start/route';
import { GET as options } from '@/app/api/v1/desktop-auth/options/route';
import { POST as verifyTwoFactor } from '@/app/api/v1/desktop-auth/two-factor/route';
import { hashApiKey } from '@/lib/api-keys';
import {
  DESKTOP_DIRECT_REDIRECT_URI,
  exchangeDesktopOAuthCode,
} from '@/lib/desktop-oauth-service';
import { desktopSignInCallbackBindingPlugin } from '../callback-binding-plugin';
import { resetDesktopAuthRateLimitForTests } from '../rate-limit';

const FLOWS = 'https://app.example.test/api/v1/desktop-auth/flows';
const LOOPBACK = 'http://127.0.0.1:53123/desktop-connect';
const VERIFIER = 'v'.repeat(64);
const OTHER_VERIFIER = 'w'.repeat(64);
const PKCE = {
  state: 'desktop-state',
  codeChallenge: createHash('sha256').update(VERIFIER).digest('base64url'),
  codeChallengeMethod: 'S256',
  clientName: 'Desktop',
};
const PASSWORD = { ...PKCE, email: 'person@example.test', password: 'right' };

const post = (body: object, type = 'application/json') =>
  new Request(FLOWS, {
    method: 'POST',
    headers: { 'content-type': type },
    body: JSON.stringify(body),
  });
const create = (over: object = {}, type?: string) =>
  createFlow(
    post({ ...PKCE, provider: 'google', redirectUri: LOOPBACK, ...over }, type),
  );
const cancel = (body: object, codeVerifier = VERIFIER) =>
  cancelFlow(post({ ...body, codeVerifier }));
const verify = async (
  challenge: unknown,
  code = '123456',
  codeVerifier = VERIFIER,
): Promise<unknown> =>
  (await verifyTwoFactor(post({ challenge, code, codeVerifier }))).json();
const start = async (startUrl: string) => {
  const response = await startFlow(new Request(startUrl));
  const nonce = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith('desktop_auth_nonce_'))
    ?.split(';')[0];
  return { response, nonce };
};
const begin = async (over?: object) => {
  const { startUrl, flowId }: { startUrl: string; flowId: string } = await (
    await create(over)
  ).json();
  const started = await start(startUrl);
  const finish = (
    cookie = started.nonce ?? '',
    route = completeFlow,
    query = '',
  ) =>
    route(
      new Request(`${FLOWS}/complete?flow=${flowId}${query}`, {
        headers: { cookie },
      }),
    );
  return { ...started, startUrl, flowId, finish };
};
const toDesktop = (response: Response): Record<string, string> => {
  const target = new URL(response.headers.get('location') ?? '');
  expect(target.origin + target.pathname).toBe(LOOPBACK);
  return Object.fromEntries(target.searchParams);
};
const providerCallback = async (
  sessionId: string | null,
  path = '/callback/google',
  field = 'query',
): Promise<void> => {
  const [hook] = desktopSignInCallbackBindingPlugin.hooks.after;
  const context = {
    path,
    [field]: { state: `state-${world.providerStates}` },
    context: { newSession: sessionId && { session: { id: sessionId } } },
  };
  if (Reflect.apply(hook.matcher, hook, [context]))
    await Reflect.apply(hook.handler, hook, [context]);
};
const openSession = (id: string, age = 0): void => {
  const createdAt = new Date(Date.now() - age);
  world.sessions = [{ id, token: `session-${id}`, createdAt }];
};
const signIn = async (): Promise<void> => {
  openSession('107');
  await providerCallback('107');
};

beforeEach(() => {
  world = freshWorld();
  resetDesktopAuthRateLimitForTests();
});

it('tells the desktop which ways to sign in this server has, and refuses any other', async () => {
  const response = await options(new Request(FLOWS));
  expect(await response.json()).toEqual({
    version: 1,
    providers: ['google', 'github'],
    emailPassword: true,
    signUpClosed: false,
  });
  expect((await create({ provider: 'sso-server' })).status).toBe(400);
  expect(world.flows).toEqual([]);
});

it.each([
  ['google', 'select_account'],
  ['github', 'select_account'],
  ['sso-server', 'login'],
])(
  'makes %s show its own screen, so no link signs in unseen',
  async (provider, prompt) => {
    world.ssoOffered = provider === 'sso-server';
    const { response } = await begin({ provider });
    const target = new URL(response.headers.get('location') ?? '');
    expect(target.hostname).toBe('provider.example');
    expect(target.searchParams.get('prompt')).toBe(prompt);
    expect(response.headers.getSetCookie()).toContain('better-auth.state=s');
  },
);

it('gives one code to the desktop that asked, and only in the browser that opened its link', async () => {
  world.guestTickets.set(hashApiKey('guest-ticket'), 99);
  const { nonce, finish } = await begin({ guestLinkTicket: 'guest-ticket' });
  await signIn();
  for (const cookie of ['', `${nonce?.split('=')[0]}=not-the-nonce`]) {
    const forged = await finish(cookie);
    expect(forged.status).toBe(400);
    expect(forged.headers.get('location')).toBeNull();
  }
  expect(world.codes).toEqual([]);

  const { state, code } = toDesktop(await finish());
  expect(state).toBe('desktop-state');
  expect(world.codes).toEqual([
    expect.objectContaining({
      codeHash: hashApiKey(code),
      codeChallenge: PKCE.codeChallenge,
      redirectUri: LOOPBACK,
      userId: 7,
      guestUserId: 99,
    }),
  ]);
  expect(toDesktop(await finish())).not.toHaveProperty('code');
  expect(world.codes).toHaveLength(1);
});

it('opens a link once, and never after its own desktop cancelled it', async () => {
  const { startUrl } = await begin();
  const cancelled: { startUrl: string; flowId: string } = await (
    await create()
  ).json();
  await cancel(cancelled, OTHER_VERIFIER);
  expect(world.flows[1].cancelledAt).toBeUndefined();
  await cancel(cancelled);
  for (const url of [startUrl, cancelled.startUrl]) {
    const { response, nonce } = await start(url);
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(nonce).toBeUndefined();
  }
});

it.each<[string, string, () => unknown]>([
  [
    'a browser session from before the link',
    'invalid_flow',
    () => openSession('107', 60_000),
  ],
  [
    "a session the link's provider did not create",
    'invalid_flow',
    () => openSession('108'),
  ],
  [
    'an identity from another provider',
    'invalid_flow',
    () => (world.linkedProvider = 'github'),
  ],
  ['a guest', 'invalid_flow', () => (world.user.isAnonymous = true)],
  [
    'a link that ran out',
    'flow_expired',
    () => (world.flows[0].expiresAt = new Date(Date.now() - 1)),
  ],
  [
    'an account waiting for approval',
    'account_pending',
    () => (world.user.status = 'PENDING'),
  ],
  [
    'a switched-off account',
    'account_inactive',
    () => (world.user.status = 'SUSPENDED'),
  ],
])('gives no code for %s', async (_why, error, change) => {
  const { finish } = await begin();
  await signIn();
  change();
  expect(toDesktop(await finish())).toEqual({ state: 'desktop-state', error });
  expect(world.codes).toEqual([]);
});

it('tells the desktop when the person backed out at the provider', async () => {
  const { finish } = await begin();
  const response = await finish(undefined, errorFlow, '&error=access_denied');
  expect(toDesktop(response).error).toBe('access_denied');
});

it('ties a link to the first session its provider callback creates, sent by GET or form POST', async () => {
  world.ssoOffered = true;
  await begin({ provider: 'sso-server' });
  const path = '/oauth2/callback/sso-server';
  await providerCallback('900', '/sign-in/social');
  await providerCallback(null, path);
  expect(world.flows[0].sessionId).toBeUndefined();
  await providerCallback('901', path, 'body');
  await providerCallback('902');
  expect(world.flows[0].sessionId).toBe('901');
});

describe('a second factor', () => {
  const challenged = async () => {
    const { finish } = await begin();
    await signIn();
    world.user.twoFactorEnabled = true;
    const { two_factor_challenge: challenge, code } = toDesktop(await finish());
    expect(challenge).toBeTruthy();
    expect(code).toBeUndefined();
    return challenge;
  };

  it('is asked for before any code, and only the desktop that asked can answer it, once', async () => {
    const challenge = await challenged();
    const expired = { error: 'flow_expired' };
    expect(await verify(challenge, '123456', OTHER_VERIFIER)).toEqual(expired);
    expect(world.secondFactorTries).toBe(0);
    expect(await verify(challenge, '000000')).toEqual({
      error: 'invalid_code',
    });
    expect(world.codes).toEqual([]);
    expect(await verify(challenge)).toMatchObject({ result: 'code' });
    expect(await verify(challenge)).toEqual(expired);
    expect(world.codes).toEqual([
      expect.objectContaining({ redirectUri: LOOPBACK, userId: 7 }),
    ]);
  });

  it('is dropped, with the session it kept, when its desktop cancels', async () => {
    const challenge = await challenged();
    expect(world.flows[0].sessionTokenCiphertext).toBeTruthy();
    await cancel({ challenge });
    expect(world.flows[0].sessionTokenCiphertext).toBeNull();
    expect(await verify(challenge)).toEqual({ error: 'flow_expired' });
    expect(world.codes).toEqual([]);
  });

  it('after a password works only for the person who gave the password', async () => {
    world.user.twoFactorEnabled = true;
    world.password = () =>
      Response.json(
        { twoFactorRedirect: true },
        { headers: { 'Set-Cookie': 'two_factor=signed:proof' } },
      );
    const { challenge }: { challenge: string } = await (
      await emailSignIn(post(PASSWORD))
    ).json();
    expect(challenge).toBeTruthy();
    world.secondFactorUser = 8;
    expect(await verify(challenge)).toEqual({ error: 'flow_expired' });
    expect(world.codes).toEqual([]);
    world.secondFactorUser = 7;
    expect(await verify(challenge)).toMatchObject({ result: 'code' });
    expect(world.codes).toEqual([
      expect.objectContaining({
        redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
        userId: 7,
      }),
    ]);
    expect(world.deletedSessions).toContain('checked-session');
  });
});

it('signs in with a password for a code only that desktop can use, once, and drops the password session', async () => {
  openSession('9');
  world.password = () =>
    Response.json(
      { token: 'password-session', user: { id: 7 } },
      { headers: { 'Set-Cookie': 'session=signed:password-session' } },
    );
  const { code }: { code: string } = await (
    await emailSignIn(post(PASSWORD))
  ).json();
  expect(world.deletedSessions).toContain('password-session');
  const exchange = (codeVerifier: string, redirectUri: string) =>
    exchangeDesktopOAuthCode({
      code,
      codeVerifier,
      redirectUri,
      brandDisplayName: 'Brand',
      createdIp: null,
    });
  await expect(exchange(VERIFIER, LOOPBACK)).rejects.toThrow();
  await expect(
    exchange(OTHER_VERIFIER, DESKTOP_DIRECT_REDIRECT_URI),
  ).rejects.toThrow();
  await expect(
    exchange(VERIFIER, DESKTOP_DIRECT_REDIRECT_URI),
  ).resolves.toMatchObject({ token: expect.stringMatching(/\S/) });
  await expect(
    exchange(VERIFIER, DESKTOP_DIRECT_REDIRECT_URI),
  ).rejects.toThrow();
});

it('refuses what another web page could send, without using up the real sign-in limit', async () => {
  const plain = 'text/plain;charset=UTF-8';
  expect((await create({}, plain)).status).toBe(400);
  expect(world.flows).toEqual([]);
  for (let sent = 0; sent < 61; sent += 1) {
    expect((await emailSignIn(post(PASSWORD, plain))).status).toBe(400);
    await verifyTwoFactor(
      post({ challenge: 'c', code: '1', codeVerifier: VERIFIER }, plain),
    );
  }
  expect(world.passwordAttempts).toBe(0);
  expect((await emailSignIn(post(PASSWORD))).status).toBe(401);
  expect(world.passwordAttempts).toBe(1);
});
