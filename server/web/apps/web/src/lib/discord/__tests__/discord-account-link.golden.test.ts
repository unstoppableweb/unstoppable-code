/**
 * Golden: linking a Discord user to an account and one computer (CAN-9007).
 *
 * Pins the authorization boundary for Discord messages: Connect asks Discord
 * for the `identify` scope alone, through the deployment's one callback, for
 * a computer that is the account's and paired for agents; the state is
 * single use, stored only hashed, and pins the account and the computer; the
 * callback links the Discord user only for the signed-in account that
 * started it (a link someone else started is refused before any exchange),
 * refuses an unknown, spent or expired state, a cancelled sign-in, a token
 * with any other scope and a computer that is no longer paired; it revokes
 * Discord's token and keeps nothing from it but the user id; and one
 * transaction ends any other link on that Discord user or account. A break
 * runs one person's Discord messages on another account's computer, or
 * grants the link more than who the person is.
 */

import { createHash, generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import {
  installAfterLink,
  linearLinkRedirectUri,
} from '@/lib/linear-app/link/http';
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
  accountLinearLabelEnsureInputSchema,
  accountLinearLinksSchema,
} from '@canopy/protocol/settings/account-linear-link';
import { BotTriggerReplyRequestSchema } from '@canopy/protocol/bots/bot-trigger-reply';
import {
  linearReplyCommentId,
  postLinearReply,
  type LinearReplyDeps,
  type LinearReplyRow,
} from '@/lib/linear-app/reply';
import { createLinearReplyRateLimit } from '@/lib/linear-app/reply-http';
import type {
  NewChannelLinkAttempt,
  ChannelLinkAttempt,
} from '@/lib/messaging-channels/core/ports';
import type { DiscordConfig } from '../config';
import {
  completeDiscordLink,
  startDiscordLink,
  type DiscordLinkCallbackDeps,
} from '../link/link-service';
import type { DiscordLinkCommit, DiscordLinkStore } from '../link/link-store';
import { handleBackendApiRequest } from '@/lib/backend-api/cors';
import { NextRequest } from 'next/server';
import {
  discordLinkRedirectUri,
  handleDiscordLinkCallback,
} from '../link/http';
import type { ChannelLinkCommit } from '@/lib/messaging-channels/channel-links';
import {
  completeLinearLink,
  startLinearLink,
  type LinearLinkCallbackDeps,
  type LinearLinkStore,
} from '@/lib/linear-app/link/link-service';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The callback route (CAN-9244) over the in-memory store and a test session.
const mockGetCurrentSessionUser = jest.fn();
const mockReadDiscordConfig = jest.fn();
let mockRouteStore: DiscordLinkStore | null = null;
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: (request: Request) =>
    mockGetCurrentSessionUser(request),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('../config', () => ({
  readDiscordConfig: () => mockReadDiscordConfig(),
}));
jest.mock('../link/link-store', () => {
  const route = (): DiscordLinkStore => {
    if (mockRouteStore === null) throw new Error('no route store');
    return mockRouteStore;
  };
  return {
    ...jest.requireActual('../link/link-store'),
    PRISMA_DISCORD_LINK_STORE: {
      countPendingAttempts: (userId: number, now: Date) =>
        route().countPendingAttempts(userId, now),
      createAttempt: (attempt: NewChannelLinkAttempt, now: Date) =>
        route().createAttempt(attempt, now),
      consumeAttempt: (stateHash: string, now: Date) =>
        route().consumeAttempt(stateHash, now),
      findComputer: (
        userId: number,
        lookup: Parameters<DiscordLinkStore['findComputer']>[1],
      ) => route().findComputer(userId, lookup),
      ensureFirstPartyClient: () => route().ensureFirstPartyClient(),
      commitLink: (commit: DiscordLinkCommit) => route().commitLink(commit),
    },
  };
});

const APP = '1100000000000000001';
const DISCORD_USER = '1600000000000000006';
const REDIRECT = 'https://web.test/api/v1/discord/link/callback';
const NOW = new Date('2026-12-04T12:00:00Z');

const CONFIG: DiscordConfig = {
  applicationId: APP,
  publicKey: generateKeyPairSync('ed25519').publicKey,
  botToken: 'bot-token',
  clientSecret: 'client-secret',
};

interface MemoryStore extends DiscordLinkStore {
  readonly attempts: (NewChannelLinkAttempt & { consumed: boolean })[];
  readonly commits: DiscordLinkCommit[];
}

function memoryStore(paired = true): MemoryStore {
  const attempts: (NewChannelLinkAttempt & { consumed: boolean })[] = [];
  const commits: DiscordLinkCommit[] = [];
  return {
    attempts,
    commits,
    countPendingAttempts: async (userId) =>
      attempts.filter(
        (attempt) => attempt.userId === userId && !attempt.consumed,
      ).length,
    createAttempt: async (attempt) => {
      attempts.push({ ...attempt, consumed: false });
    },
    consumeAttempt: async (stateHash, now) => {
      const attempt = attempts.find(
        (candidate) =>
          candidate.stateHash === stateHash &&
          !candidate.consumed &&
          candidate.expiresAt.getTime() > now.getTime(),
      );
      if (attempt === undefined) return null;
      attempt.consumed = true;
      const consumed: ChannelLinkAttempt = { ...attempt, id: 1 };
      return consumed;
    },
    findComputer: async (userId, lookup) =>
      userId === 7 &&
      ('remoteId' in lookup
        ? lookup.remoteId === 'remote-1'
        : lookup.agentRemoteIdentityId === 41)
        ? { agentRemoteIdentityId: 41, remoteId: 'remote-1', paired }
        : null,
    ensureFirstPartyClient: async () => undefined,
    commitLink: async (commit) => {
      commits.push(commit);
      return { ok: true, superseded: 0 };
    },
  };
}

interface FetchCall {
  readonly url: string;
  readonly body: string | undefined;
  readonly authorization: string | undefined;
}

function discord(scope = 'identify'): {
  readonly calls: FetchCall[];
  readonly fetch: DiscordLinkCallbackDeps['fetch'];
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({
        url,
        body: init.body,
        authorization: init.headers.Authorization,
      });
      if (url.endsWith('/oauth2/token'))
        return Response.json({ access_token: 'user-access-token', scope });
      if (url.endsWith('/users/@me'))
        return Response.json({ id: DISCORD_USER, username: 'aquirk' });
      return new Response('', { status: 200 });
    },
  };
}

function callbackDeps(
  store: DiscordLinkStore,
  fetchImpl: DiscordLinkCallbackDeps['fetch'],
): DiscordLinkCallbackDeps {
  return {
    store,
    config: () => CONFIG,
    redirectUri: () => REDIRECT,
    fetch: fetchImpl,
    gateEnabled: async () => true,
    identity: () => ({
      brand: 'unstoppable-code',
      origin: 'https://web.test',
      issuer: {
        brand: 'unstoppable-code',
        issuerUrl: 'https://web.test/oauth',
      },
      resources: {
        account: 'https://web.test/mcp/account',
        tasks: 'https://web.test/mcp/tasks',
      },
    }),
    catalog: [],
    now: () => NOW,
  };
}

async function started(store: MemoryStore): Promise<string> {
  const result = await startDiscordLink(
    { userId: 7, remoteId: 'remote-1' },
    {
      store,
      config: () => CONFIG,
      redirectUri: () => REDIRECT,
      now: () => NOW,
    },
  );
  if (result === null || !result.ok) throw new Error('not started');
  const state = new URL(result.authorizeUrl).searchParams.get('state');
  if (state === null) throw new Error('no state');
  return state;
}

describe('Connect Discord', () => {
  it('asks Discord for identity only, through the one callback, for this computer', async () => {
    const store = memoryStore();
    const result = await startDiscordLink(
      { userId: 7, remoteId: 'remote-1' },
      {
        store,
        config: () => CONFIG,
        redirectUri: () => REDIRECT,
        now: () => NOW,
      },
    );
    if (result === null || !result.ok) throw new Error('not started');
    const url = new URL(result.authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      'https://discord.com/oauth2/authorize',
    );
    expect(url.searchParams.get('scope')).toBe('identify');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('client_id')).toBe(APP);
    const state = url.searchParams.get('state') ?? '';
    expect(store.attempts).toHaveLength(1);
    const attempt = store.attempts[0];
    // Only the hash is kept, and it pins the account and the computer.
    expect(attempt?.stateHash).toBe(
      createHash('sha256').update(state, 'utf8').digest('hex'),
    );
    expect(JSON.stringify(store.attempts)).not.toContain(state);
    expect(attempt).toMatchObject({
      channel: 'discord',
      flow: 'oauth',
      userId: 7,
      agentRemoteIdentityId: 41,
      realm: APP,
    });
  });

  it('refuses a computer that is not the account’s or not paired', async () => {
    const deps = {
      config: () => CONFIG,
      redirectUri: () => REDIRECT,
      now: () => NOW,
    };
    expect(
      await startDiscordLink(
        { userId: 7, remoteId: 'remote-other' },
        { ...deps, store: memoryStore() },
      ),
    ).toEqual({ ok: false, reason: 'computer_not_paired' });
    expect(
      await startDiscordLink(
        { userId: 7, remoteId: 'remote-1' },
        { ...deps, store: memoryStore(false) },
      ),
    ).toEqual({ ok: false, reason: 'computer_not_paired' });
  });

  it('caps unfinished connects', async () => {
    const store = memoryStore();
    for (let i = 0; i < 5; i += 1) await started(store);
    expect(
      await startDiscordLink(
        { userId: 7, remoteId: 'remote-1' },
        {
          store,
          config: () => CONFIG,
          redirectUri: () => REDIRECT,
          now: () => NOW,
        },
      ),
    ).toEqual({ ok: false, reason: 'too_many_attempts' });
  });
});

describe('Discord’s redirect', () => {
  it('links the Discord user to the account and computer that started it', async () => {
    const store = memoryStore();
    const state = await started(store);
    const fake = discord();
    const outcome = await completeDiscordLink(
      {
        params: new URLSearchParams({ state, code: 'auth-code' }),
        session: { userId: 7, userExternalId: 'user-7' },
      },
      callbackDeps(store, fake.fetch),
    );
    expect(outcome).toBe('linked');
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0]).toMatchObject({
      userId: 7,
      applicationId: APP,
      discordUserId: DISCORD_USER,
      computer: { agentRemoteIdentityId: 41, remoteId: 'remote-1' },
    });
    // The exchange uses the one redirect, and the token is revoked after.
    expect(fake.calls.map((call) => call.url)).toEqual([
      'https://discord.com/api/v10/oauth2/token',
      'https://discord.com/api/v10/users/@me',
      'https://discord.com/api/v10/oauth2/token/revoke',
    ]);
    expect(fake.calls[0]?.body).toContain(
      `redirect_uri=${encodeURIComponent(REDIRECT)}`,
    );
    expect(fake.calls[1]?.authorization).toBe('Bearer user-access-token');
    expect(JSON.stringify(store.commits)).not.toContain('user-access-token');
  });

  it('refuses a link another account started, before any exchange', async () => {
    const store = memoryStore();
    const state = await started(store);
    const fake = discord();
    expect(
      await completeDiscordLink(
        {
          params: new URLSearchParams({ state, code: 'auth-code' }),
          session: { userId: 8, userExternalId: 'user-8' },
        },
        callbackDeps(store, fake.fetch),
      ),
    ).toBe('wrong_account');
    expect(fake.calls).toEqual([]);
    expect(store.commits).toEqual([]);
  });

  it('uses a state once, and refuses an unknown or expired one', async () => {
    const store = memoryStore();
    const state = await started(store);
    const fake = discord();
    const deps = callbackDeps(store, fake.fetch);
    const session = { userId: 7, userExternalId: 'user-7' };
    const params = new URLSearchParams({ state, code: 'auth-code' });
    expect(await completeDiscordLink({ params, session }, deps)).toBe('linked');
    expect(await completeDiscordLink({ params, session }, deps)).toBe(
      'expired',
    );
    const later = await started(store);
    expect(
      await completeDiscordLink(
        { params: new URLSearchParams({ state: later, code: 'c' }), session },
        { ...deps, now: () => new Date(NOW.getTime() + 11 * 60_000) },
      ),
    ).toBe('expired');
    expect(store.commits).toHaveLength(1);
  });

  it('reads a cancelled sign-in as cancelled, and links nothing', async () => {
    const store = memoryStore();
    const state = await started(store);
    const fake = discord();
    expect(
      await completeDiscordLink(
        {
          params: new URLSearchParams({ state, error: 'access_denied' }),
          session: { userId: 7, userExternalId: 'user-7' },
        },
        callbackDeps(store, fake.fetch),
      ),
    ).toBe('cancelled');
    expect(fake.calls).toEqual([]);
  });

  it('refuses a token granted any scope but identify', async () => {
    const store = memoryStore();
    const state = await started(store);
    expect(
      await completeDiscordLink(
        {
          params: new URLSearchParams({ state, code: 'auth-code' }),
          session: { userId: 7, userExternalId: 'user-7' },
        },
        callbackDeps(store, discord('identify guilds').fetch),
      ),
    ).toBe('failed');
    expect(store.commits).toEqual([]);
  });

  it('refuses a computer that is no longer paired', async () => {
    const pairedAtStart = memoryStore();
    const state = await started(pairedAtStart);
    const unpaired: MemoryStore = {
      ...pairedAtStart,
      findComputer: async () => ({
        agentRemoteIdentityId: 41,
        remoteId: 'remote-1',
        paired: false,
      }),
    };
    expect(
      await completeDiscordLink(
        {
          params: new URLSearchParams({ state, code: 'auth-code' }),
          session: { userId: 7, userExternalId: 'user-7' },
        },
        callbackDeps(unpaired, discord().fetch),
      ),
    ).toBe('failed');
    expect(pairedAtStart.commits).toEqual([]);
  });
});

/**
 * CAN-9244: the Discord applications register their OAuth2 redirect on the
 * API gateway path, `<BACKEND_API_URL_PREFIX>/v1/discord/link/callback`.
 * The redirect follows the configured prefix whether or not
 * `BACKEND_API_URL_PREFIX_ENABLED` is on, the start and the exchange send the
 * same one, and the gateway host, which never has the web session cookie,
 * only hands Discord's answer to the web origin, where the signed-in account
 * check runs as before. A break fails every Connect Discord with an invalid
 * redirect_uri, or lets the gateway host finish a link no session vouches for.
 */
describe('Discord’s redirect through the API gateway path', () => {
  const STAGING_WEB = 'https://code.ud-staging.com';
  const STAGING_GATEWAY_HOST = 'api-alb-gke-stag.ud-staging.com';
  const ENV_KEYS = [
    'BACKEND_API_URL_PREFIX',
    'BACKEND_API_URL_PREFIX_ENABLED',
    'BACKEND_API_GATEWAY_HOSTS',
    'CANOPY_WEB_MCP_CANONICAL_ORIGINS',
    'BETTER_AUTH_URL',
  ] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    process.env.BACKEND_API_URL_PREFIX = 'https://api.ud-staging.com/agent';
    process.env.BACKEND_API_URL_PREFIX_ENABLED = 'false';
    process.env.BACKEND_API_GATEWAY_HOSTS = STAGING_GATEWAY_HOST;
    process.env.CANOPY_WEB_MCP_CANONICAL_ORIGINS = `unstoppable-code=${STAGING_WEB}`;
    delete process.env.BETTER_AUTH_URL;
    mockReadDiscordConfig.mockReturnValue(CONFIG);
    mockGetCurrentSessionUser.mockReset();
    mockRouteStore = null;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  function signedIn(): void {
    mockGetCurrentSessionUser.mockResolvedValue({
      ok: true,
      user: { id: 7, externalId: 'user-7' },
    });
  }

  function signedOut(): void {
    mockGetCurrentSessionUser.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 401 }),
    });
  }

  /** Discord's redirect as the gateway forwards it to the pod. */
  function gatewayCallback(query: string): Request {
    return new Request(
      `https://${STAGING_GATEWAY_HOST}/api/v1/discord/link/callback?${query}`,
      {
        headers: {
          host: STAGING_GATEWAY_HOST,
          'x-forwarded-host': 'api.ud-staging.com',
        },
      },
    );
  }

  /** A start the route, on the real clock, still finds unexpired. */
  async function startedNow(store: MemoryStore): Promise<string> {
    const result = await startDiscordLink(
      { userId: 7, remoteId: 'remote-1' },
      { store, config: () => CONFIG, redirectUri: discordLinkRedirectUri },
    );
    if (result === null || !result.ok) throw new Error('not started');
    return new URL(result.authorizeUrl).searchParams.get('state') ?? '';
  }

  function webCallback(location: string): Request {
    const url = new URL(location);
    return new Request(url, { headers: { host: url.host } });
  }

  it('builds the staging and production redirect from the prefix, with the switch off', () => {
    expect(discordLinkRedirectUri()).toBe(
      'https://api.ud-staging.com/agent/v1/discord/link/callback',
    );
    process.env.BACKEND_API_URL_PREFIX = 'https://api.unstoppable.ai/agent';
    process.env.CANOPY_WEB_MCP_CANONICAL_ORIGINS =
      'unstoppable-code=https://app.unstoppable.ai';
    expect(discordLinkRedirectUri()).toBe(
      'https://api.unstoppable.ai/agent/v1/discord/link/callback',
    );
  });

  it('keeps the web-origin redirect when the prefix is unset or invalid', () => {
    delete process.env.BACKEND_API_URL_PREFIX;
    expect(discordLinkRedirectUri()).toBe(
      `${STAGING_WEB}/api/v1/discord/link/callback`,
    );
    process.env.BACKEND_API_URL_PREFIX = 'http://api.ud-staging.com/agent';
    expect(discordLinkRedirectUri()).toBe(
      `${STAGING_WEB}/api/v1/discord/link/callback`,
    );
  });

  it('exchanges the code with the redirect the start sent, even if configuration changes', async () => {
    const store = memoryStore();
    const gateway = 'https://api.ud-staging.com/agent/v1/discord/link/callback';
    const result = await startDiscordLink(
      { userId: 7, remoteId: 'remote-1' },
      {
        store,
        config: () => CONFIG,
        redirectUri: () => gateway,
        now: () => NOW,
      },
    );
    if (result === null || !result.ok) throw new Error('not started');
    const url = new URL(result.authorizeUrl);
    expect(url.searchParams.get('redirect_uri')).toBe(gateway);
    expect(store.attempts[0]?.redirectUri).toBe(gateway);
    const fake = discord();
    const outcome = await completeDiscordLink(
      {
        params: new URLSearchParams({
          state: url.searchParams.get('state') ?? '',
          code: 'auth-code',
        }),
        session: { userId: 7, userExternalId: 'user-7' },
      },
      // The deployment now answers the web-origin redirect.
      callbackDeps(store, fake.fetch),
    );
    expect(outcome).toBe('linked');
    expect(fake.calls[0]?.body).toContain(
      `redirect_uri=${encodeURIComponent(gateway)}`,
    );
    expect(store.commits[0]?.connection.redirectUri).toBe(gateway);
  });

  it('lets Discord’s GET through on the gateway host', () => {
    const response = handleBackendApiRequest(
      new NextRequest(
        `https://${STAGING_GATEWAY_HOST}/api/v1/discord/link/callback?state=s&code=c`,
        {
          headers: {
            host: STAGING_GATEWAY_HOST,
            'x-forwarded-host': 'api.ud-staging.com',
            origin: 'https://discord.com',
            'sec-fetch-site': 'cross-site',
            cookie: 'better-auth.session_token=other',
          },
        },
      ),
    );
    expect(response?.status).not.toBe(403);
    expect(response?.headers.get('x-middleware-next')).toBe('1');
  });

  it('completes on the gateway host without the web session, by handing off to the web origin', async () => {
    const store = memoryStore();
    mockRouteStore = store;
    const state = await startedNow(store);
    const fake = discord();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      fake.fetch(String(input), {
        method: String(init?.method),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === 'string' ? init.body : undefined,
        signal: init?.signal ?? new AbortController().signal,
      }),
    );

    // The gateway host has no session cookie and needs none.
    const hop = await handleDiscordLinkCallback(
      gatewayCallback(
        new URLSearchParams({
          state,
          code: 'auth-code',
          extra: 'x',
        }).toString(),
      ),
    );
    expect(hop.status).toBe(303);
    const location = hop.headers.get('location') ?? '';
    const target = new URL(location);
    expect(target.origin + target.pathname).toBe(
      `${STAGING_WEB}/api/v1/discord/link/callback`,
    );
    expect([...target.searchParams.keys()].sort()).toEqual(['code', 'state']);
    expect(hop.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mockGetCurrentSessionUser).not.toHaveBeenCalled();
    expect(store.attempts[0]?.consumed).toBe(false);

    // The web origin has the session and finishes the link.
    signedIn();
    const done = await handleDiscordLinkCallback(webCallback(location));
    expect(done.status).toBe(303);
    expect(done.headers.get('location')).toBe(
      `${STAGING_WEB}/account/integrations?discord=linked`,
    );
    expect(store.commits).toHaveLength(1);
    expect(fake.calls[0]?.body).toContain(
      `redirect_uri=${encodeURIComponent('https://api.ud-staging.com/agent/v1/discord/link/callback')}`,
    );
  });

  it('sends a signed-out person to the web origin’s login and back, spending nothing', async () => {
    const store = memoryStore();
    mockRouteStore = store;
    const state = await startedNow(store);
    const hop = await handleDiscordLinkCallback(
      gatewayCallback(
        new URLSearchParams({ state, code: 'auth-code' }).toString(),
      ),
    );
    const location = hop.headers.get('location') ?? '';

    signedOut();
    const login = await handleDiscordLinkCallback(webCallback(location));
    expect(login.status).toBe(303);
    const loginUrl = new URL(login.headers.get('location') ?? '');
    expect(loginUrl.origin + loginUrl.pathname).toBe(`${STAGING_WEB}/login`);
    const back = loginUrl.searchParams.get('callbackURL') ?? '';
    expect(new URL(back, STAGING_WEB).toString()).toBe(location);
    expect(store.attempts[0]?.consumed).toBe(false);
  });
});

/*
 * Linear account link (CAN-10227, Bot triggers): the same boundary for a
 * member's Linear user. Connect asks Linear for `read` as the user with a
 * PKCE S256 challenge, through the one callback, for a computer that is the
 * account's and paired; the state is single use and stored only hashed; the
 * callback links only for the account that started it, sends the verifier
 * the challenge was made from, reads who signed in and the workspace, revokes
 * the token at once and commits only ids and the workspace name. A break lets
 * one person's Linear changes start Bots on another account's computer, or
 * keeps a member's Linear token.
 */
describe('Connect Linear (CAN-10227)', () => {
  const LINEAR_CONFIG = {
    clientId: 'linear-client-1',
    clientSecret: 'linear-secret',
  };
  const LINEAR_REDIRECT = 'https://web.test/api/v1/linear/link/callback';
  const ORG = '0b6f3c1e-7a51-4d8e-9a2f-5c8d1e2f3a4b';
  const LINEAR_USER = '5e2d7c40-1b6a-4f3e-8d9c-2a1b3c4d5e6f';

  interface LinearMemoryStore extends LinearLinkStore {
    readonly attempts: (NewChannelLinkAttempt & { consumed: boolean })[];
    readonly commits: ChannelLinkCommit[];
  }

  function linearStore(
    options: { paired?: boolean; commit?: 'ok' | 'linked_elsewhere' } = {},
  ): LinearMemoryStore {
    const attempts: (NewChannelLinkAttempt & { consumed: boolean })[] = [];
    const commits: ChannelLinkCommit[] = [];
    return {
      attempts,
      commits,
      countPendingAttempts: async (userId) =>
        attempts.filter((a) => a.userId === userId && !a.consumed).length,
      createAttempt: async (attempt) => {
        attempts.push({ ...attempt, consumed: false });
      },
      consumeAttempt: async (stateHash, now) => {
        const attempt = attempts.find(
          (a) =>
            a.stateHash === stateHash &&
            !a.consumed &&
            a.expiresAt.getTime() > now.getTime(),
        );
        if (attempt === undefined) return null;
        attempt.consumed = true;
        const consumed: ChannelLinkAttempt = { ...attempt, id: 1 };
        return consumed;
      },
      findComputer: async (userId, lookup) =>
        userId === 7 &&
        ('remoteId' in lookup
          ? lookup.remoteId === 'remote-1'
          : lookup.agentRemoteIdentityId === 41)
          ? {
              agentRemoteIdentityId: 41,
              remoteId: 'remote-1',
              paired: options.paired ?? true,
            }
          : null,
      commitLink: async (commit) => {
        commits.push(commit);
        return options.commit === 'linked_elsewhere'
          ? { ok: false, reason: 'linked_elsewhere' }
          : { ok: true, linkExternalId: 'link-1', superseded: 0 };
      },
    };
  }

  interface LinearCall {
    readonly url: string;
    readonly body: string;
    readonly authorization: string | null;
  }

  function linear(
    scope: unknown = 'read',
    app: unknown = false,
    revokeStatus = 200,
    admin: unknown = false,
  ): {
    readonly calls: LinearCall[];
    readonly fetch: LinearLinkCallbackDeps['fetch'];
  } {
    const calls: LinearCall[] = [];
    return {
      calls,
      fetch: async (url, init) => {
        calls.push({
          url,
          body: typeof init.body === 'string' ? init.body : '',
          authorization: new Headers(init.headers).get('authorization'),
        });
        if (url.endsWith('/oauth/token'))
          return Response.json({
            access_token: 'linear-user-token',
            token_type: 'Bearer',
            scope,
          });
        if (url.endsWith('/graphql'))
          return Response.json({
            data: {
              viewer: {
                id: LINEAR_USER,
                app,
                admin,
                organization: { id: ORG, name: 'Acme' },
              },
            },
          });
        return new Response('', { status: revokeStatus });
      },
    };
  }

  function linearDeps(
    store: LinearLinkStore,
    fetchImpl: LinearLinkCallbackDeps['fetch'],
    gate = true,
  ): LinearLinkCallbackDeps {
    return {
      ...callbackDeps(memoryStore(), async () => new Response('')),
      store,
      config: () => LINEAR_CONFIG,
      redirectUri: () => LINEAR_REDIRECT,
      fetch: fetchImpl,
      gateEnabled: async () => gate,
    };
  }

  async function startedLinear(
    store: LinearMemoryStore,
  ): Promise<{ state: string; challenge: string }> {
    const result = await startLinearLink(
      { userId: 7, remoteId: 'remote-1' },
      {
        store,
        config: () => LINEAR_CONFIG,
        redirectUri: () => LINEAR_REDIRECT,
        now: () => NOW,
      },
    );
    if (result === null || !result.ok) throw new Error('not started');
    const params = new URL(result.authorizeUrl).searchParams;
    return {
      state: params.get('state') ?? '',
      challenge: params.get('code_challenge') ?? '',
    };
  }

  function callback(
    state: string,
    extra: Record<string, string> = { code: 'linear-code' },
  ): URLSearchParams {
    return new URLSearchParams({ state, ...extra });
  }

  const SESSION = { userId: 7, userExternalId: 'user-7' };

  it.each([
    ['rejected revocation', false, 503],
    ['app actor', true, 200],
    ['missing actor classification', null, 200],
  ])('refuses %s without committing a link', async (_name, app, status) => {
    const store = linearStore();
    const started = await startedLinear(store);
    const api = linear('read', app, status);
    expect(
      await completeLinearLink(
        { params: callback(started.state), session: SESSION },
        linearDeps(store, api.fetch),
      ),
    ).toBe('failed');
    expect(store.commits).toHaveLength(0);
    expect(api.calls.at(-1)?.url).toBe('https://api.linear.app/oauth/revoke');
  });

  it('requires the canonical Linear issuer even when the auth URL is configured', () => {
    const previous = process.env;
    try {
      process.env = {
        ...previous,
        CANOPY_WEB_MCP_CANONICAL_ORIGINS: 'canopy=https://other.test',
        BETTER_AUTH_URL: 'https://fallback.test',
      };
      expect(linearLinkRedirectUri()).toBeNull();
      process.env.CANOPY_WEB_MCP_CANONICAL_ORIGINS =
        'unstoppable-code=https://web.test';
      expect(linearLinkRedirectUri()).toBe(LINEAR_REDIRECT);
    } finally {
      process.env = previous;
    }
  });

  it('asks Linear for read as the user, with PKCE, through the one callback, for this computer', async () => {
    const store = linearStore();
    const result = await startLinearLink(
      { userId: 7, remoteId: 'remote-1' },
      {
        store,
        config: () => LINEAR_CONFIG,
        redirectUri: () => LINEAR_REDIRECT,
        now: () => NOW,
      },
    );
    if (result === null || !result.ok) throw new Error('not started');
    const url = new URL(result.authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      'https://linear.app/oauth/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'linear-client-1',
      redirect_uri: LINEAR_REDIRECT,
      response_type: 'code',
      scope: 'read',
      actor: 'user',
      code_challenge_method: 'S256',
    });
    const state = url.searchParams.get('state') ?? '';
    expect(store.attempts[0]).toMatchObject({
      channel: 'linear',
      flow: 'oauth',
      userId: 7,
      agentRemoteIdentityId: 41,
      realm: 'linear-client-1',
      redirectUri: LINEAR_REDIRECT,
      stateHash: createHash('sha256').update(state, 'utf8').digest('hex'),
    });
    expect(JSON.stringify(store.attempts)).not.toContain(state);
    expect(
      await startLinearLink(
        { userId: 7, remoteId: 'remote-other' },
        {
          store,
          config: () => LINEAR_CONFIG,
          redirectUri: () => LINEAR_REDIRECT,
          now: () => NOW,
        },
      ),
    ).toEqual({ ok: false, reason: 'computer_not_paired' });
  });

  it('links the Linear user for the account that started it, keeps only ids, and revokes the token', async () => {
    const store = linearStore();
    const { state, challenge } = await startedLinear(store);
    const api = linear();
    const outcome = await completeLinearLink(
      { params: callback(state), session: SESSION },
      linearDeps(store, api.fetch),
    );
    expect(outcome).toBe('linked');
    const [exchange, viewer, revoke] = api.calls;
    expect(exchange?.url).toBe('https://api.linear.app/oauth/token');
    const sent = new URLSearchParams(exchange?.body);
    expect(sent.get('redirect_uri')).toBe(LINEAR_REDIRECT);
    expect(sent.get('code')).toBe('linear-code');
    // The verifier is the one the challenge was made from.
    expect(
      createHash('sha256')
        .update(sent.get('code_verifier') ?? '', 'utf8')
        .digest('base64url'),
    ).toBe(challenge);
    expect(sent.get('code_verifier')).not.toContain(state);
    expect(viewer?.url).toBe('https://api.linear.app/graphql');
    expect(viewer?.authorization).toBe('Bearer linear-user-token');
    expect(revoke?.url).toBe('https://api.linear.app/oauth/revoke');
    expect(revoke?.authorization).toBe('Bearer linear-user-token');
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0]).toMatchObject({
      channel: 'linear',
      realm: ORG,
      realmName: 'Acme',
      externalUserId: LINEAR_USER,
      userId: 7,
      computer: { agentRemoteIdentityId: 41, remoteId: 'remote-1' },
    });
    expect(JSON.stringify(store.commits)).not.toContain('linear-user-token');
  });

  it('refuses another account’s, a spent, a cancelled, a wider or an unpaired sign-in, and an identity another account holds', async () => {
    // Someone else's start: refused before anything reaches Linear.
    const other = linearStore();
    const otherStart = await startedLinear(other);
    const untouched = linear();
    expect(
      await completeLinearLink(
        {
          params: callback(otherStart.state),
          session: { userId: 8, userExternalId: 'user-8' },
        },
        linearDeps(other, untouched.fetch),
      ),
    ).toBe('wrong_account');
    expect(untouched.calls).toHaveLength(0);

    // Spent: the state works once.
    const spent = linearStore();
    const spentStart = await startedLinear(spent);
    await completeLinearLink(
      { params: callback(spentStart.state), session: SESSION },
      linearDeps(spent, linear().fetch),
    );
    expect(
      await completeLinearLink(
        { params: callback(spentStart.state), session: SESSION },
        linearDeps(spent, linear().fetch),
      ),
    ).toBe('expired');

    const cancelled = linearStore();
    const cancelledStart = await startedLinear(cancelled);
    expect(
      await completeLinearLink(
        {
          params: callback(cancelledStart.state, { error: 'access_denied' }),
          session: SESSION,
        },
        linearDeps(cancelled, linear().fetch),
      ),
    ).toBe('cancelled');

    // A token with more than `read` is still revoked, and links nothing.
    const wider = linearStore();
    const widerStart = await startedLinear(wider);
    const widerApi = linear(['read', 'write']);
    expect(
      await completeLinearLink(
        { params: callback(widerStart.state), session: SESSION },
        linearDeps(wider, widerApi.fetch),
      ),
    ).toBe('failed');
    expect(widerApi.calls.map((call) => call.url)).toEqual([
      'https://api.linear.app/oauth/token',
      'https://api.linear.app/oauth/revoke',
    ]);
    expect(wider.commits).toHaveLength(0);

    const unpaired = linearStore();
    const unpairedStart = await startedLinear(unpaired);
    const unpairedAfter = linearStore({ paired: false });
    unpairedAfter.attempts.push(...unpaired.attempts);
    expect(
      await completeLinearLink(
        { params: callback(unpairedStart.state), session: SESSION },
        linearDeps(unpairedAfter, linear().fetch),
      ),
    ).toBe('failed');
    expect(unpairedAfter.commits).toHaveLength(0);

    const gated = linearStore();
    const gatedStart = await startedLinear(gated);
    expect(
      await completeLinearLink(
        { params: callback(gatedStart.state), session: SESSION },
        linearDeps(gated, linear().fetch, false),
      ),
    ).toBe('unavailable');
    expect(gated.commits).toHaveLength(0);

    // The commit refuses an identity another account holds; nothing moves.
    const held = linearStore({ commit: 'linked_elsewhere' });
    const heldStart = await startedLinear(held);
    expect(
      await completeLinearLink(
        { params: callback(heldStart.state), session: SESSION },
        linearDeps(held, linear().fetch),
      ),
    ).toBe('linked_elsewhere');
  });

  it('reports the workspace and whether Linear called the person its admin once a link commits, and never on a refusal (CAN-10221)', async () => {
    const reported: unknown[] = [];
    const onLinked = (linked: unknown): void => {
      reported.push(linked);
    };
    const store = linearStore();
    const started = await startedLinear(store);
    const api = linear('read', false, 200, true);
    expect(
      await completeLinearLink(
        { params: callback(started.state), session: SESSION },
        { ...linearDeps(store, api.fetch), onLinked },
      ),
    ).toBe('linked');
    expect(api.calls[1]?.body).toContain('admin');
    // Only `true` is an admin.
    const member = linearStore();
    const memberStart = await startedLinear(member);
    await completeLinearLink(
      { params: callback(memberStart.state), session: SESSION },
      {
        ...linearDeps(member, linear('read', false, 200, 'yes').fetch),
        onLinked,
      },
    );
    const held = linearStore({ commit: 'linked_elsewhere' });
    const heldStart = await startedLinear(held);
    await completeLinearLink(
      { params: callback(heldStart.state), session: SESSION },
      { ...linearDeps(held, linear('read', false, 200, true).fetch), onLinked },
    );
    expect(reported).toEqual([
      { organizationId: ORG, viewerAdmin: true },
      { organizationId: ORG, viewerAdmin: false },
    ]);
  });

  it('sends an admin of a workspace without the app on to Linear’s install screen, and everyone else, or a failed start, to Connections (CAN-10221)', async () => {
    const asked: unknown[] = [];
    const start =
      (step: LinearInstallStep | Error) =>
      async (input: unknown): Promise<LinearInstallStep> => {
        asked.push(input);
        if (step instanceof Error) throw step;
        return step;
      };
    const install: LinearInstallStep = {
      kind: 'install',
      authorizeUrl: 'https://linear.app/oauth/authorize?actor=app',
    };
    const admin = { organizationId: ORG, viewerAdmin: true };
    expect(await installAfterLink(7, admin, start(install))).toBe(
      'https://linear.app/oauth/authorize?actor=app',
    );
    expect(asked).toEqual([{ userId: 7, ...admin }]);
    for (const step of [
      { kind: 'installed' },
      { kind: 'ask_admin' },
      { kind: 'too_many_attempts' },
      { kind: 'unavailable' },
    ] as const)
      expect(await installAfterLink(7, admin, start(step))).toBeNull();
    expect(
      await installAfterLink(7, admin, start(new Error('database down'))),
    ).toBeNull();
    // A member who isn't an admin, or no link: no install is started.
    asked.length = 0;
    expect(
      await installAfterLink(
        7,
        { organizationId: ORG, viewerAdmin: false },
        start(install),
      ),
    ).toBeNull();
    expect(await installAfterLink(7, null, start(install))).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe('Bot trigger labels in linked Linear workspaces (CAN-10221)', () => {
  const ORG_A = 'org-a';
  const ORG_B = 'org-b';

  interface Label {
    readonly name: string;
    readonly team: boolean;
  }

  type LabelMode =
    | 'ok'
    | 'refuse'
    | 'lose-reply'
    | 'down'
    | 'rate-limited'
    | 'no-success';

  const GraphqlRequestSchema = z.object({
    query: z.string(),
    variables: z
      .object({
        first: z.number().optional(),
        name: z.string().optional(),
        input: z.object({ name: z.string() }).optional(),
      })
      .optional(),
  });

  interface FakeLinearLabels {
    readonly labels: Map<string, Label[]>;
    readonly creates: string[];
    /** Creates refused because the name was taken. */
    duplicates: number;
    /** Holds this many lookups until they have all arrived, once. */
    barrier: number;
    mode: LabelMode;
    readonly fetch: LinearLabelDeps['fetch'];
  }

  /**
   * Linear's labels per workspace, by the app token that reaches it: names
   * unique case-insensitively across team and workspace labels, as Linear
   * keeps them; the reads production sends ask for workspace labels only. A
   * create can be refused, applied and then lost, answer no success, or be
   * rate-limited the way Linear does (a 400 with `RATELIMITED`).
   */
  function linearLabels(): FakeLinearLabels {
    const labels = new Map<string, Label[]>([
      [ORG_A, []],
      [ORG_B, []],
    ]);
    const creates: string[] = [];
    const waiting: Array<() => void> = [];
    const state: FakeLinearLabels = {
      labels,
      creates,
      duplicates: 0,
      barrier: 0,
      mode: 'ok',
      fetch: async (_url, init) => {
        if (state.mode === 'down') return new Response('', { status: 503 });
        if (state.mode === 'rate-limited')
          return Response.json(
            { errors: [{ extensions: { code: 'RATELIMITED' } }] },
            { status: 400 },
          );
        const org = new Headers(init.headers)
          .get('authorization')
          ?.replace('Bearer token-', '');
        const list = labels.get(org ?? '');
        if (list === undefined) return new Response('', { status: 401 });
        const request = GraphqlRequestSchema.parse(
          JSON.parse(typeof init.body === 'string' ? init.body : '{}'),
        );
        const created = request.variables?.input?.name;
        if (created !== undefined) {
          if (state.mode === 'refuse')
            return Response.json(
              { errors: [{ message: 'Forbidden' }] },
              { status: 400 },
            );
          if (state.mode === 'no-success')
            return Response.json({
              data: { issueLabelCreate: { success: false } },
            });
          if (
            list.some((one) => one.name.toLowerCase() === created.toLowerCase())
          ) {
            state.duplicates += 1;
            return Response.json(
              { errors: [{ message: 'Duplicate' }] },
              { status: 400 },
            );
          }
          list.push({ name: created, team: false });
          creates.push(`${org}:${created}`);
          if (state.mode === 'lose-reply')
            return new Response('', { status: 502 });
          return Response.json({
            data: { issueLabelCreate: { success: true } },
          });
        }
        const lookup = request.variables?.name?.toLowerCase();
        if (lookup !== undefined && state.barrier > 0) {
          const arrived = new Promise<void>((resolve) => waiting.push(resolve));
          if (waiting.length >= state.barrier) {
            state.barrier = 0;
            for (const release of waiting.splice(0)) release();
          }
          await arrived;
        }
        if (lookup !== undefined)
          return Response.json({
            data: {
              issueLabels: {
                nodes: list
                  .filter(
                    (one) => !one.team && one.name.toLowerCase() === lookup,
                  )
                  .map((_, id) => ({ id })),
              },
            },
          });
        return Response.json({
          data: {
            issueLabels: {
              nodes: list
                .filter((one) => !one.team)
                .map(({ name }) => ({ name })),
            },
          },
        });
      },
    };
    return state;
  }

  function labelDeps(
    linear: FakeLinearLabels,
    options: {
      workspaces?: readonly string[];
      tokenThrows?: boolean;
      creates?: LinearLabelDeps['creates'];
    } = {},
  ): LinearLabelDeps {
    return {
      linkedWorkspaces: async () => options.workspaces ?? [ORG_A],
      token: async (organizationId) => {
        if (options.tokenThrows === true) throw new Error('refresh failed');
        return organizationId === 'org-uninstalled'
          ? null
          : {
              accessToken: `token-${organizationId}`,
              appUserId: 'app-user',
              scopes: ['read', 'write'],
            };
      },
      fetch: linear.fetch,
      creates: options.creates ?? {
        canCreate: () => true,
        recordCreate: () => undefined,
      },
    };
  }

  it('creates a missing default label once, as the app, and converges when two ensures race or a reply is lost', async () => {
    const linear = linearLabels();
    const deps = labelDeps(linear, {
      workspaces: [ORG_A, ORG_B, 'org-uninstalled'],
    });
    // Two at once, both seeing it missing in the first workspace: Linear's
    // name uniqueness refuses the second create, and the lookup after it
    // finds the first one's label.
    linear.barrier = 2;
    expect(
      await Promise.all([
        ensureLinearTriggerLabel(7, 'bot:design-review', deps),
        ensureLinearTriggerLabel(7, 'bot:design-review', deps),
      ]),
    ).toEqual([{ ok: true }, { ok: true }]);
    expect(linear.creates).toEqual([
      'org-a:bot:design-review',
      'org-b:bot:design-review',
    ]);
    expect(linear.duplicates).toBeGreaterThanOrEqual(1);
    // A workspace label of that name in any case is enough.
    linear.labels.get(ORG_A)?.push({ name: 'BOT:QA', team: false });
    expect(
      await ensureLinearTriggerLabel(7, 'bot:qa', labelDeps(linear)),
    ).toEqual({ ok: true });
    expect(linear.creates).toHaveLength(2);
    // A team's label is never looked at (the app sees private teams the
    // member can't); Linear refusing the clashing create answers refused.
    linear.labels.get(ORG_A)?.push({ name: 'bot:team-only', team: true });
    expect(
      await ensureLinearTriggerLabel(7, 'bot:team-only', labelDeps(linear)),
    ).toEqual({ ok: false, reason: 'refused' });
    // A create applied with its reply lost: the label being there decides.
    linear.mode = 'lose-reply';
    expect(
      await ensureLinearTriggerLabel(7, 'bot:lost', labelDeps(linear)),
    ).toEqual({
      ok: true,
    });
  });

  it('answers refused, unreachable, not connected and too many as closed reasons, and creates no more than the cap', async () => {
    const linear = linearLabels();
    linear.mode = 'refuse';
    expect(
      await ensureLinearTriggerLabel(7, 'bot:x', labelDeps(linear)),
    ).toEqual({
      ok: false,
      reason: 'refused',
    });
    linear.mode = 'down';
    expect(
      await ensureLinearTriggerLabel(7, 'bot:x', labelDeps(linear)),
    ).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    // Linear's rate limit is a 400 with RATELIMITED: try later, not refused.
    linear.mode = 'rate-limited';
    expect(
      await ensureLinearTriggerLabel(7, 'bot:x', labelDeps(linear)),
    ).toEqual({ ok: false, reason: 'unreachable' });
    // A create Linear answers without success made no label.
    linear.mode = 'no-success';
    expect(
      await ensureLinearTriggerLabel(7, 'bot:x', labelDeps(linear)),
    ).toEqual({ ok: false, reason: 'refused' });
    linear.mode = 'ok';
    expect(
      await ensureLinearTriggerLabel(
        7,
        'bot:x',
        labelDeps(linear, { tokenThrows: true }),
      ),
    ).toEqual({ ok: false, reason: 'unreachable' });
    expect(
      await ensureLinearTriggerLabel(
        7,
        'bot:x',
        labelDeps(linear, { workspaces: ['org-uninstalled'] }),
      ),
    ).toEqual({ ok: false, reason: 'not_connected' });
    expect(
      await ensureLinearTriggerLabel(
        7,
        'bot:x',
        labelDeps(linear, {
          workspaces: [],
        }),
      ),
    ).toEqual({ ok: false, reason: 'not_connected' });
    // The daily cap counts labels created per account and workspace; a
    // lookup that finds the label, or a create Linear refused, never counts.
    let now = 0;
    const creates = createLinearLabelCreateCap(() => now);
    const capped = labelDeps(linear, { creates });
    linear.mode = 'refuse';
    for (let index = 0; index < LINEAR_LABEL_CREATES_PER_DAY + 5; index += 1)
      await ensureLinearTriggerLabel(7, 'bot:refused', capped);
    linear.mode = 'ok';
    for (let index = 0; index < LINEAR_LABEL_CREATES_PER_DAY; index += 1)
      expect(
        await ensureLinearTriggerLabel(7, `bot:n${index}`, capped),
      ).toEqual({
        ok: true,
      });
    expect(await ensureLinearTriggerLabel(7, 'bot:n0', capped)).toEqual({
      ok: true,
    });
    expect(await ensureLinearTriggerLabel(7, 'bot:over', capped)).toEqual({
      ok: false,
      reason: 'too_many_requests',
    });
    expect(
      await ensureLinearTriggerLabel(8, 'bot:other-account', capped),
    ).toEqual({
      ok: true,
    });
    now += 24 * 60 * 60_000;
    expect(await ensureLinearTriggerLabel(7, 'bot:over', capped)).toEqual({
      ok: true,
    });
    // The per-minute backstop on every label call.
    const allowed = createLinearLabelRateLimit(() => 0);
    const answers = Array.from({ length: 31 }, () => allowed(7));
    expect(answers.filter(Boolean)).toHaveLength(30);
    expect(allowed(8)).toBe(true);
  });

  it('lists workspace label names a Bot label can have, from every installed linked workspace, once each and sorted; never a team label', async () => {
    const linear = linearLabels();
    linear.labels
      .get(ORG_A)
      ?.push(
        { name: 'needs-design-review', team: true },
        { name: 'bot:design-review', team: false },
        { name: 'x'.repeat(81), team: false },
      );
    linear.labels
      .get(ORG_B)
      ?.push(
        { name: 'bot:design-review', team: false },
        { name: 'Bug', team: false },
      );
    expect(
      await listLinearTriggerLabels(
        7,
        labelDeps(linear, { workspaces: [ORG_B, ORG_A, 'org-uninstalled'] }),
      ),
    ).toEqual({ labels: ['bot:design-review', 'Bug'] });
    linear.mode = 'down';
    expect(await listLinearTriggerLabels(7, labelDeps(linear))).toEqual({
      labels: [],
    });
  });

  it('holds ensure to a Bot default label and the link read to additive fields', () => {
    for (const name of ['bot:design-review', 'bot:a', 'bot:qa-2'])
      expect(
        accountLinearLabelEnsureInputSchema.safeParse({ name }).success,
      ).toBe(true);
    for (const name of [
      'design',
      'bot:',
      'bot:-x',
      'bot:Design',
      'bot:a b',
      'bot:x-',
    ])
      expect(
        accountLinearLabelEnsureInputSchema.safeParse({ name }).success,
      ).toBe(false);
    // An older web's read, without the new fields, still parses.
    expect(
      accountLinearLinksSchema.safeParse({
        available: true,
        unavailableReason: null,
        links: [
          {
            linkId: 'link-1',
            workspaceName: 'Acme',
            computer: { remoteId: 'remote-1', name: 'Mac' },
            status: 'active',
            attentionReason: null,
            linkedAt: '2026-12-15T12:00:00.000Z',
          },
        ],
      }).success,
    ).toBe(true);
  });
});

describe('A Bot’s answer posted back to Linear by the app (CAN-10221)', () => {
  const ISSUE = 'b1c2d3e4-1111-4222-8333-444455556666';
  const ORG = 'org-a';
  const MEMBER = 'member-1';
  const KEY = 'linear:comment:c1';

  const ReplyGraphqlSchema = z.object({
    query: z.string(),
    variables: z.object({
      id: z.string().optional(),
      issueId: z.string().optional(),
      input: z
        .object({ id: z.string(), issueId: z.string(), body: z.string() })
        .optional(),
    }),
  });

  type ReplyMode =
    | 'ok'
    | 'refuse'
    | 'lose-reply'
    | 'down'
    | 'rate-limited'
    | 'refuse-all';

  interface FakeComment {
    readonly issueId: string;
    readonly body: string;
    readonly userId: string;
  }

  interface FakeLinearComments {
    readonly comments: Map<string, FakeComment>;
    /** Creates Linear refused because the id was taken. */
    duplicates: number;
    mode: ReplyMode;
    readonly fetch: LinearReplyDeps['fetch'];
  }

  /**
   * Linear's comments by id: a second create with a taken id is refused, as
   * Linear refuses it; an issue's comment list filtered by an unknown id is
   * empty. A create can be refused (the app can't see the issue), applied
   * with its answer lost, not answered at all, or rate-limited as Linear does
   * (a 400 with RATELIMITED); `refuse-all` also refuses the read.
   */
  function linearComments(): FakeLinearComments {
    const comments = new Map<string, FakeComment>();
    const state: FakeLinearComments = {
      comments,
      duplicates: 0,
      mode: 'ok',
      fetch: async (_url, init) => {
        if (state.mode === 'down') return new Response('', { status: 503 });
        if (state.mode === 'rate-limited')
          return Response.json(
            { errors: [{ extensions: { code: 'RATELIMITED' } }] },
            { status: 400 },
          );
        const request = ReplyGraphqlSchema.parse(
          JSON.parse(typeof init.body === 'string' ? init.body : '{}'),
        );
        const input = request.variables.input;
        if (input !== undefined) {
          if (state.mode === 'refuse' || state.mode === 'refuse-all')
            return Response.json(
              { errors: [{ message: 'Entity not found' }] },
              { status: 400 },
            );
          if (comments.has(input.id)) {
            state.duplicates += 1;
            return Response.json(
              { errors: [{ message: 'Comment already exists' }] },
              { status: 400 },
            );
          }
          comments.set(input.id, {
            issueId: input.issueId,
            body: input.body,
            userId: 'app-user',
          });
          if (state.mode === 'lose-reply')
            return new Response('', { status: 502 });
          return Response.json({ data: { commentCreate: { success: true } } });
        }
        if (state.mode === 'refuse-all')
          return Response.json(
            { errors: [{ message: 'Entity not found' }] },
            { status: 400 },
          );
        // An issue the app can't see (a private team's) or a deleted one:
        // Linear refuses `issue(id:)` itself, and the workspace's comment
        // list holds nothing of it.
        if (state.mode === 'refuse' && request.query.includes('issue(id:'))
          return Response.json(
            { errors: [{ message: 'Entity not found' }] },
            { status: 400 },
          );
        const id = request.variables.id ?? '';
        const found = comments.get(id);
        return Response.json({
          data: {
            comments: {
              nodes:
                found === undefined ||
                found.issueId !== request.variables.issueId
                  ? []
                  : [{ id, user: { id: found.userId } }],
            },
          },
        });
      },
    };
    return state;
  }

  const DELIVERED: LinearReplyRow = {
    source: 'linear',
    state: 'delivered',
    realm: ORG,
    externalUserId: MEMBER,
    itemKey: `linear:issue:${ISSUE}`,
  };

  function replyDeps(
    linear: FakeLinearComments,
    options: {
      rows?: Map<string, LinearReplyRow>;
      linked?: boolean;
      installed?: boolean | 'throws';
    } = {},
  ): LinearReplyDeps {
    const rows = options.rows ?? new Map([[`7/${KEY}`, DELIVERED]]);
    return {
      findRow: async (userId, dedupeKey) =>
        rows.get(`${userId}/${dedupeKey}`) ?? null,
      hasActiveLink: async (_userId, realm, externalUserId) =>
        (options.linked ?? true) && realm === ORG && externalUserId === MEMBER,
      token: async () => {
        if (options.installed === 'throws') throw new Error('refresh failed');
        return options.installed === false
          ? null
          : {
              accessToken: 'app-token',
              appUserId: 'app-user',
              scopes: ['read', 'write'],
            };
      },
      fetch: linear.fetch,
    };
  }

  const TEXT =
    'Design Review replied:\n\n> Looks good. cc @design-review, see https://linear.app/acme/profiles/sam';

  it('posts one comment by the app on the event’s issue, ever, with handles broken', async () => {
    const linear = linearComments();
    const deps = replyDeps(linear);
    expect(await postLinearReply(7, { dedupeKey: KEY, text: TEXT }, deps)).toBe(
      'posted',
    );
    const id = linearReplyCommentId(7, KEY);
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect([...linear.comments.keys()]).toEqual([id]);
    expect(linear.comments.get(id)).toEqual({
      issueId: ISSUE,
      body: 'Design Review replied:\n\n> Looks good. cc @\u2060design-review, see `https://linear.app/acme/profiles/sam`',
      userId: 'app-user',
    });
    // A resend after a lost answer, or another window: Linear refuses the
    // taken id, and reading it back finds the comment.
    expect(
      await postLinearReply(7, { dedupeKey: KEY, text: 'Another text' }, deps),
    ).toBe('posted');
    expect(linear.duplicates).toBe(1);
    expect(linear.comments.size).toBe(1);
    // Another account's comment for the same key has its own id.
    expect(linearReplyCommentId(8, KEY)).not.toBe(id);
  });

  it('settles a lost create by reading it back, and tells a refusal from no answer', async () => {
    const lost = linearComments();
    lost.mode = 'lose-reply';
    expect(
      await postLinearReply(7, { dedupeKey: KEY, text: TEXT }, replyDeps(lost)),
    ).toBe('posted');
    expect(lost.comments.size).toBe(1);
    // The app can't see the issue (a private team's), or it was deleted:
    // final, never resent.
    const refused = linearComments();
    refused.mode = 'refuse';
    expect(
      await postLinearReply(
        7,
        { dedupeKey: KEY, text: TEXT },
        replyDeps(refused),
      ),
    ).toBe('not_postable');
    const down = linearComments();
    down.mode = 'down';
    expect(
      await postLinearReply(7, { dedupeKey: KEY, text: TEXT }, replyDeps(down)),
    ).toBe('unreachable');
    expect(
      await postLinearReply(
        7,
        { dedupeKey: KEY, text: TEXT },
        replyDeps(linearComments(), { installed: 'throws' }),
      ),
    ).toBe('unreachable');
    // Linear's rate limit is a 400 with RATELIMITED: send again later.
    const limited = linearComments();
    limited.mode = 'rate-limited';
    expect(
      await postLinearReply(
        7,
        { dedupeKey: KEY, text: TEXT },
        replyDeps(limited),
      ),
    ).toBe('unreachable');
    // A refused create whose issue can't be read either (a token gone
    // meanwhile) is no proof the comment can't be posted: send again.
    const unreadable = linearComments();
    unreadable.mode = 'refuse-all';
    expect(
      await postLinearReply(
        7,
        { dedupeKey: KEY, text: TEXT },
        replyDeps(unreadable),
      ),
    ).toBe('unreachable');
    // Someone else's comment holding the id is never taken for the app's.
    const squatted = linearComments();
    squatted.comments.set(linearReplyCommentId(7, KEY), {
      issueId: ISSUE,
      body: 'Not the Bot',
      userId: 'someone',
    });
    expect(
      await postLinearReply(
        7,
        { dedupeKey: KEY, text: TEXT },
        replyDeps(squatted),
      ),
    ).toBe('not_postable');
  });

  it('answers only for this account’s delivered Linear event, while its link and the app hold', async () => {
    const linear = linearComments();
    const send = (deps: LinearReplyDeps, userId = 7): Promise<string> =>
      postLinearReply(userId, { dedupeKey: KEY, text: TEXT }, deps);
    const only = (row: Partial<LinearReplyRow>): Map<string, LinearReplyRow> =>
      new Map([[`7/${KEY}`, { ...DELIVERED, ...row }]]);
    // Another account's key, a queued or dropped row, a GitHub row and a
    // row that names no issue post nothing.
    expect(await send(replyDeps(linear), 8)).toBe('not_found');
    expect(
      await send(replyDeps(linear, { rows: only({ state: 'queued' }) })),
    ).toBe('not_found');
    expect(
      await send(replyDeps(linear, { rows: only({ state: 'dropped' }) })),
    ).toBe('not_found');
    expect(
      await send(replyDeps(linear, { rows: only({ source: 'github' }) })),
    ).toBe('not_found');
    expect(
      await send(
        replyDeps(linear, { rows: only({ itemKey: 'linear:issue:' }) }),
      ),
    ).toBe('not_found');
    expect(await send(replyDeps(linear, { linked: false }))).toBe('not_linked');
    expect(await send(replyDeps(linear, { installed: false }))).toBe(
      'not_installed',
    );
    expect(linear.comments.size).toBe(0);
    // The request is held to its shape: no issue, workspace or Bot in it.
    for (const body of [
      { schemaVersion: 1, dedupeKey: KEY, text: TEXT, issueId: ISSUE },
      { schemaVersion: 1, dedupeKey: KEY, text: '' },
      { schemaVersion: 1, dedupeKey: KEY, text: 'x'.repeat(10_001) },
      { dedupeKey: KEY, text: TEXT },
    ])
      expect(BotTriggerReplyRequestSchema.safeParse(body).success).toBe(false);
    // The per-minute backstop.
    const allowed = createLinearReplyRateLimit(() => 0);
    expect(
      Array.from({ length: 31 }, () => allowed(7)).filter(Boolean),
    ).toHaveLength(30);
    expect(allowed(8)).toBe(true);
  });
});
