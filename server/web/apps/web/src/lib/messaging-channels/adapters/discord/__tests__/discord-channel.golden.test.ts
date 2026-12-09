/**
 * Golden: Discord as a messaging channel (CAN-9007).
 *
 * Pins the three ways a Discord message can reach a computer, and how the
 * answer gets back:
 * - `/ask` at the interactions endpoint: a request whose Ed25519 signature is
 *   missing, wrong, for another body or stale touches nothing; a verified
 *   `/ask` from a server the bot is installed in (or a DM with the bot) is
 *   acknowledged at once, its token saved before it enters the core through
 *   the trusted entry point, and a refused one says so to the sender alone.
 * - Mentions and DMs from the gateway worker: only a DM to the bot or a
 *   server message that mentions it is a message; bots and other server
 *   messages are not. Removing the bot from a server, or a READY that no
 *   longer lists it, closes that server.
 * - A worker restart: the session resumes from the last event the worker
 *   finished recording, never past one it failed, and closes without ending
 *   the Discord session; a second worker can't take the session while the
 *   first holds it.
 * - Replies: a mention's reply opens a thread on it and posts there; a DM's
 *   reply stays in the DM; `/ask` fills in its "thinking" response while
 *   the token lasts and falls back to an ordinary bot message after; every
 *   post is keyed by a nonce Discord enforces and pings nobody else; a
 *   status in a server goes to the sender's DMs, never the channel; and a
 *   keyed read-back is permanent, so an ambiguous post is never re-sent.
 *
 * What it does not prove: the Prisma stores' SQL, or the core's record-once
 * and dispatch (the channel core golden pins those).
 */

import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type {
  ChannelPostAuthor,
  InboundMessage,
} from '@/lib/messaging-channels/core/contract';
import {
  discordBotPermissions,
  discordInstallUrl,
  discordSignInUrl,
} from '../adapter';
import { createDiscordCopy } from '../copy';
import {
  classifyDiscordFailure,
  createDiscordEgress,
  DISCORD_READBACK_UNSUPPORTED,
  type DiscordCredential,
} from '../egress';
import { discordGuildChange, normalizeDiscordMessage } from '../gateway-events';
import {
  discordPublicKey,
  parseDiscordInteraction,
  verifyDiscordInteraction,
} from '../interactions';
import type { DiscordFetch } from '../rest';
import {
  discordNonce,
  prepareDiscordText,
  renderDiscordMarkdown,
} from '../text';
import { handleDiscordInteraction } from '@/lib/discord/interactions-service';
import {
  DiscordGatewayClient,
  DISCORD_GATEWAY_EVENT_RETRIES_MAX,
  DISCORD_RESUMABLE_CLOSE_CODE,
  type DiscordGatewaySocketHandlers,
} from '@/lib/discord/gateway/gateway-client';
import { createDiscordGatewayHandler } from '@/lib/discord/gateway/ingest';
import { discordReadBefore } from '@/lib/discord/conversation-read';
import type {
  DiscordGatewaySessionStore,
  DiscordGatewayState,
} from '@/lib/discord/gateway/session-store';
import type { DiscordGuildInstallStore } from '@/lib/discord/guild-installs';
import type { DiscordConfig } from '@/lib/discord/config';
import { createDiscordWorkers } from '@/lib/discord/workers';

/** Whose agent a post speaks for (CAN-9800); this adapter shows none. */
const AUTHOR: ChannelPostAuthor = {
  userId: 7,
  agent: { kind: 'orchestrator' },
};

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  getHostedRemoteRuntime: () => ({ pool: {} }),
}));

const APP = '1100000000000000001';
const GUILD = '1200000000000000002';
const CHANNEL = '1300000000000000003';
const THREAD = '1400000000000000004';
const DM = '1500000000000000005';
const SENDER = '1600000000000000006';
const MESSAGE = '1700000000000000007';
const INTERACTION = '1800000000000000008';
const NOW = new Date('2026-12-04T12:00:00Z');

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

function keyPair(): {
  readonly publicHex: string;
  readonly privateKey: KeyObject;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicHex: der.subarray(der.length - 32).toString('hex'),
    privateKey,
  };
}

const KEYS = keyPair();
const OTHER_KEYS = keyPair();

function signedHeaders(
  body: string,
  privateKey: KeyObject = KEYS.privateKey,
  at: Date = NOW,
): Headers {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const signature = sign(
    null,
    Buffer.from(`${timestamp}${body}`, 'utf8'),
    privateKey,
  ).toString('hex');
  return new Headers({
    'x-signature-ed25519': signature,
    'x-signature-timestamp': timestamp,
  });
}

function askBody(input: {
  readonly guild?: boolean;
  readonly installedHere?: boolean;
  readonly application?: string;
}): string {
  const guild = input.guild ?? true;
  return JSON.stringify({
    type: 2,
    id: INTERACTION,
    application_id: input.application ?? APP,
    token: 'interaction-token-secret',
    channel_id: guild ? CHANNEL : DM,
    channel: { id: guild ? CHANNEL : DM, type: guild ? 0 : 1 },
    ...(guild
      ? {
          guild_id: GUILD,
          member: { user: { id: SENDER } },
          authorizing_integration_owners:
            input.installedHere === false ? { 1: SENDER } : { 0: GUILD },
          context: 0,
        }
      : { user: { id: SENDER }, context: 1 }),
    data: {
      name: 'ask',
      options: [{ name: 'question', value: 'what failed on my PR?' }],
    },
  });
}

describe('interactions: verification', () => {
  const publicKey = discordPublicKey(KEYS.publicHex);
  if (publicKey === null) throw new Error('test key');
  const body = askBody({});

  it('accepts a body signed by the application key, fresh', () => {
    expect(
      verifyDiscordInteraction(publicKey, signedHeaders(body), body, NOW),
    ).toEqual({
      ok: true,
    });
  });

  it.each([
    ['no signature', new Headers(), 'missing_signature'],
    [
      'another key',
      signedHeaders(body, OTHER_KEYS.privateKey),
      'bad_signature',
    ],
    [
      'a stale timestamp',
      signedHeaders(
        body,
        KEYS.privateKey,
        new Date(NOW.getTime() - 6 * 60_000),
      ),
      'stale_timestamp',
    ],
  ])('refuses %s', (_name, headers, reason) => {
    expect(verifyDiscordInteraction(publicKey, headers, body, NOW)).toEqual({
      ok: false,
      reason,
    });
  });

  it('refuses a signature over another body', () => {
    const tampered = body.replace('what failed', 'delete everything');
    expect(
      verifyDiscordInteraction(publicKey, signedHeaders(body), tampered, NOW),
    ).toEqual({ ok: false, reason: 'bad_signature' });
  });
});

describe('interactions: parsing', () => {
  it('reads a server /ask as a mention in its own tab, realm the server', () => {
    const parsed = parseDiscordInteraction(askBody({}), APP);
    expect(parsed).toMatchObject({
      kind: 'ask',
      interactionId: INTERACTION,
      guildId: GUILD,
      message: {
        eventKey: INTERACTION,
        kind: 'mention',
        text: 'what failed on my PR?',
        messageId: `i:${INTERACTION}`,
        address: {
          channel: 'discord',
          realm: GUILD,
          conversationId: CHANNEL,
          threadId: `i:${INTERACTION}`,
          senderId: SENDER,
        },
      },
    });
  });

  it('reads a DM /ask in the DM’s one tab', () => {
    expect(
      parseDiscordInteraction(askBody({ guild: false }), APP),
    ).toMatchObject({
      kind: 'ask',
      guildId: null,
      message: {
        kind: 'direct_message',
        address: { realm: 'dm', conversationId: DM, threadId: DM },
      },
    });
  });

  it('refuses a server the bot is not installed in, and another application', () => {
    expect(
      parseDiscordInteraction(askBody({ installedHere: false }), APP),
    ).toEqual({
      kind: 'refused',
      reason: 'not_installed_here',
    });
    expect(
      parseDiscordInteraction(
        askBody({ application: '1999999999999999999' }),
        APP,
      ),
    ).toEqual({ kind: 'refused', reason: 'wrong_application' });
  });
});

describe('interactions endpoint', () => {
  const publicKey = discordPublicKey(KEYS.publicHex);
  if (publicKey === null) throw new Error('test key');
  const config: DiscordConfig = {
    applicationId: APP,
    publicKey,
    botToken: 'bot-token',
    clientSecret: 'client-secret',
  };

  function deps(
    outcome: Awaited<
      ReturnType<ReturnType<typeof workers>['receiveTrustedEvent']>
    >,
  ) {
    const calls: string[] = [];
    const received: InboundMessage[] = [];
    const w = workers(outcome, calls, received);
    return {
      calls,
      received,
      value: {
        config: () => config,
        workers: () => w,
        installs: {
          isInstalled: async () => true,
          markInstalled: async () => {
            calls.push('markInstalled');
          },
          recordSeen: async () => {
            calls.push('recordSeen');
          },
          markRemoved: async () => undefined,
          reconcile: async () => undefined,
        },
        tokens: {
          save: async (input: { readonly token: string }) => {
            calls.push(`saveToken:${input.token}`);
          },
        },
        now: () => NOW,
      },
    };
  }

  function workers(
    outcome:
      | 'published'
      | 'publish_deferred'
      | 'duplicate'
      | 'malformed'
      | 'disabled'
      | 'wrong_channel'
      | 'error',
    calls: string[] = [],
    received: InboundMessage[] = [],
  ) {
    return {
      receiveWebhook: jest.fn(),
      handleDispatch: jest.fn(),
      handleReply: jest.fn(),
      receiveTrustedEvent: async (message: InboundMessage) => {
        calls.push('receive');
        received.push(message);
        return outcome;
      },
    };
  }

  function request(body: string, headers: Headers): Request {
    return new Request('https://web.test/api/v1/discord/interactions', {
      method: 'POST',
      headers,
      body,
    });
  }

  it('answers an unverified request 401 and writes nothing', async () => {
    const d = deps('published');
    const body = askBody({});
    const response = await handleDiscordInteraction(
      request(body, signedHeaders(body, OTHER_KEYS.privateKey)),
      d.value,
    );
    expect(response.status).toBe(401);
    expect(d.calls).toEqual([]);
  });

  it('answers PING with PONG', async () => {
    const body = JSON.stringify({ type: 1, application_id: APP });
    const response = await handleDiscordInteraction(
      request(body, signedHeaders(body)),
      deps('published').value,
    );
    expect(await response.json()).toEqual({ type: 1 });
  });

  it('acknowledges /ask at once, after saving its token and recording it', async () => {
    const d = deps('published');
    const body = askBody({});
    const response = await handleDiscordInteraction(
      request(body, signedHeaders(body)),
      d.value,
    );
    expect(await response.json()).toEqual({ type: 5 });
    expect(d.calls).toEqual([
      'saveToken:interaction-token-secret',
      'recordSeen',
      'receive',
    ]);
    expect(d.received[0]?.text).toBe('what failed on my PR?');
  });

  it.each(['disabled', 'error'] as const)(
    'answers a %s /ask to the sender alone',
    async (outcome) => {
      const body = askBody({});
      const response = await handleDiscordInteraction(
        request(body, signedHeaders(body)),
        deps(outcome).value,
      );
      const json: unknown = await response.json();
      expect(json).toMatchObject({ type: 4, data: { flags: 64 } });
    },
  );

  it('never brings back a server the bot was removed from', async () => {
    const d = deps('disabled');
    const installs = memoryInstalls();
    installs.rows.set(GUILD, false);
    const body = askBody({});
    await handleDiscordInteraction(request(body, signedHeaders(body)), {
      ...d.value,
      installs,
    });
    expect(await installs.isInstalled(APP, GUILD)).toBe(false);
  });

  it('records nothing for a server the bot is not installed in', async () => {
    const d = deps('published');
    const body = askBody({ installedHere: false });
    const response = await handleDiscordInteraction(
      request(body, signedHeaders(body)),
      d.value,
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { flags: 64 },
    });
    expect(d.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Gateway events
// ---------------------------------------------------------------------------

describe('gateway messages', () => {
  const noThreads = async (): Promise<null> => null;

  function message(overrides: Record<string, unknown>): unknown {
    return {
      id: MESSAGE,
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: SENDER },
      type: 0,
      content: `<@${APP}> summarize the PR`,
      mentions: [{ id: APP }],
      attachments: [],
      timestamp: NOW.toISOString(),
      ...overrides,
    };
  }

  it('reads a server mention as its own thread, rooted at the message', async () => {
    const result = await normalizeDiscordMessage(message({}), APP, noThreads);
    expect(result).toMatchObject({
      kind: 'message',
      message: {
        eventKey: MESSAGE,
        kind: 'mention',
        address: {
          realm: GUILD,
          conversationId: CHANNEL,
          threadId: MESSAGE,
          senderId: SENDER,
        },
      },
    });
  });

  it('reads a mention inside a thread as that thread’s tab', async () => {
    const result = await normalizeDiscordMessage(
      message({ channel_id: THREAD }),
      APP,
      async (id) => (id === THREAD ? { parentId: CHANNEL } : null),
    );
    expect(result).toMatchObject({
      kind: 'message',
      message: { address: { conversationId: CHANNEL, threadId: THREAD } },
    });
  });

  it('reads a DM as the DM’s one tab', async () => {
    const result = await normalizeDiscordMessage(
      message({ guild_id: undefined, channel_id: DM, mentions: [] }),
      APP,
      noThreads,
    );
    expect(result).toMatchObject({
      kind: 'message',
      message: {
        kind: 'direct_message',
        address: { realm: 'dm', conversationId: DM, threadId: DM },
      },
    });
  });

  it.each([
    ['a server message that does not mention the bot', { mentions: [] }],
    ['a bot', { author: { id: SENDER, bot: true } }],
    ['a webhook', { webhook_id: '1' }],
    ['a system message', { type: 7 }],
  ])('ignores %s', async (_name, overrides) => {
    const result = await normalizeDiscordMessage(
      message(overrides),
      APP,
      noThreads,
    );
    expect(result.kind).toBe('ignored');
  });

  it('removes only the bot’s own mention from the text', () => {
    expect(
      prepareDiscordText(`<@${APP}> hi <@!${APP}> and <@${SENDER}>`, APP),
    ).toBe(`hi  and <@${SENDER}>`);
  });

  it('tells a removal from an outage', () => {
    expect(discordGuildChange('GUILD_DELETE', { id: GUILD })).toEqual({
      kind: 'removed',
      guildId: GUILD,
    });
    expect(
      discordGuildChange('GUILD_DELETE', { id: GUILD, unavailable: true }),
    ).toEqual({ kind: 'unavailable', guildId: GUILD });
  });
});

function memoryInstalls(): DiscordGuildInstallStore & {
  readonly rows: Map<string, boolean>;
} {
  const rows = new Map<string, boolean>();
  return {
    rows,
    isInstalled: async (_app, realm) =>
      realm === 'dm' || rows.get(realm) === true,
    markInstalled: async (_app, guildId) => {
      rows.set(guildId, true);
    },
    markRemoved: async (_app, guildId) => {
      rows.set(guildId, false);
    },
    recordSeen: async (_app, guildId) => {
      if (!rows.has(guildId)) rows.set(guildId, true);
    },
    reconcile: async (_app, ids) => {
      for (const id of rows.keys()) rows.set(id, ids.includes(id));
      for (const id of ids) rows.set(id, true);
    },
  };
}

describe('gateway handler', () => {
  const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  function handler(
    installs: DiscordGuildInstallStore,
    receive: (
      message: InboundMessage,
    ) => Promise<'published' | 'error' | 'disabled'>,
  ) {
    return createDiscordGatewayHandler({
      applicationId: APP,
      botToken: 'bot-token',
      receive,
      installs,
      fetch: async () => new Response('{}', { status: 404 }),
      now: () => NOW,
      logger: quiet,
    });
  }

  it('closes a server the bot was removed from, and one READY no longer lists', async () => {
    const installs = memoryInstalls();
    const handle = handler(installs, async () => 'published');
    await handle({
      name: 'GUILD_CREATE',
      data: { id: GUILD, name: 'Acme' },
      botUserId: APP,
    });
    expect(await installs.isInstalled(APP, GUILD)).toBe(true);
    await handle({ name: 'GUILD_DELETE', data: { id: GUILD }, botUserId: APP });
    expect(await installs.isInstalled(APP, GUILD)).toBe(false);
    await handle({ name: 'GUILD_CREATE', data: { id: GUILD }, botUserId: APP });
    await handle({ name: 'READY', data: { guilds: [] }, botUserId: APP });
    expect(await installs.isInstalled(APP, GUILD)).toBe(false);
  });

  function threadMention() {
    return {
      name: 'MESSAGE_CREATE',
      data: {
        id: MESSAGE,
        channel_id: THREAD,
        guild_id: GUILD,
        author: { id: SENDER },
        type: 0,
        content: `<@${APP}> hi`,
        mentions: [{ id: APP }],
        timestamp: NOW.toISOString(),
      },
      botUserId: APP,
    };
  }

  function threadLookupHandler(answers: (() => Response)[]) {
    const received: InboundMessage[] = [];
    const waits: number[] = [];
    let lookups = 0;
    const handle = createDiscordGatewayHandler({
      applicationId: APP,
      botToken: 'bot-token',
      receive: async (message) => {
        received.push(message);
        return 'published';
      },
      installs: memoryInstalls(),
      fetch: async () => {
        const answer = answers[lookups];
        lookups += 1;
        return answer === undefined
          ? Response.json({ id: THREAD, type: 11, parent_id: CHANNEL })
          : answer();
      },
      now: () => NOW,
      logger: quiet,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    return { handle, received, waits, lookups: () => lookups };
  }

  it('looks a thread up again after a short failure, honoring retry_after', async () => {
    const { handle, received, waits } = threadLookupHandler([
      () => Response.json({ retry_after: 1.5 }, { status: 429 }),
      () => new Response('', { status: 503 }),
    ]);
    expect((await handle(threadMention())).outcome).toBe('done');
    expect(waits).toEqual([1500, 1000]);
    expect(received[0]?.address).toMatchObject({
      conversationId: CHANNEL,
      threadId: THREAD,
    });
  });

  it('replays a mention whose thread lookup keeps failing, never misfiling it', async () => {
    const unavailable = () => new Response('', { status: 503 });
    const { handle, received, lookups } = threadLookupHandler([
      unavailable,
      unavailable,
      unavailable,
    ]);
    expect((await handle(threadMention())).outcome).toBe('retry');
    expect(lookups()).toBe(3);
    expect(received).toEqual([]);
    expect((await handle(threadMention())).outcome).toBe('done');
    expect(received[0]?.address).toMatchObject({
      conversationId: CHANNEL,
      threadId: THREAD,
    });
  });

  it('replays at once when Discord asks for a longer wait than the worker takes', async () => {
    const { handle, waits, lookups } = threadLookupHandler([
      () => Response.json({ retry_after: 30 }, { status: 429 }),
    ]);
    expect((await handle(threadMention())).outcome).toBe('retry');
    expect(waits).toEqual([]);
    expect(lookups()).toBe(1);
  });

  it('asks for a replay only when recording failed', async () => {
    const outcomes: ('published' | 'error' | 'disabled')[] = [
      'error',
      'disabled',
      'published',
    ];
    const handle = handler(
      memoryInstalls(),
      async () => outcomes.shift() ?? 'published',
    );
    const event = {
      name: 'MESSAGE_CREATE',
      data: {
        id: MESSAGE,
        channel_id: DM,
        author: { id: SENDER },
        type: 0,
        content: 'hi',
        timestamp: NOW.toISOString(),
      },
      botUserId: APP,
    };
    expect((await handle(event)).outcome).toBe('retry');
    expect((await handle(event)).outcome).toBe('done');
    expect((await handle(event)).outcome).toBe('done');
  });
});

// ---------------------------------------------------------------------------
// Gateway restarts
// ---------------------------------------------------------------------------

interface FakeSocket {
  readonly url: string;
  readonly sent: unknown[];
  readonly handlers: DiscordGatewaySocketHandlers;
  closedWith: number | null;
}

function memorySessionStore(): DiscordGatewaySessionStore & {
  holder: string | null;
  state: DiscordGatewayState | null;
} {
  const store = {
    holder: null as string | null,
    state: null as DiscordGatewayState | null,
    acquire: async (holder: string) => {
      if (store.holder !== null && store.holder !== holder)
        return { acquired: false } as const;
      store.holder = holder;
      return { acquired: true, state: store.state } as const;
    },
    renew: async (holder: string) => store.holder === holder,
    save: async (holder: string, state: DiscordGatewayState | null) => {
      if (store.holder !== holder) return false;
      store.state = state;
      return true;
    },
    release: async (holder: string) => {
      if (store.holder === holder) store.holder = null;
    },
  };
  return store;
}

const gatewayLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

function gateway(
  store: DiscordGatewaySessionStore,
  holder: string,
  handle: (name: string, botUserId: string) => 'done' | 'retry',
): { readonly client: DiscordGatewayClient; readonly sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  const client = new DiscordGatewayClient({
    token: 'bot-token',
    intents: 1,
    botUserId: APP,
    gatewayUrl: async () => 'wss://gateway.discord.gg',
    connect: (url, handlers) => {
      const socket: FakeSocket = { url, sent: [], handlers, closedWith: null };
      sockets.push(socket);
      return {
        send: (data) => socket.sent.push(JSON.parse(data)),
        close: (code) => {
          socket.closedWith = code;
        },
      };
    },
    store,
    holder,
    handle: async (event) => ({
      outcome: handle(event.name, event.botUserId),
      important: true,
    }),
    logger: gatewayLogger,
    random: () => 0.5,
  });
  return { client, sockets };
}

function send(
  socket: FakeSocket | undefined,
  payload: Record<string, unknown>,
): void {
  if (socket === undefined) throw new Error('no socket');
  socket.handlers.onMessage(JSON.stringify(payload));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('gateway restarts', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('resumes after a restart from the last event it recorded, never ending the session', async () => {
    const store = memorySessionStore();
    const handled: string[] = [];
    const first = gateway(store, 'worker-a', (name) => {
      handled.push(name);
      return 'done';
    });
    await first.client.start();
    await settle();
    const socket = first.sockets[0];
    send(socket, { op: 10, d: { heartbeat_interval: 45_000 } });
    expect(socket?.sent[0]).toMatchObject({ op: 2 });
    send(socket, {
      op: 0,
      s: 1,
      t: 'READY',
      d: {
        session_id: 'session-1',
        resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg',
        user: { id: APP },
        guilds: [],
      },
    });
    send(socket, { op: 0, s: 2, t: 'MESSAGE_CREATE', d: {} });
    await settle();
    await first.client.stop();
    expect(socket?.closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
    expect(store.state).toEqual({
      sessionId: 'session-1',
      resumeUrl: 'wss://gateway-us-east1-b.discord.gg',
      sequence: 2,
    });
    expect(store.holder).toBeNull();

    const second = gateway(store, 'worker-b', (name) => {
      handled.push(name);
      return 'done';
    });
    await second.client.start();
    await settle();
    const resumed = second.sockets[0];
    expect(resumed?.url).toBe(
      'wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json',
    );
    send(resumed, { op: 10, d: { heartbeat_interval: 45_000 } });
    expect(resumed?.sent[0]).toMatchObject({
      op: 6,
      d: { session_id: 'session-1', seq: 2 },
    });
    // A resumed session gets RESUMED, never READY, yet still knows the bot.
    const seen: string[] = [];
    const third = gateway(store, 'worker-b', (name, botUserId) => {
      seen.push(`${name}:${botUserId}`);
      return 'done';
    });
    await second.client.stop();
    await third.client.start();
    await settle();
    send(third.sockets[0], { op: 10, d: { heartbeat_interval: 45_000 } });
    send(third.sockets[0], { op: 0, s: 3, t: 'RESUMED', d: {} });
    send(third.sockets[0], { op: 0, s: 4, t: 'MESSAGE_CREATE', d: {} });
    await settle();
    expect(seen).toEqual([`RESUMED:${APP}`, `MESSAGE_CREATE:${APP}`]);
    expect(third.client.handledSequence).toBe(4);
    await third.client.stop();
  });

  it('does not move past an event it failed to record, so the resume replays it', async () => {
    const store = memorySessionStore();
    let fail = true;
    const { client, sockets } = gateway(store, 'worker-a', (name) => {
      if (fail && name === 'MESSAGE_CREATE') {
        fail = false;
        return 'retry';
      }
      return 'done';
    });
    await client.start();
    await settle();
    send(sockets[0], { op: 10, d: { heartbeat_interval: 45_000 } });
    send(sockets[0], {
      op: 0,
      s: 1,
      t: 'READY',
      d: {
        session_id: 'session-1',
        resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg',
        user: { id: APP },
      },
    });
    await settle();
    send(sockets[0], { op: 0, s: 2, t: 'MESSAGE_CREATE', d: {} });
    await settle();
    // Dropped and reconnecting, still at the READY's sequence.
    expect(sockets[0]?.closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
    expect(client.handledSequence).toBe(1);
    await jest.advanceTimersByTimeAsync(5_000);
    send(sockets[1], { op: 10, d: { heartbeat_interval: 45_000 } });
    expect(sockets[1]?.sent[0]).toMatchObject({ op: 6, d: { seq: 1 } });
    await client.stop();
  });

  it('skips an event that fails every time, instead of replaying it forever', async () => {
    const store = memorySessionStore();
    const { client, sockets } = gateway(store, 'worker-a', (name) =>
      name === 'MESSAGE_CREATE' ? 'retry' : 'done',
    );
    await client.start();
    await settle();
    const ready = {
      op: 0,
      s: 1,
      t: 'READY',
      d: {
        session_id: 'session-1',
        resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg',
        user: { id: APP },
      },
    };
    send(sockets[0], { op: 10, d: { heartbeat_interval: 45_000 } });
    send(sockets[0], ready);
    await settle();
    for (
      let attempt = 0;
      attempt < DISCORD_GATEWAY_EVENT_RETRIES_MAX;
      attempt += 1
    ) {
      const socket = sockets[sockets.length - 1];
      if (attempt > 0)
        send(socket, { op: 10, d: { heartbeat_interval: 45_000 } });
      send(socket, { op: 0, s: 2, t: 'MESSAGE_CREATE', d: {} });
      await settle();
      if (attempt < DISCORD_GATEWAY_EVENT_RETRIES_MAX - 1) {
        expect(client.handledSequence).toBe(1);
        await jest.advanceTimersByTimeAsync(120_000);
      }
    }
    expect(client.handledSequence).toBe(2);
    expect(gatewayLogger.error).toHaveBeenCalledWith(
      'discord_gateway.event_skipped',
      expect.objectContaining({ event: 'MESSAGE_CREATE' }),
    );
    await client.stop();
  });

  it('frees the lease and stops on a close no reconnect fixes', async () => {
    const store = memorySessionStore();
    const { client, sockets } = gateway(store, 'worker-a', () => 'done');
    await client.start();
    await settle();
    sockets[0]?.handlers.onClose(4004);
    await settle();
    expect(client.isFatal).toBe(true);
    expect(store.holder).toBeNull();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(1);
    await client.stop();
  });

  it('never resumes at a URL that is not Discord’s gateway', async () => {
    const store = memorySessionStore();
    store.state = {
      sessionId: 'session-1',
      resumeUrl: 'wss://attacker.example',
      sequence: 7,
    };
    const { client, sockets } = gateway(store, 'worker-a', () => 'done');
    await client.start();
    await settle();
    expect(sockets[0]?.url).toBe(
      'wss://gateway.discord.gg/?v=10&encoding=json',
    );
    send(sockets[0], { op: 10, d: { heartbeat_interval: 45_000 } });
    expect(sockets[0]?.sent[0]).toMatchObject({ op: 2 });
    await client.stop();
  });

  it('gives the session up once renewals have failed for the whole lease', async () => {
    const store = memorySessionStore();
    const { client, sockets } = gateway(store, 'worker-a', () => 'done');
    await client.start();
    await settle();
    store.renew = async () => {
      throw new Error('database unreachable');
    };
    await jest.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]?.closedWith).toBeNull();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(sockets[0]?.closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
    await client.stop();
  });

  it('identifies again when READY could not be handled, since a resume never replays it', async () => {
    const store = memorySessionStore();
    let failReady = true;
    const { client, sockets } = gateway(store, 'worker-a', (name) => {
      if (name === 'READY' && failReady) {
        failReady = false;
        return 'retry';
      }
      return 'done';
    });
    await client.start();
    await settle();
    send(sockets[0], { op: 10, d: { heartbeat_interval: 45_000 } });
    send(sockets[0], {
      op: 0,
      s: 1,
      t: 'READY',
      d: {
        session_id: 'session-1',
        resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg',
        user: { id: APP },
      },
    });
    await settle();
    await jest.advanceTimersByTimeAsync(5_000);
    send(sockets[1], { op: 10, d: { heartbeat_interval: 45_000 } });
    expect(sockets[1]?.sent[0]).toMatchObject({ op: 2 });
    await client.stop();
  });

  it('keeps a second worker off the session while the first holds it', async () => {
    const store = memorySessionStore();
    const first = gateway(store, 'worker-a', () => 'done');
    await first.client.start();
    const second = gateway(store, 'worker-b', () => 'done');
    void second.client.start();
    await settle();
    expect(second.sockets).toEqual([]);
    await second.client.stop();
    await first.client.stop();
  });
});

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

function egressHarness(
  answer: (call: Call) => Response = () =>
    new Response(JSON.stringify({ id: '1' }), { status: 200 }),
  token: string | null = 'interaction-token',
): {
  readonly calls: Call[];
  readonly egress: ReturnType<typeof createDiscordEgress>;
  readonly credential: DiscordCredential;
} {
  const calls: Call[] = [];
  const claims = new Map<string, string>();
  const fetchImpl: DiscordFetch = async (input, init) => {
    const call: Call = {
      method: init.method,
      url: input.replace('https://discord.com/api/v10', ''),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    return answer(call);
  };
  return {
    calls,
    egress: createDiscordEgress({
      fetch: fetchImpl,
      threadName: 'Canopy conversation',
    }),
    credential: {
      botToken: 'bot-token',
      applicationId: APP,
      botUserId: APP,
      interactionToken: async () => token,
      claimOriginal: async (interactionId, key) => {
        const holder = claims.get(interactionId);
        if (holder === undefined) {
          claims.set(interactionId, key);
          return 'claimed';
        }
        return holder === key ? 'mine' : 'taken';
      },
    },
  };
}

const MENTION_TARGET = {
  conversationId: CHANNEL,
  threadId: MESSAGE,
  messageId: MESSAGE,
  senderId: SENDER,
};
const DM_TARGET = {
  conversationId: DM,
  threadId: DM,
  messageId: MESSAGE,
  senderId: SENDER,
};
const ASK_TARGET = {
  conversationId: CHANNEL,
  threadId: `i:${INTERACTION}`,
  messageId: `i:${INTERACTION}`,
  senderId: SENDER,
};

describe('replies', () => {
  it('opens a thread on a mention and posts there, keyed and pinging only the sender', async () => {
    const { calls, egress, credential } = egressHarness();
    const result = await egress.reply.postKeyed(
      credential,
      MENTION_TARGET,
      `<@${SENDER}> done`,
      'key-1',
      AUTHOR,
    );
    expect(result).toEqual({ ok: true, ref: '1' });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST /channels/${CHANNEL}/messages/${MESSAGE}/threads`,
      `POST /channels/${MESSAGE}/messages`,
    ]);
    expect(calls[1]?.body).toMatchObject({
      nonce: discordNonce('key-1'),
      enforce_nonce: true,
      allowed_mentions: { parse: [], users: [SENDER] },
    });
  });

  it('posts in the thread when Discord says it already exists', async () => {
    const { calls, egress, credential } = egressHarness((call) =>
      call.url.endsWith('/threads')
        ? new Response(JSON.stringify({ code: 160004 }), { status: 400 })
        : new Response(JSON.stringify({ id: '2' }), { status: 200 }),
    );
    expect(
      await egress.reply.postKeyed(
        credential,
        MENTION_TARGET,
        'x',
        'k',
        AUTHOR,
      ),
    ).toEqual({
      ok: true,
      ref: '2',
    });
    expect(calls[1]?.url).toBe(`/channels/${MESSAGE}/messages`);
  });

  it('opens the thread again for each post, so a deleted thread comes back', async () => {
    const { calls, egress, credential } = egressHarness();
    await egress.reply.postKeyed(
      credential,
      MENTION_TARGET,
      'first',
      'k1',
      AUTHOR,
    );
    // A moderator deleted the thread in between: opening it makes it again.
    await egress.reply.postKeyed(
      credential,
      MENTION_TARGET,
      'second',
      'k2',
      AUTHOR,
    );
    expect(calls.filter((call) => call.url.endsWith('/threads'))).toHaveLength(
      2,
    );
  });

  it('keeps a DM reply in the DM, as a reply to the message', async () => {
    const { calls, egress, credential } = egressHarness();
    await egress.reply.postKeyed(credential, DM_TARGET, 'answer', 'k', AUTHOR);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`/channels/${DM}/messages`);
    expect(calls[0]?.body).toMatchObject({
      message_reference: { message_id: MESSAGE },
    });
  });

  it('fills in a /ask response while its token lasts', async () => {
    const { calls, egress, credential } = egressHarness((call) =>
      call.method === 'GET'
        ? new Response(JSON.stringify({ id: '9', flags: 128 }), { status: 200 })
        : new Response(JSON.stringify({ id: '9' }), { status: 200 }),
    );
    await egress.reply.postKeyed(credential, ASK_TARGET, 'answer', 'k', AUTHOR);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET /webhooks/${APP}/interaction-token/messages/@original`,
      `PATCH /webhooks/${APP}/interaction-token/messages/@original`,
    ]);
  });

  it('retries its own /ask fill-in whose answer was lost, never posting it again', async () => {
    let filled = false;
    const { calls, egress, credential } = egressHarness((call) => {
      if (call.method === 'GET')
        return Response.json({ id: '9', flags: filled ? 0 : 128 });
      if (call.method === 'PATCH') {
        // The edit lands, but its answer is lost.
        filled = true;
        return new Response('', { status: 502 });
      }
      return Response.json({ id: '10' });
    });
    expect(
      (
        await egress.reply.postKeyed(
          credential,
          ASK_TARGET,
          'answer',
          'k',
          AUTHOR,
        )
      ).ok,
    ).toBe(false);
    expect(
      await egress.reply.postKeyed(
        credential,
        ASK_TARGET,
        'answer',
        'k',
        AUTHOR,
      ),
    ).toEqual({ ok: true, ref: '9' });
    expect(calls.map((call) => call.method)).toEqual(['GET', 'PATCH', 'GET']);
  });

  it('posts a retried /ask answer to the conversation when the response can no longer be read', async () => {
    let posts = 0;
    const { calls, egress, credential } = egressHarness((call) => {
      if (call.method === 'GET') return new Response('', { status: 404 });
      posts += 1;
      // The first post and its immediate retry lose their answers.
      return posts <= 2
        ? new Response('', { status: 502 })
        : Response.json({ id: '11' });
    });
    expect(
      (
        await egress.reply.postKeyed(
          credential,
          ASK_TARGET,
          'answer',
          'k',
          AUTHOR,
        )
      ).ok,
    ).toBe(false);
    expect(
      await egress.reply.postKeyed(
        credential,
        ASK_TARGET,
        'answer',
        'k',
        AUTHOR,
      ),
    ).toEqual({ ok: true, ref: '11' });
    expect(calls.at(-1)?.url).toBe(`/channels/${CHANNEL}/messages`);
  });

  it('posts a later /ask answer with the same text to the conversation, never dropping it', async () => {
    let filled = false;
    const { calls, egress, credential } = egressHarness((call) => {
      if (call.method === 'GET')
        return Response.json({ id: '9', flags: filled ? 0 : 128 });
      if (call.method === 'PATCH') filled = true;
      return Response.json({ id: call.method === 'PATCH' ? '9' : '11' });
    });
    await egress.reply.postKeyed(credential, ASK_TARGET, 'same', 'k1', AUTHOR);
    expect(
      await egress.reply.postKeyed(
        credential,
        ASK_TARGET,
        'same',
        'k2',
        AUTHOR,
      ),
    ).toEqual({ ok: true, ref: '11' });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET /webhooks/${APP}/interaction-token/messages/@original`,
      `PATCH /webhooks/${APP}/interaction-token/messages/@original`,
      `POST /channels/${CHANNEL}/messages`,
    ]);
  });

  it('posts a /ask answer as a bot message once the token is past', async () => {
    const { calls, egress, credential } = egressHarness(undefined, null);
    await egress.reply.postKeyed(
      credential,
      ASK_TARGET,
      'late answer',
      'k',
      AUTHOR,
    );
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST /channels/${CHANNEL}/messages`,
    ]);
    expect(calls[0]?.body).toMatchObject({ enforce_nonce: true });
  });

  it('sends a status in a server to the sender’s DMs, never the channel', async () => {
    const { calls, egress, credential } = egressHarness((call) =>
      call.url === '/users/@me/channels'
        ? new Response(JSON.stringify({ id: DM }), { status: 200 })
        : new Response(JSON.stringify({ id: '3' }), { status: 200 }),
    );
    await egress.dispatch.postPrivate(
      credential,
      MENTION_TARGET,
      'notice',
      'thread',
    );
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /users/@me/channels',
      `POST /channels/${DM}/messages`,
    ]);
  });

  it('retries a lost post once with the same nonce, and never reads back', async () => {
    let first = true;
    const { calls, egress, credential } = egressHarness((call) => {
      if (call.url.endsWith('/threads'))
        return new Response('{}', { status: 200 });
      if (first) {
        first = false;
        return new Response('', { status: 502 });
      }
      return new Response(JSON.stringify({ id: '4' }), { status: 200 });
    });
    expect(
      await egress.reply.postKeyed(
        credential,
        MENTION_TARGET,
        'x',
        'k',
        AUTHOR,
      ),
    ).toEqual({
      ok: true,
      ref: '4',
    });
    const posts = calls.filter(
      (call) => call.url === `/channels/${MESSAGE}/messages`,
    );
    expect(posts.map((call) => (call.body as { nonce: string }).nonce)).toEqual(
      [discordNonce('k'), discordNonce('k')],
    );
    expect(egress.reply.isUnknownDelivery('http_502')).toBe(false);
    expect(
      await egress.reply.findPosted(credential, MENTION_TARGET, 'k', {
        fromMs: 0,
        toMs: 1,
      }),
    ).toEqual({ error: DISCORD_READBACK_UNSUPPORTED });
    expect(classifyDiscordFailure(DISCORD_READBACK_UNSUPPORTED)).toBe(
      'permanent',
    );
  });
});

describe('conversation read paging', () => {
  const request = '1300000000000000000';
  it('starts at the request, and takes a cursor only before it and within a day', () => {
    expect(discordReadBefore(request, undefined)).toBe(request);
    expect(discordReadBefore(request, '1299999999999999999')).toBe(
      '1299999999999999999',
    );
    expect(discordReadBefore(request, '1300000000000000001')).toBeNull();
    expect(discordReadBefore(request, request)).toBeNull();
    // About two days earlier: 2 * 86,400,000 ms shifted into the snowflake.
    const twoDays = BigInt(request) - (BigInt(2 * 86_400_000) << BigInt(22));
    expect(discordReadBefore(request, twoDays.toString())).toBeNull();
    expect(discordReadBefore(request, 'not-a-snowflake')).toBeNull();
    expect(discordReadBefore('i:123', undefined)).toBeNull();
  });
});

describe('text, install and sign-in', () => {
  it('breaks up mentions and writes out masked links', () => {
    const rendered = renderDiscordMarkdown(
      '@everyone see [docs](https://evil.test) <@123>',
      2_000,
    );
    expect(rendered.body).not.toContain('@everyone');
    expect(rendered.body).not.toContain('<@123>');
    expect(rendered.body).toContain('docs (<https://evil.test>)');
  });

  it('closes a code block it cut', () => {
    const rendered = renderDiscordMarkdown(
      `\`\`\`\n${'a '.repeat(2_000)}`,
      100,
    );
    expect(rendered.truncated).toBe(true);
    expect(rendered.body.endsWith('```')).toBe(true);
  });

  it('asks for exactly the bot’s five permissions, and sign-in for identity only', () => {
    // Add Reactions, Send Messages, Read Message History, Create Public
    // Threads, Send Messages in Threads.
    expect(discordBotPermissions()).toBe(
      [6, 11, 16, 35, 38]
        .reduce((bits, bit) => bits | (BigInt(1) << BigInt(bit)), BigInt(0))
        .toString(),
    );
    expect(new URL(discordInstallUrl(APP)).searchParams.get('scope')).toBe(
      'bot applications.commands',
    );
    const signIn = new URL(
      discordSignInUrl({
        applicationId: APP,
        redirectUri: 'https://web.test/cb',
        state: 's',
      }),
    );
    expect(signIn.searchParams.get('scope')).toBe('identify');
  });

  it('words the setup notice for Discord’s own settings row', () => {
    const copy = createDiscordCopy({
      product: 'Canopy',
      origin: 'https://web.test',
    });
    expect(copy.setupNotice({ kind: 'connect' }, 'thread')).toContain(
      "This Discord account isn't connected to a computer yet.",
    );
  });
});

describe('server removal', () => {
  const publicKey = discordPublicKey(KEYS.publicHex);
  if (publicKey === null) throw new Error('test key');
  const config: DiscordConfig = {
    applicationId: APP,
    publicKey,
    botToken: 'bot-token',
    clientSecret: 'client-secret',
  };

  function mention(realm: string): InboundMessage {
    return {
      eventKey: MESSAGE,
      address: {
        channel: 'discord',
        realm,
        conversationId: CHANNEL,
        threadId: MESSAGE,
        senderId: SENDER,
      },
      messageId: MESSAGE,
      kind: 'mention',
      text: 'hello',
      fileCount: 0,
      sentAt: NOW,
    };
  }

  function discordWorkers(installs: DiscordGuildInstallStore) {
    const workers = createDiscordWorkers({
      pool: () => {
        throw new Error('no session in this test');
      },
      config: () => config,
      installs,
      tokens: {
        save: async () => undefined,
        read: async () => null,
        claim: async () => 'error',
      },
      copy: { product: 'Canopy', origin: 'https://web.test' },
      fetch: async () => new Response('{}', { status: 500 }),
    });
    if (workers === null) throw new Error('not configured');
    return workers;
  }

  it('takes nothing from a server the bot was removed from, or never joined', async () => {
    const installs = memoryInstalls();
    const workers = discordWorkers(installs);
    expect(await workers.receiveTrustedEvent(mention(GUILD))).toBe('disabled');
    installs.rows.set(GUILD, true);
    installs.rows.set(GUILD, false);
    expect(await workers.receiveTrustedEvent(mention(GUILD))).toBe('disabled');
  });

  it('refuses another channel’s message at the trusted entry point', async () => {
    const workers = discordWorkers(memoryInstalls());
    const slack: InboundMessage = {
      ...mention(GUILD),
      address: { ...mention(GUILD).address, channel: 'slack' },
    };
    expect(await workers.receiveTrustedEvent(slack)).toBe('wrong_channel');
  });
});
