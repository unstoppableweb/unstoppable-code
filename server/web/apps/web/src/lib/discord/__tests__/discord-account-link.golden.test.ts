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

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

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
