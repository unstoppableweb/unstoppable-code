import { createHash, generateKeyPairSync } from 'node:crypto';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { BOT_ICON_NAMES } from '@canopy/protocol/bot-glyph';
import {
  BotTriggerReplyRequestSchema,
  botIconAvatarPath,
} from '@canopy/protocol/bots/bot-trigger-reply';
import { accountLinearLabelEnsureInputSchema } from '@canopy/protocol/settings/account-linear-link';
import { GET as getBotIcon } from '@/app/api/v1/bots/icons/[name]/[file]/route';
import { handleBackendApiRequest } from '@/lib/backend-api/cors';
import type { LinearInstallStep } from '@/lib/linear-app/install-flow';
import {
  createLinearLabelCreateCap,
  createLinearLabelRateLimit,
  ensureLinearTriggerLabel,
  LINEAR_LABEL_CREATES_PER_DAY,
  listLinearTriggerLabels,
  type LinearLabelDeps,
} from '@/lib/linear-app/labels';
import {
  installAfterLink,
  linearLinkRedirectUri,
} from '@/lib/linear-app/link/http';
import {
  completeLinearLink,
  startLinearLink,
  type LinearFetch,
  type LinearLinkCallbackDeps,
} from '@/lib/linear-app/link/link-service';
import {
  linearReplyCommentId,
  linearReplyCredit,
  postLinearReply,
  type LinearReplyDeps,
  type LinearReplyInput,
  type LinearReplyRow,
} from '@/lib/linear-app/reply';
import { createLinearReplyRateLimit } from '@/lib/linear-app/reply-http';
import type { NewChannelLinkAttempt } from '@/lib/messaging-channels/core/ports';
import {
  discordLinkRedirectUri,
  handleDiscordLinkCallback,
} from '../link/http';
import { completeDiscordLink, startDiscordLink } from '../link/link-service';
import type { DiscordLinkCommit } from '../link/link-store';

const mockSession = jest.fn();
const mockConfig = {
  applicationId: '1100000000000000001',
  publicKey: generateKeyPairSync('ed25519').publicKey,
  botToken: 'bot-token',
  clientSecret: 'client-secret',
};
let mockRouteStore: object = {};
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: () => mockSession(),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('../config', () => ({ readDiscordConfig: () => mockConfig }));
jest.mock('../link/link-store', () => ({
  ...jest.requireActual('../link/link-store'),
  get PRISMA_DISCORD_LINK_STORE() {
    return mockRouteStore;
  },
}));

const NOW = new Date('2026-12-04T12:00:00Z');
const REDIRECT = 'https://web.test/callback';
const ORG = '0b6f3c1e-7a51-4d8e-9a2f-5c8d1e2f3a4b';
const DISCORD_USER = '1600000000000000006';
const LINEAR_USER = '5e2d7c40-1b6a-4f3e-8d9c-2a1b3c4d5e6f';
const LINEAR_CONFIG = {
  clientId: 'linear-client-1',
  clientSecret: 'linear-secret',
};
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8');
const ENV = process.env;
afterEach(() => {
  process.env = ENV;
  jest.restoreAllMocks();
});

function linkStore() {
  const attempts: Array<NewChannelLinkAttempt & { consumed: boolean }> = [];
  const commits: Array<{ connection: { redirectUri: string } }> = [];
  const world = { paired: true, held: false };
  return {
    attempts,
    commits,
    world,
    countPendingAttempts: async () =>
      attempts.filter((attempt) => !attempt.consumed).length,
    createAttempt: async (attempt: NewChannelLinkAttempt) => {
      attempts.push({ ...attempt, consumed: false });
    },
    consumeAttempt: async (stateHash: string, now: Date) => {
      const attempt = attempts.find(
        (one) =>
          one.stateHash === stateHash && !one.consumed && one.expiresAt > now,
      );
      if (attempt === undefined) return null;
      attempt.consumed = true;
      return { ...attempt, id: 1 };
    },
    findComputer: async (userId: number, lookup: object) =>
      userId === 7 &&
      Object.values(lookup).some((id) => id === 'remote-1' || id === 41)
        ? {
            agentRemoteIdentityId: 41,
            remoteId: 'remote-1',
            paired: world.paired,
          }
        : null,
    ensureFirstPartyClient: async () => undefined,
    commitLink: async (commit: { connection: { redirectUri: string } }) => {
      if (world.held) return { ok: false, reason: 'linked_elsewhere' } as const;
      commits.push(commit);
      return { ok: true, linkExternalId: 'link-1', superseded: 0 } as const;
    },
  };
}
type Store = ReturnType<typeof linkStore>;
const discordStore = ({ commitLink, ...store }: Store) => ({
  ...store,
  commitLink: async (commit: DiscordLinkCommit) => {
    const result = await commitLink(commit);
    return result.ok ? result : ({ ok: false, reason: 'refused' } as const);
  },
});

function provider(
  answers: { scope?: unknown; viewer?: object; revoke?: number } = {},
) {
  const calls: Array<{
    url: string;
    body: URLSearchParams;
    authorization: string | null;
  }> = [];
  const fetch: LinearFetch = async (url, init) => {
    calls.push({
      url: url.replace(/^https:\/\/(api\.linear|discord)\.(app|com)\//, ''),
      body: new URLSearchParams(String(init.body)),
      authorization: new Headers(init.headers).get('authorization'),
    });
    if (url.endsWith('/token'))
      return Response.json({
        access_token: 'user-token',
        scope: answers.scope ?? (url.includes('linear') ? 'read' : 'identify'),
      });
    if (url.endsWith('/users/@me')) return Response.json({ id: DISCORD_USER });
    if (url.endsWith('/graphql'))
      return Response.json({
        data: {
          viewer: {
            id: LINEAR_USER,
            app: false,
            organization: { id: ORG, name: 'Acme' },
            ...answers.viewer,
          },
        },
      });
    return new Response('', { status: answers.revoke ?? 200 });
  };
  return { calls, fetch };
}

const callbackDeps = (fetch: LinearFetch) => ({
  redirectUri: () => 'https://changed.test/callback',
  fetch,
  gateEnabled: async () => true,
  identity: () => ({
    brand: 'unstoppable-code' as const,
    origin: 'https://web.test',
    issuer: {
      brand: 'unstoppable-code' as const,
      issuerUrl: 'https://web.test/oauth',
    },
    resources: {
      account: 'https://web.test/mcp/account',
      tasks: 'https://web.test/mcp/tasks',
    },
  }),
  catalog: [],
  now: () => NOW,
});
type Overrides = Partial<
  Pick<LinearLinkCallbackDeps, 'gateEnabled' | 'now' | 'onLinked'>
>;
const PROVIDERS = {
  discord: {
    start: (
      store: Store,
      remoteId = 'remote-1',
      redirectUri: () => string | null = () => REDIRECT,
    ) =>
      startDiscordLink(
        { userId: 7, remoteId },
        {
          store: discordStore(store),
          config: () => mockConfig,
          redirectUri,
          now: () => new Date(),
        },
      ),
    complete: (
      input: Parameters<typeof completeDiscordLink>[0],
      store: Store,
      fetch: LinearFetch,
      over: Overrides = {},
    ) =>
      completeDiscordLink(input, {
        ...callbackDeps(fetch),
        config: () => mockConfig,
        store: discordStore(store),
        ...over,
      }),
    authorize: 'https://discord.com/oauth2/authorize',
    query: { client_id: mockConfig.applicationId, scope: 'identify' },
    realm: mockConfig.applicationId,
    committed: {
      applicationId: mockConfig.applicationId,
      discordUserId: DISCORD_USER,
    },
    calls: [
      'api/v10/oauth2/token',
      'api/v10/users/@me',
      'api/v10/oauth2/token/revoke',
    ],
    wider: 'identify guilds',
    held: 'failed',
  },
  linear: {
    start: (store: Store, remoteId = 'remote-1') =>
      startLinearLink(
        { userId: 7, remoteId },
        {
          store,
          config: () => LINEAR_CONFIG,
          redirectUri: () => REDIRECT,
          now: () => new Date(),
        },
      ),
    complete: (
      input: Parameters<typeof completeLinearLink>[0],
      store: Store,
      fetch: LinearFetch,
      over: Overrides = {},
    ) =>
      completeLinearLink(input, {
        ...callbackDeps(fetch),
        config: () => LINEAR_CONFIG,
        store,
        ...over,
      }),
    authorize: 'https://linear.app/oauth/authorize',
    query: {
      client_id: LINEAR_CONFIG.clientId,
      scope: 'read',
      actor: 'user',
      code_challenge_method: 'S256',
    },
    realm: LINEAR_CONFIG.clientId,
    committed: { realm: ORG, realmName: 'Acme', externalUserId: LINEAR_USER },
    calls: ['oauth/token', 'graphql', 'oauth/revoke'],
    wider: ['read', 'write'],
    held: 'linked_elsewhere',
  },
};

async function started(
  start: Promise<{ ok: true; authorizeUrl: string } | { ok: false } | null>,
) {
  const result = await start;
  if (result === null || !result.ok) throw new Error('not started');
  const url = new URL(result.authorizeUrl);
  return { url, state: url.searchParams.get('state') ?? '' };
}
const SESSION = { userId: 7, userExternalId: 'user-7' };
const returning = (state: string, extra: object = { code: 'auth-code' }) =>
  new URLSearchParams({ state, ...extra });

describe.each(['discord', 'linear'] as const)('connecting %s', (name) => {
  const { start, complete, ...expected } = PROVIDERS[name];
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  it('asks for the person’s identity only, for one paired computer of theirs, a few times at once', async () => {
    const store = linkStore();
    const { url, state } = await started(start(store));
    expect(url.origin + url.pathname).toBe(expected.authorize);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      ...expected.query,
      redirect_uri: REDIRECT,
    });
    expect(store.attempts).toMatchObject([
      {
        channel: name,
        flow: 'oauth',
        userId: 7,
        agentRemoteIdentityId: 41,
        realm: expected.realm,
        redirectUri: REDIRECT,
        stateHash: sha256(state).digest('hex'),
      },
    ]);
    expect(JSON.stringify(store.attempts)).not.toContain(state);
    const unpaired = { ok: false, reason: 'computer_not_paired' };
    expect(await start(store, 'remote-other')).toEqual(unpaired);
    for (let i = 1; i < 5; i += 1) await started(start(store));
    expect(await start(store)).toEqual({
      ok: false,
      reason: 'too_many_attempts',
    });
    store.world.paired = false;
    expect(await start(store)).toEqual(unpaired);
    expect(store.attempts).toHaveLength(5);
  });

  it('links the person who came back to the account and computer that started it, and keeps no token', async () => {
    const store = linkStore();
    const { state } = await started(start(store));
    const { calls, fetch } = provider();
    expect(
      await complete(
        { params: returning(state), session: SESSION },
        store,
        fetch,
      ),
    ).toBe('linked');
    expect(store.commits).toMatchObject([
      {
        ...expected.committed,
        userId: 7,
        computer: { agentRemoteIdentityId: 41, remoteId: 'remote-1' },
      },
    ]);
    expect(JSON.stringify(store.commits)).not.toContain('user-token');
    expect(calls.map((call) => call.url)).toEqual(expected.calls);
    expect(calls[0]?.body.get('redirect_uri')).toBe(REDIRECT);
    expect(calls[0]?.body.get('code')).toBe('auth-code');
    expect(calls[1]?.authorization).toBe('Bearer user-token');
    expect(calls[2]?.body.get('token')).toBe('user-token');
  });

  it.each<
    [
      string,
      string,
      boolean,
      {
        session?: typeof SESSION;
        params?: object;
        scope?: unknown;
        over?: Overrides;
        world?: Partial<Store['world']>;
      },
    ]
  >([
    [
      'another account came back',
      'wrong_account',
      false,
      { session: { userId: 8, userExternalId: 'user-8' } },
    ],
    [
      'the attempt expired',
      'expired',
      false,
      { over: { now: () => new Date(NOW.getTime() + 11 * 60_000) } },
    ],
    [
      'the person cancelled',
      'cancelled',
      false,
      { params: { error: 'access_denied' } },
    ],
    ['the provider failed', 'failed', false, { params: { error: 'other' } }],
    ['no code came back', 'failed', false, { params: {} }],
    ['the token can do more', 'failed', true, { scope: expected.wider }],
    [
      'the computer is no longer paired',
      'failed',
      true,
      { world: { paired: false } },
    ],
    [
      'the feature is off',
      'unavailable',
      true,
      { over: { gateEnabled: async () => false } },
    ],
    [
      'another account holds the identity',
      expected.held,
      true,
      { world: { held: true } },
    ],
  ])('links nothing when %s', async (_case, outcome, called, given) => {
    const store = linkStore();
    const { state } = await started(start(store));
    Object.assign(store.world, given.world);
    const { calls, fetch } = provider({ scope: given.scope });
    const input = {
      params: returning(state, given.params),
      session: given.session ?? SESSION,
    };
    expect(await complete(input, store, fetch, given.over)).toBe(outcome);
    expect(calls.length > 0).toBe(called);
    expect(store.commits).toEqual([]);
    if (given.over?.now === undefined)
      expect(await complete(input, store, fetch)).toBe('expired');
  });
});

describe('connecting Linear', () => {
  const connect = async (
    answers: Parameters<typeof provider>[0],
    held = false,
  ) => {
    const store = linkStore();
    store.world.held = held;
    const { url, state } = await started(PROVIDERS.linear.start(store));
    const onLinked = jest.fn();
    const { calls, fetch } = provider(answers);
    const outcome = await PROVIDERS.linear.complete(
      { params: returning(state), session: SESSION },
      store,
      fetch,
      { onLinked, now: () => new Date() },
    );
    return { url, state, store, calls, outcome, reported: onLinked.mock.calls };
  };

  it('proves the sign-in is its own, and that the token is gone', async () => {
    const { url, state, calls } = await connect({});
    const verifier = calls[0]?.body.get('code_verifier') ?? '';
    expect(sha256(verifier).digest('base64url')).toBe(
      url.searchParams.get('code_challenge'),
    );
    expect(verifier).not.toContain(state);
    for (const answers of [
      { revoke: 503 },
      { viewer: { app: true } },
      { viewer: { app: null } },
    ]) {
      const refused = await connect(answers);
      expect(refused.outcome).toBe('failed');
      expect(refused.store.commits).toEqual([]);
      expect(refused.calls.at(-1)?.url).toBe('oauth/revoke');
    }
  });

  it('sends only a workspace admin whose link succeeded on to install the app', async () => {
    const admin = { organizationId: ORG, viewerAdmin: true };
    const member = { ...admin, viewerAdmin: false };
    const linked = async (value: unknown, held?: boolean) =>
      (await connect({ viewer: { admin: value } }, held)).reported;
    expect(await linked(true)).toEqual([[admin]]);
    expect(await linked('yes')).toEqual([[member]]);
    expect(await linked(true, true)).toEqual([]);
    const authorizeUrl = 'https://linear.app/oauth/authorize?actor=app';
    const start = jest.fn(
      async (_input: object): Promise<LinearInstallStep> => ({
        kind: 'install',
        authorizeUrl,
      }),
    );
    expect(await installAfterLink(7, member, start)).toBeNull();
    expect(await installAfterLink(7, null, start)).toBeNull();
    expect(start).not.toHaveBeenCalled();
    expect(await installAfterLink(7, admin, start)).toBe(authorizeUrl);
    expect(start).toHaveBeenCalledWith({ userId: 7, ...admin });
    start.mockResolvedValueOnce({ kind: 'installed' });
    expect(await installAfterLink(7, admin, start)).toBeNull();
    start.mockRejectedValueOnce(new Error('database down'));
    expect(await installAfterLink(7, admin, start)).toBeNull();
  });

  it('comes back only to the app’s own configured address', () => {
    const at = (origins: string) => {
      process.env = {
        ...ENV,
        CANOPY_WEB_MCP_CANONICAL_ORIGINS: origins,
        BETTER_AUTH_URL: 'https://fallback.test',
      };
      return linearLinkRedirectUri();
    };
    expect(at('canopy=https://other.test')).toBeNull();
    expect(at('unstoppable-code=https://web.test')).toBe(
      'https://web.test/api/v1/linear/link/callback',
    );
  });
});

describe('Discord’s way back through the API gateway', () => {
  const WEB = 'https://code.ud-staging.com';
  const CALLBACK = `${WEB}/api/v1/discord/link/callback`;
  const GATEWAY = 'https://api.ud-staging.com/agent/v1/discord/link/callback';
  const gateway = {
    host: 'api-alb-gke-stag.ud-staging.com',
    'x-forwarded-host': 'api.ud-staging.com',
  };
  const atGateway = (query: URLSearchParams) =>
    `https://${gateway.host}/api/v1/discord/link/callback?${query.toString()}`;
  const atWeb = (url: string) =>
    new Request(url, { headers: { host: new URL(url).host } });
  beforeEach(() => {
    process.env = {
      ...ENV,
      BACKEND_API_URL_PREFIX: 'https://api.ud-staging.com/agent',
      BACKEND_API_URL_PREFIX_ENABLED: 'false',
      BACKEND_API_GATEWAY_HOSTS: gateway.host,
      CANOPY_WEB_MCP_CANONICAL_ORIGINS: `unstoppable-code=${WEB}`,
    };
    delete process.env.BETTER_AUTH_URL;
  });

  it('comes back to the gateway when one is set, or else to the web app', () => {
    expect(discordLinkRedirectUri()).toBe(GATEWAY);
    for (const prefix of ['', 'http://api.ud-staging.com/agent']) {
      process.env.BACKEND_API_URL_PREFIX = prefix;
      expect(discordLinkRedirectUri()).toBe(CALLBACK);
    }
  });

  it('is let through, handed to the web app, sent to sign in when needed, and only then linked', async () => {
    const store = linkStore();
    mockRouteStore = store;
    const { state } = await started(
      PROVIDERS.discord.start(store, 'remote-1', discordLinkRedirectUri),
    );
    const url = atGateway(returning(state, { code: 'c', extra: 'x' }));
    const passed = handleBackendApiRequest(
      new NextRequest(url, {
        headers: {
          ...gateway,
          origin: 'https://discord.com',
          'sec-fetch-site': 'cross-site',
          cookie: 'better-auth.session_token=other',
        },
      }),
    );
    expect(passed?.headers.get('x-middleware-next')).toBe('1');

    const hop = await handleDiscordLinkCallback(
      new Request(url, { headers: gateway }),
    );
    const location = hop.headers.get('location') ?? '';
    expect(hop.status).toBe(303);
    expect(location).toBe(`${CALLBACK}?code=c&state=${state}`);
    expect(hop.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mockSession).not.toHaveBeenCalled();

    mockSession.mockResolvedValueOnce({ ok: false });
    const login = await handleDiscordLinkCallback(atWeb(location));
    const loginUrl = new URL(login.headers.get('location') ?? '');
    expect(loginUrl.origin + loginUrl.pathname).toBe(`${WEB}/login`);
    const back = loginUrl.searchParams.get('callbackURL') ?? '';
    expect(new URL(back, WEB).toString()).toBe(location);
    expect(store.attempts[0]?.consumed).toBe(false);

    mockSession.mockResolvedValueOnce({
      ok: true,
      user: { id: 7, externalId: 'user-7' },
    });
    const { calls, fetch } = provider();
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => fetch(String(input), init ?? {}));
    const done = await handleDiscordLinkCallback(atWeb(location));
    expect(done.headers.get('location')).toBe(
      `${WEB}/account/integrations?discord=linked`,
    );
    expect(store.commits).toMatchObject([
      { connection: { redirectUri: GATEWAY } },
    ]);
    expect(calls[0]?.body.get('redirect_uri')).toBe(GATEWAY);
  });
});

type Mode = 'ok' | 'down' | 'rate-limited' | 'refuse' | 'refuse-all' | 'lost';
const graphqlError = (extensions?: object) =>
  Response.json({ errors: [{ message: 'no', extensions }] }, { status: 400 });
const GraphqlSchema = z.object({
  variables: z.object({
    id: z.string().optional(),
    issueId: z.string().optional(),
    name: z.string().optional(),
    input: z.record(z.string(), z.string()).optional(),
  }),
});
function graphql(
  read: (
    variables: z.infer<typeof GraphqlSchema>['variables'],
    org: string,
  ) => object,
  create: (input: Record<string, string>, org: string) => object | null,
) {
  const linear: { mode: Mode; duplicates: number; fetch: LinearFetch } = {
    mode: 'ok',
    duplicates: 0,
    fetch: async (_url, init) => {
      if (linear.mode === 'down') return new Response('', { status: 503 });
      if (linear.mode === 'rate-limited')
        return graphqlError({ code: 'RATELIMITED' });
      const org = new Headers(init.headers).get('authorization') ?? '';
      const { variables } = GraphqlSchema.parse(JSON.parse(String(init.body)));
      if (linear.mode === 'refuse-all') return graphqlError();
      if (variables.input === undefined)
        return Response.json({ data: read(variables, org) });
      if (linear.mode === 'refuse') return graphqlError();
      const created = create(variables.input, org);
      if (created === null) {
        linear.duplicates += 1;
        return graphqlError();
      }
      return linear.mode === 'lost'
        ? new Response('', { status: 502 })
        : Response.json({ data: created });
    },
  };
  return linear;
}

it('limits how often one account can call Linear', () => {
  for (const create of [
    createLinearLabelRateLimit,
    createLinearReplyRateLimit,
  ]) {
    let now = 0;
    const allowed = create(() => now);
    const answers = Array.from({ length: 31 }, () => allowed(7));
    expect(answers.filter(Boolean)).toHaveLength(30);
    expect(allowed(8)).toBe(true);
    now = 60_000;
    expect(allowed(7)).toBe(true);
  }
});

describe('a Bot’s trigger label in linked Linear workspaces', () => {
  function labels(creates?: LinearLabelDeps['creates']) {
    const own: Record<string, Array<{ name: string; team?: true }>> = {
      a: [],
      b: [],
    };
    const of = (org: string) => own[org.replace('Bearer token-', '')] ?? [];
    let success = true;
    const linear = graphql(
      ({ name }, org) => ({
        issueLabels: {
          nodes: of(org).filter(
            (one) =>
              one.team === undefined &&
              (name === undefined ||
                one.name.toLowerCase() === name.toLowerCase()),
          ),
        },
      }),
      ({ name = '' }, org) => {
        if (of(org).some((one) => one.name.toLowerCase() === name)) return null;
        if (success) of(org).push({ name });
        return { issueLabelCreate: { success } };
      },
    );
    const deps = (
      workspaces: string[],
      token?: LinearLabelDeps['token'],
    ): LinearLabelDeps => ({
      linkedWorkspaces: async () => workspaces,
      token:
        token ??
        (async (id) =>
          id === 'uninstalled'
            ? null
            : { accessToken: `token-${id}`, appUserId: 'app', scopes: [] }),
      fetch: linear.fetch,
      creates: creates ?? {
        canCreate: () => true,
        recordCreate: () => undefined,
      },
    });
    return {
      ...{ own, linear, deps },
      unsuccessful: () => (success = false),
      ensure: (
        name: string,
        workspaces = ['a'],
        userId = 7,
        token?: LinearLabelDeps['token'],
      ) => ensureLinearTriggerLabel(userId, name, deps(workspaces, token)),
    };
  }
  const OK = { ok: true };
  const no = (reason: string) => ({ ok: false, reason });

  it('is made once in each workspace, even when two asks race or a reply is lost', async () => {
    const { own, linear, ensure } = labels();
    const everywhere = ['a', 'b', 'uninstalled'];
    expect(
      await Promise.all([
        ensure('bot:review', everywhere),
        ensure('bot:review', everywhere),
      ]),
    ).toEqual([OK, OK]);
    expect(linear.duplicates).toBeGreaterThan(0);
    expect(own).toEqual({
      a: [{ name: 'bot:review' }],
      b: [{ name: 'bot:review' }],
    });
    own.a?.push({ name: 'BOT:QA' }, { name: 'bot:team', team: true });
    expect(await ensure('bot:qa')).toEqual(OK);
    expect(await ensure('bot:team')).toEqual(no('refused'));
    expect(own.a).toHaveLength(3);
    linear.mode = 'lost';
    expect(await ensure('bot:lost')).toEqual(OK);
  });

  it('says why it could not be made', async () => {
    const { linear, ensure, unsuccessful } = labels();
    for (const [mode, reason] of [
      ['refuse', 'refused'],
      ['down', 'unreachable'],
      ['rate-limited', 'unreachable'],
    ] as const) {
      linear.mode = mode;
      expect(await ensure('bot:x')).toEqual(no(reason));
    }
    linear.mode = 'ok';
    const broken = () => Promise.reject(new Error('refresh failed'));
    expect(await ensure('bot:x', ['a'], 7, broken)).toEqual(no('unreachable'));
    for (const workspaces of [['uninstalled'], []])
      expect(await ensure('bot:x', workspaces)).toEqual(no('not_connected'));
    unsuccessful();
    expect(await ensure('bot:x')).toEqual(no('refused'));
  });

  it('is made only so many times a day for one account, not counting refusals', async () => {
    let now = 0;
    const { linear, ensure } = labels(createLinearLabelCreateCap(() => now));
    linear.mode = 'refuse';
    for (let i = 0; i < LINEAR_LABEL_CREATES_PER_DAY; i += 1)
      await ensure('bot:refused');
    linear.mode = 'ok';
    for (let i = 0; i < LINEAR_LABEL_CREATES_PER_DAY; i += 1)
      expect(await ensure(`bot:n${i}`)).toEqual(OK);
    expect(await ensure('bot:n0')).toEqual(OK);
    expect(await ensure('bot:over')).toEqual(no('too_many_requests'));
    expect(await ensure('bot:other', ['a'], 8)).toEqual(OK);
    now += 24 * 60 * 60_000;
    expect(await ensure('bot:over')).toEqual(OK);
  });

  it('is offered from every workspace’s own labels, never a team’s, once each and sorted', async () => {
    const { own, linear, deps } = labels();
    own.a?.push(
      { name: 'private-team', team: true },
      { name: 'bot:review' },
      { name: 'x'.repeat(81) },
    );
    own.b?.push({ name: 'bot:review' }, { name: 'Bug' });
    const all = deps(['b', 'a', 'uninstalled']);
    expect(await listLinearTriggerLabels(7, all)).toEqual({
      labels: ['bot:review', 'Bug'],
    });
    linear.mode = 'down';
    expect(await listLinearTriggerLabels(7, all)).toEqual({ labels: [] });
  });

  it('can only be a Bot’s default label', () => {
    const accepts = (name: string) =>
      accountLinearLabelEnsureInputSchema.safeParse({ name }).success;
    expect(['bot:design-review', 'bot:a', 'bot:qa-2'].every(accepts)).toBe(
      true,
    );
    expect(
      ['design', 'bot:', 'bot:-x', 'bot:Design', 'bot:a b', 'bot:x-'].filter(
        accepts,
      ),
    ).toEqual([]);
  });
});

describe('a Bot’s answer posted back to Linear', () => {
  const ISSUE = 'b1c2d3e4-1111-4222-8333-444455556666';
  const KEY = 'linear:comment:c1';
  const ID = linearReplyCommentId(7, KEY);
  const OWNER = { id: 7, name: 'Sam Lee', email: 'jdoe.1987@example.com' };
  const LONE = {
    dedupeKey: KEY,
    text: 'Looks good.',
    botNames: ['Design Review'],
  };
  const BUG = { name: 'bug', color: 'categorical-4' } as const;
  const ROW: LinearReplyRow = {
    source: 'linear',
    state: 'delivered',
    realm: 'org-a',
    externalUserId: 'member-1',
    itemKey: `linear:issue:${ISSUE}`,
  };

  function issue(over: Partial<LinearReplyDeps> = {}, row: object = {}) {
    const comments = new Map<string, Record<string, string>>();
    const linear = graphql(
      ({ id = '', issueId }) => {
        const found = comments.get(id);
        return {
          comments: {
            nodes:
              found?.issueId === issueId
                ? [{ id, user: { id: found?.by ?? 'app-user' } }]
                : [],
          },
        };
      },
      ({ id = '', ...comment }) => {
        if (comments.has(id)) return null;
        comments.set(id, comment);
        return { commentCreate: { success: true } };
      },
    );
    const deps: LinearReplyDeps = {
      findRow: async (userId, key) =>
        userId === 7 && key === KEY ? { ...ROW, ...row } : null,
      hasActiveLink: async (_userId, realm, member) =>
        realm === 'org-a' && member === 'member-1',
      token: async () => ({
        accessToken: 'app-token',
        appUserId: 'app-user',
        scopes: [],
      }),
      iconUrl: async (icon) => `https://web.test${botIconAvatarPath(icon)}`,
      fetch: linear.fetch,
      ...over,
    };
    return {
      linear,
      comments,
      post: (input: Partial<LinearReplyInput> = {}, owner: object = {}) =>
        postLinearReply({ ...OWNER, ...owner }, { ...LONE, ...input }, deps),
    };
  }

  it('is one comment on the event’s issue, ever, that notifies nobody else', async () => {
    const { linear, comments, post } = issue();
    const text =
      'Fine. cc @design-review, see https://linear.app/acme/profiles/sam';
    expect(await post({ text })).toBe('posted');
    expect(ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const comment = {
      issueId: ISSUE,
      body: 'Fine. cc @\u2060design-review, see `https://linear.app/acme/profiles/sam`',
      createAsUser: "Sam's Design Review",
    };
    expect([...comments]).toEqual([[ID, comment]]);
    expect(await post({ text: 'Another' }, { name: 'Sammy' })).toBe('posted');
    expect(linear.duplicates).toBe(1);
    expect([...comments]).toEqual([[ID, comment]]);
    expect(linearReplyCommentId(8, KEY)).not.toBe(ID);
  });

  it('says whether Linear took it, reading back a lost answer', async () => {
    for (const [mode, outcome] of [
      ['lost', 'posted'],
      ['refuse', 'not_postable'],
      ['down', 'unreachable'],
      ['rate-limited', 'unreachable'],
      ['refuse-all', 'unreachable'],
    ] as const) {
      const { linear, post } = issue();
      linear.mode = mode;
      expect([mode, await post()]).toEqual([mode, outcome]);
    }
    const squatted = issue();
    squatted.comments.set(ID, { issueId: ISSUE, by: 'someone' });
    expect(await squatted.post()).toBe('not_postable');
  });

  it('goes only to this account’s delivered Linear event, while its link and the app hold', async () => {
    const failing = () => Promise.reject(new Error('refresh failed'));
    for (const [outcome, over, row, owner] of [
      ['not_found', {}, {}, { id: 8 }],
      ['not_found', {}, { state: 'queued' }, {}],
      ['not_found', {}, { state: 'dropped' }, {}],
      ['not_found', {}, { source: 'github' }, {}],
      ['not_found', {}, { itemKey: 'linear:issue:' }, {}],
      ['not_linked', { hasActiveLink: async () => false }, {}, {}],
      ['not_installed', { token: async () => null }, {}, {}],
      ['unreachable', { token: failing }, {}, {}],
    ] as const) {
      const { comments, post } = issue(over, row);
      expect(await post({}, owner)).toBe(outcome);
      expect(comments.size).toBe(0);
    }
  });

  it('is credited to the owner’s first name and Bot, without hidden characters or their email', () => {
    const credit = (name: string, bots?: string[]) =>
      linearReplyCredit({ ...OWNER, name }, bots);
    const bot = ['Design Review'];
    const several = ['Design Review', 'Copy Editor'];
    for (const [name, bots, shown] of [
      ['Sergii Iurevych', bot, "Sergii's Design Review"],
      [
        '  Ser\u200bgi\ufeffi\u202e  I',
        ['Design\nReview\u0007'],
        "Sergii's Design Review",
      ],
      ['Iurevych, Sergii', bot, "Iurevych's Design Review"],
      ['', bot, 'Design Review'],
      ['\u202e\u200b', bot, 'Design Review'],
      ['sergii@example.com Iurevych', bot, 'Design Review'],
      ['JDoe.1987', bot, 'Design Review'],
      ['Sergii', several, "Sergii's Bots"],
      ['', several, null],
      ['Sergii', ['\u200b\u0000'], "Sergii's Bot"],
      ['', ['\u2060'], 'Bot'],
      ['Sergii', undefined, null],
      [
        'A'.repeat(40),
        ['🤖'.repeat(70)],
        `${'A'.repeat(32)}'s ${'🤖'.repeat(64)}`,
      ],
    ] as const)
      expect(credit(name, bots && [...bots])).toBe(shown);
  });

  it('shows a lone Bot’s icon, which never fails or holds the answer', async () => {
    const avatar = async (
      input: Partial<LinearReplyInput>,
      iconUrl?: LinearReplyDeps['iconUrl'],
    ) => {
      const { comments, post } = issue(iconUrl && { iconUrl });
      expect(await post({ botIcon: BUG, ...input })).toBe('posted');
      return comments.get(ID)?.displayIconUrl;
    };
    expect(await avatar({})).toBe(
      'https://web.test/api/v1/bots/icons/bug/categorical-4.png?v=2',
    );
    for (const input of [
      { botNames: ['Design Review', 'Copy Editor'] },
      { botNames: undefined },
      { botIcon: undefined },
    ])
      expect(await avatar(input)).toBeUndefined();
    expect(await avatar({}, async () => null)).toBeUndefined();
    expect(
      await avatar({}, () => Promise.reject(new Error('sharp failed'))),
    ).toBeUndefined();
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    try {
      const slow = avatar({}, () => new Promise(() => undefined));
      await jest.advanceTimersByTimeAsync(2_000);
      expect(await slow).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('is asked for by event only, within limits, and without an icon this version doesn’t know', () => {
    const request = { schemaVersion: 1, ...LONE };
    const parse = (over: object) =>
      BotTriggerReplyRequestSchema.safeParse({ ...request, ...over });
    expect(parse({ botIcon: BUG }).data?.botIcon).toEqual(BUG);
    expect(parse({ botNames: undefined }).success).toBe(true);
    for (const over of [
      { issueId: ISSUE },
      { botId: 'bot_1' },
      { schemaVersion: undefined },
      { text: '' },
      { text: 'x'.repeat(10_001) },
      { botNames: [] },
      { botNames: [''] },
      { botNames: ['x'.repeat(201)] },
      { botNames: Array.from({ length: 51 }, () => 'Bot') },
    ])
      expect(parse(over).success).toBe(false);
    for (const botIcon of [
      { name: 'not-an-icon', color: 'neutral' },
      { name: 'bug', color: '#c70002' },
      { ...BUG, botId: 'bot_1' },
      'bug',
    ]) {
      const { success, data } = parse({ botIcon });
      expect([success, data?.botIcon]).toEqual([true, undefined]);
    }
  });

  it('serves every Bot icon as a picture anyone can cache, and nothing else', async () => {
    const get = (name: string, file: string) =>
      getBotIcon(new Request('https://web.test/icon'), {
        params: Promise.resolve({ name, file }),
      });
    const bytes = async (file: string) =>
      Buffer.from(await (await get('bug', file)).arrayBuffer());
    const ok = await get('bug', 'categorical-4.png');
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    const png = await bytes('categorical-4.png');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
    expect(await bytes('neutral.png')).not.toEqual(png);
    for (const name of BOT_ICON_NAMES)
      expect((await get(name, 'neutral.png')).status).toBe(200);
    for (const [name, file] of [
      ['not-an-icon', 'neutral.png'],
      ['bot_01m989c9m0zc6vwdz24r4730bx', 'neutral.png'],
      ['bug', 'categorical-9.png'],
      ['bug', 'categorical-4.svg'],
      ['bug', '%3Cscript%3E.png'],
    ] as const) {
      const refused = await get(name, file);
      expect(refused.status).toBe(404);
      expect(await refused.text()).toBe('Not found');
    }
  });
});
