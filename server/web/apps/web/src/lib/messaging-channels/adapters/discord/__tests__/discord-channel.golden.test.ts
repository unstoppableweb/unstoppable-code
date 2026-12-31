import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import { discordReadBefore } from '@/lib/discord/conversation-read';
import {
  DiscordGatewayClient,
  DISCORD_GATEWAY_EVENT_RETRIES_MAX,
  DISCORD_RESUMABLE_CLOSE_CODE,
  type DiscordGatewaySocketHandlers,
} from '@/lib/discord/gateway/gateway-client';
import { createDiscordGatewayHandler } from '@/lib/discord/gateway/ingest';
import type {
  DiscordGatewaySessionStore,
  DiscordGatewayState,
} from '@/lib/discord/gateway/session-store';
import type { DiscordGuildInstallStore } from '@/lib/discord/guild-installs';
import {
  handleDiscordInteraction,
  type DiscordInteractionDeps,
} from '@/lib/discord/interactions-service';
import { createDiscordWorkers } from '@/lib/discord/workers';
import {
  discordBotPermissions,
  discordInstallUrl,
  discordSignInUrl,
} from '../adapter';
import { createDiscordEgress, type DiscordCredential } from '../egress';
import { discordPublicKey } from '../interactions';
import {
  discordNonce,
  prepareDiscordText,
  renderDiscordMarkdown,
} from '../text';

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
const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

const KEYS = generateKeyPairSync('ed25519');
const publicKey = discordPublicKey(
  KEYS.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex'),
);
if (publicKey === null) throw new Error('test key');
const config = {
  applicationId: APP,
  publicKey,
  botToken: 'bot-token',
  clientSecret: 'client-secret',
};

function memoryInstalls(): DiscordGuildInstallStore {
  const rows = new Map<string, boolean>();
  return {
    isInstalled: async (_app, realm) =>
      realm === 'dm' || rows.get(realm) === true,
    markInstalled: async (_app, guildId) => void rows.set(guildId, true),
    markRemoved: async (_app, guildId) => void rows.set(guildId, false),
    recordSeen: async (_app, guildId) => {
      if (!rows.has(guildId)) rows.set(guildId, true);
    },
    reconcile: async (_app, ids) => {
      for (const id of [...rows.keys(), ...ids]) rows.set(id, ids.includes(id));
    },
  };
}

function realWorkers(installs: DiscordGuildInstallStore) {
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

describe('/ask', () => {
  type Workers = NonNullable<ReturnType<DiscordInteractionDeps['workers']>>;
  type Outcome = Awaited<ReturnType<Workers['receiveTrustedEvent']>>;

  const body = (over: object = {}) =>
    JSON.stringify({
      type: 2,
      id: INTERACTION,
      application_id: APP,
      token: 'interaction-token',
      channel_id: CHANNEL,
      channel: { id: CHANNEL, type: 0 },
      guild_id: GUILD,
      member: { user: { id: SENDER } },
      authorizing_integration_owners: { 0: GUILD },
      context: 0,
      data: {
        name: 'ask',
        options: [{ name: 'question', value: 'what failed on my PR?' }],
      },
      ...over,
    });
  const signed = (text: string, key: KeyObject = KEYS.privateKey, at = NOW) => {
    const timestamp = String(at.getTime() / 1000);
    return {
      'x-signature-ed25519': sign(
        null,
        Buffer.from(`${timestamp}${text}`),
        key,
      ).toString('hex'),
      'x-signature-timestamp': timestamp,
    };
  };

  async function send(
    text: string,
    headers: HeadersInit = signed(text),
    answer: Outcome | Workers = 'published',
    installs = memoryInstalls(),
  ) {
    const recorded: string[] = [];
    const received: InboundMessage[] = [];
    const response = await handleDiscordInteraction(
      new Request('https://web.test/api/v1/discord/interactions', {
        method: 'POST',
        headers,
        body: text,
      }),
      {
        config: () => config,
        workers: () =>
          typeof answer !== 'string'
            ? answer
            : {
                receiveWebhook: jest.fn(),
                handleDispatch: jest.fn(),
                handleReply: jest.fn(),
                receiveTrustedEvent: async (message) => {
                  recorded.push('message');
                  received.push(message);
                  return answer;
                },
              },
        installs: {
          ...installs,
          recordSeen: async (...seen) => {
            recorded.push('server');
            await installs.recordSeen(...seen);
          },
        },
        tokens: {
          save: async ({ token }) => void recorded.push(token),
        },
        now: () => NOW,
      },
    );
    return {
      status: response.status,
      answer: response.status === 200 ? await response.json() : null,
      recorded,
      received,
    };
  }

  it.each<[string, HeadersInit]>([
    ['no signature', {}],
    [
      'another key’s signature',
      signed(body(), generateKeyPairSync('ed25519').privateKey),
    ],
    [
      'a stale signature',
      signed(body(), KEYS.privateKey, new Date(NOW.getTime() - 6 * 60_000)),
    ],
    ['a signature over other words', signed(body({ data: {} }))],
  ])(
    'refuses a request with %s, and records nothing',
    async (_name, headers) => {
      expect(await send(body(), headers)).toMatchObject({
        status: 401,
        recorded: [],
      });
    },
  );

  it('answers Discord’s ping', async () => {
    const ping = JSON.stringify({ type: 1, application_id: APP });
    expect((await send(ping)).answer).toEqual({ type: 1 });
  });

  it.each([
    [
      'in a server, as a mention in its own tab',
      {},
      ['interaction-token', 'server', 'message'],
      {
        kind: 'mention',
        address: {
          channel: 'discord',
          realm: GUILD,
          conversationId: CHANNEL,
          threadId: `i:${INTERACTION}`,
          senderId: SENDER,
        },
      },
    ],
    [
      'in a DM, in the DM’s one tab',
      {
        guild_id: undefined,
        member: undefined,
        channel_id: DM,
        channel: { id: DM, type: 1 },
        user: { id: SENDER },
        context: 1,
      },
      ['interaction-token', 'message'],
      {
        kind: 'direct_message',
        address: { realm: 'dm', conversationId: DM, threadId: DM },
      },
    ],
  ])('takes a question asked %s', async (_name, over, recorded, message) => {
    expect(await send(body(over))).toMatchObject({
      answer: { type: 5 },
      recorded,
      received: [
        {
          eventKey: INTERACTION,
          messageId: `i:${INTERACTION}`,
          text: 'what failed on my PR?',
          ...message,
        },
      ],
    });
  });

  it.each<[string, object, Outcome, number]>([
    ['requests are off', {}, 'disabled', 3],
    ['recording fails', {}, 'error', 3],
    [
      'the bot is not installed in the server',
      { authorizing_integration_owners: { 1: SENDER } },
      'published',
      0,
    ],
    [
      'it names another application',
      { application_id: '1999999999999999999' },
      'published',
      0,
    ],
  ])(
    'tells only the sender when %s',
    async (_name, over, outcome, recorded) => {
      const text = body(over);
      const result = await send(text, signed(text), outcome);
      expect(result.answer).toMatchObject({ type: 4, data: { flags: 64 } });
      expect(result.recorded).toHaveLength(recorded);
    },
  );

  it('never brings back a server the bot was removed from', async () => {
    const installs = memoryInstalls();
    await installs.markRemoved(APP, GUILD, NOW);
    const text = body();
    expect(
      (await send(text, signed(text), realWorkers(installs), installs)).answer,
    ).toMatchObject({ type: 4 });
    expect(await installs.isInstalled(APP, GUILD)).toBe(false);
  });
});

describe('messages from the gateway', () => {
  function gatewayHandler(
    lookups: (() => Response)[] = [],
    outcomes: ('published' | 'error' | 'disabled')[] = [],
  ) {
    const received: InboundMessage[] = [];
    const waits: number[] = [];
    const installs = memoryInstalls();
    const handle = createDiscordGatewayHandler({
      applicationId: APP,
      botToken: 'bot-token',
      receive: async (message) => {
        received.push(message);
        return outcomes.shift() ?? 'published';
      },
      installs,
      fetch: async (url) =>
        lookups.shift()?.() ??
        (url.endsWith(THREAD)
          ? Response.json({ id: THREAD, type: 11, parent_id: CHANNEL })
          : new Response('{}', { status: 404 })),
      now: () => NOW,
      logger: quiet,
      sleep: async (ms) => void waits.push(ms),
    });
    return {
      received,
      waits,
      installs,
      event: (name: string, data: object) =>
        handle({ name, data, botUserId: APP }),
      message: async (over: object = {}) =>
        (
          await handle({
            name: 'MESSAGE_CREATE',
            data: {
              id: MESSAGE,
              channel_id: CHANNEL,
              guild_id: GUILD,
              author: { id: SENDER },
              type: 0,
              content: `<@${APP}> hi`,
              mentions: [{ id: APP }],
              attachments: [],
              timestamp: NOW.toISOString(),
              ...over,
            },
            botUserId: APP,
          })
        ).outcome,
    };
  }
  const inThread = { conversationId: CHANNEL, threadId: THREAD };

  it.each([
    [
      'a server mention in its own thread',
      {},
      'mention',
      { realm: GUILD, conversationId: CHANNEL, threadId: MESSAGE },
    ],
    [
      'a mention inside a thread in that thread’s tab',
      { channel_id: THREAD },
      'mention',
      { realm: GUILD, ...inThread },
    ],
    [
      'a DM in the DM’s one tab',
      { guild_id: undefined, channel_id: DM, mentions: [] },
      'direct_message',
      { realm: 'dm', conversationId: DM, threadId: DM },
    ],
  ])('files %s', async (_name, over, kind, at) => {
    const h = gatewayHandler();
    expect(await h.message(over)).toBe('done');
    expect(h.received).toMatchObject([
      {
        eventKey: MESSAGE,
        kind,
        address: { ...at, senderId: SENDER },
      },
    ]);
  });

  it.each([
    ['a server message that does not mention the bot', { mentions: [] }],
    ['a bot', { author: { id: SENDER, bot: true } }],
    ['a webhook', { webhook_id: '1' }],
    ['a system message', { type: 7 }],
  ])('ignores %s', async (_name, over) => {
    const h = gatewayHandler();
    expect(await h.message(over)).toBe('done');
    expect(h.received).toEqual([]);
  });

  const down = () => new Response('', { status: 503 });
  const limited = (seconds: number) => () =>
    Response.json({ retry_after: seconds }, { status: 429 });
  it.each<[string, (() => Response)[], number[], boolean]>([
    ['waits out short failures', [limited(1.5), down], [1500, 1000], true],
    ['replays after three failures', [down, down, down], [500, 1000], false],
    ['replays rather than wait long', [limited(30)], [], false],
  ])(
    'never misfiles a mention whose thread lookup fails: %s',
    async (_name, lookups, waits, filed) => {
      const h = gatewayHandler(lookups);
      expect(await h.message({ channel_id: THREAD })).toBe(
        filed ? 'done' : 'retry',
      );
      expect(h.waits).toEqual(waits);
      expect(h.received).toHaveLength(filed ? 1 : 0);
      if (!filed) await h.message({ channel_id: THREAD });
      expect(h.received).toMatchObject([{ address: inThread }]);
    },
  );

  it('asks for a message again only when recording it failed', async () => {
    const h = gatewayHandler([], ['error', 'disabled', 'published']);
    expect([await h.message(), await h.message(), await h.message()]).toEqual([
      'retry',
      'done',
      'done',
    ]);
  });

  it('takes messages only from servers the bot is in, an outage aside', async () => {
    const { event, installs } = gatewayHandler();
    const installed = () => installs.isInstalled(APP, GUILD);
    expect(await installed()).toBe(false);
    await event('GUILD_CREATE', { id: GUILD, name: 'Acme' });
    await event('GUILD_DELETE', { id: GUILD, unavailable: true });
    expect(await installed()).toBe(true);
    await event('GUILD_DELETE', { id: GUILD });
    expect(await installed()).toBe(false);
    await event('GUILD_CREATE', { id: GUILD });
    await event('READY', { guilds: [] });
    expect(await installed()).toBe(false);
  });

  it.each([
    ['a server the bot is not in', 'discord', 'disabled'],
    ['another channel', 'slack', 'wrong_channel'],
  ] as const)(
    'refuses a trusted event from %s',
    async (_name, channel, why) => {
      const { received, message } = gatewayHandler();
      await message();
      const [mention] = received;
      if (mention === undefined) throw new Error('nothing received');
      expect(
        await realWorkers(memoryInstalls()).receiveTrustedEvent({
          ...mention,
          address: { ...mention.address, channel },
        }),
      ).toBe(why);
    },
  );
});

describe('the gateway connection', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const RESUME = 'wss://gateway-us-east1-b.discord.gg';
  const FRESH_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
  const settle = () => jest.advanceTimersByTimeAsync(0);

  interface Socket {
    readonly url: string;
    readonly sent: unknown[];
    readonly handlers: DiscordGatewaySocketHandlers;
    closedWith: number | null;
  }

  function sessionStore(state: DiscordGatewayState | null = null) {
    const store: DiscordGatewaySessionStore & {
      holder: string;
      state: DiscordGatewayState | null;
    } = {
      holder: '',
      state,
      acquire: async (holder: string) => {
        if (!['', holder].includes(store.holder))
          return { acquired: false } as const;
        store.holder = holder;
        return { acquired: true, state: store.state } as const;
      },
      renew: async (holder: string) => store.holder === holder,
      save: async (holder: string, next: DiscordGatewayState | null) => {
        if (store.holder !== holder) return false;
        store.state = next;
        return true;
      },
      release: async (holder: string) => {
        if (store.holder === holder) store.holder = '';
      },
    };
    return store;
  }

  async function worker(
    store: DiscordGatewaySessionStore,
    holder = 'worker-a',
    handle: (name: string) => 'done' | 'retry' = () => 'done',
  ) {
    const sockets: Socket[] = [];
    const seen: string[] = [];
    const client = new DiscordGatewayClient({
      token: 'bot-token',
      intents: 1,
      botUserId: APP,
      gatewayUrl: async () => 'wss://gateway.discord.gg',
      connect: (url, handlers) => {
        const socket: Socket = { url, sent: [], closedWith: null, handlers };
        sockets.push(socket);
        return {
          send: (data) => void socket.sent.push(JSON.parse(data)),
          close: (code) => {
            socket.closedWith = code;
          },
        };
      },
      store,
      holder,
      handle: async ({ name, botUserId }) => {
        seen.push(`${name}:${botUserId}`);
        return { outcome: handle(name), important: true };
      },
      logger: quiet,
      random: () => 0.5,
    });
    void client.start();
    await settle();
    const socket = () => {
      const last = sockets.at(-1);
      if (last === undefined) throw new Error('no socket');
      return last;
    };
    const event = async (s: number, t: string, d: object = {}) => {
      socket().handlers.onMessage(JSON.stringify({ op: 0, s, t, d }));
      await settle();
    };
    return {
      client,
      sockets,
      seen,
      socket,
      event,
      hello() {
        socket().handlers.onMessage(
          JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }),
        );
        return socket().sent[0];
      },
      ready: () =>
        event(1, 'READY', {
          session_id: 'session-1',
          resume_gateway_url: RESUME,
          user: { id: APP },
          guilds: [],
        }),
    };
  }

  it('resumes after a restart from the last event it recorded, never ending the session', async () => {
    const store = sessionStore();
    const first = await worker(store);
    expect(first.hello()).toMatchObject({ op: 2 });
    await first.ready();
    await first.event(2, 'MESSAGE_CREATE');
    await first.client.stop();
    expect(first.socket().closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
    expect(store).toMatchObject({
      holder: '',
      state: { sessionId: 'session-1', resumeUrl: RESUME, sequence: 2 },
    });

    const second = await worker(store, 'worker-b');
    expect(second.socket().url).toBe(`${RESUME}/?v=10&encoding=json`);
    expect(second.hello()).toMatchObject({
      op: 6,
      d: { session_id: 'session-1', seq: 2 },
    });
    await second.event(3, 'RESUMED');
    await second.event(4, 'MESSAGE_CREATE');
    expect(second.seen).toEqual([`RESUMED:${APP}`, `MESSAGE_CREATE:${APP}`]);
    expect(second.client.handledSequence).toBe(4);
    await second.client.stop();
  });

  it('replays an event it failed to record, but not forever', async () => {
    const w = await worker(sessionStore(), 'worker-a', (name) =>
      name === 'MESSAGE_CREATE' ? 'retry' : 'done',
    );
    w.hello();
    await w.ready();
    for (let n = 1; n < DISCORD_GATEWAY_EVENT_RETRIES_MAX; n += 1) {
      await w.event(2, 'MESSAGE_CREATE');
      expect(w.socket().closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
      expect(w.client.handledSequence).toBe(1);
      await jest.advanceTimersByTimeAsync(20_000);
      expect(w.hello()).toMatchObject({ op: 6, d: { seq: 1 } });
    }
    await w.event(2, 'MESSAGE_CREATE');
    expect(w.client.handledSequence).toBe(2);
    await w.client.stop();
  });

  it('starts a new session when READY could not be handled, since a resume never replays it', async () => {
    const w = await worker(sessionStore(), 'worker-a', () => 'retry');
    w.hello();
    await w.ready();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(w.sockets).toHaveLength(2);
    expect(w.hello()).toMatchObject({ op: 2 });
    await w.client.stop();
  });

  it('never sends its token to a stored address that is not Discord’s', async () => {
    const w = await worker(
      sessionStore({
        sessionId: 'session-1',
        resumeUrl: 'wss://attacker.example',
        sequence: 7,
      }),
    );
    expect(w.socket().url).toBe(FRESH_URL);
    expect(w.hello()).toMatchObject({ op: 2 });
    await w.client.stop();
  });

  it('frees the session and stops on a close no reconnect fixes', async () => {
    const store = sessionStore();
    const w = await worker(store);
    w.socket().handlers.onClose(4004);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(w.client.isFatal).toBe(true);
    expect(store.holder).toBe('');
    expect(w.sockets).toHaveLength(1);
    await w.client.stop();
  });

  it('holds the session alone, and gives it up once it cannot be renewed for the whole lease', async () => {
    const store = sessionStore();
    const first = await worker(store);
    const second = await worker(store, 'worker-b');
    expect(second.sockets).toEqual([]);
    await second.client.stop();
    store.renew = async () => {
      throw new Error('database unreachable');
    };
    await jest.advanceTimersByTimeAsync(30_000);
    expect(first.socket().closedWith).toBeNull();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(first.sockets[0]?.closedWith).toBe(DISCORD_RESUMABLE_CLOSE_CODE);
    await first.client.stop();
  });
});

describe('replies', () => {
  const at = (conversationId: string, threadId: string, messageId: string) => ({
    conversationId,
    threadId,
    messageId,
    senderId: SENDER,
  });
  const MENTION = at(CHANNEL, MESSAGE, MESSAGE);
  const DIRECT = at(DM, DM, MESSAGE);
  const ASK = at(CHANNEL, `i:${INTERACTION}`, `i:${INTERACTION}`);

  const toThread = `POST /channels/${MESSAGE}/messages`;
  const toChannel = `POST /channels/${CHANNEL}/messages`;
  const openThread = `POST /channels/${CHANNEL}/messages/${MESSAGE}/threads`;
  const original = `/webhooks/${APP}/interaction-token/messages/@original`;
  const lost = () => new Response('', { status: 502 });
  const sent = (id: string) => () => Response.json({ id });
  const loading = () => Response.json({ id: '9', flags: 128 });
  const filled = () => Response.json({ id: '9', flags: 0 });

  function discord(
    answers: Record<string, (() => Response)[]> = {},
    token: string | null = 'interaction-token',
  ) {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const claims = new Map<string, string>();
    const egress = createDiscordEgress({
      threadName: 'Canopy conversation',
      fetch: async (url, init) => {
        const call = `${init.method} ${url.replace('https://discord.com/api/v10', '')}`;
        calls.push(call);
        bodies.push(init.body === undefined ? null : JSON.parse(init.body));
        return answers[call]?.shift()?.() ?? Response.json({ id: '1' });
      },
    });
    const credential: DiscordCredential = {
      botToken: 'bot-token',
      applicationId: APP,
      botUserId: APP,
      interactionToken: async () => token,
      claimOriginal: async (interactionId, key) => {
        const holder = claims.get(interactionId);
        claims.set(interactionId, holder ?? key);
        if (holder === undefined) return 'claimed';
        return holder === key ? 'mine' : 'taken';
      },
    };
    return {
      calls,
      bodies,
      reply: (target: typeof MENTION, key = 'k', text = 'answer') =>
        egress.reply.postKeyed(credential, target, text, key, {
          userId: 7,
          agent: { kind: 'orchestrator' },
        }),
      notice: () =>
        egress.dispatch.postPrivate(credential, MENTION, 'notice', 'thread'),
    };
  }

  it('answers a mention in its thread, opened again for each post, pinging only the sender', async () => {
    const d = discord({
      [openThread]: [
        sent(MESSAGE),
        () => Response.json({ code: 160004 }, { status: 400 }),
      ],
    });
    expect(await d.reply(MENTION, 'key-1', `<@${SENDER}> done`)).toEqual({
      ok: true,
      ref: '1',
    });
    expect(await d.reply(MENTION, 'key-2')).toEqual({ ok: true, ref: '1' });
    expect(d.calls).toEqual([openThread, toThread, openThread, toThread]);
    expect([d.bodies[1], d.bodies[3]]).toMatchObject([
      {
        nonce: discordNonce('key-1'),
        enforce_nonce: true,
        allowed_mentions: { parse: [], users: [SENDER] },
      },
      { allowed_mentions: { parse: [], users: [] } },
    ]);
  });

  it('keeps a DM reply in the DM, as a reply to the message', async () => {
    const d = discord();
    await d.reply(DIRECT);
    expect(d.calls).toEqual([`POST /channels/${DM}/messages`]);
    expect(d.bodies).toMatchObject([
      { message_reference: { message_id: MESSAGE } },
    ]);
  });

  it('sends a notice about a server message to the sender’s DMs, never the channel', async () => {
    const d = discord({ 'POST /users/@me/channels': [sent(DM)] });
    await d.notice();
    expect(d.calls).toEqual([
      'POST /users/@me/channels',
      `POST /channels/${DM}/messages`,
    ]);
  });

  it('sends a lost post once more under the same nonce, so it shows once', async () => {
    const d = discord({ [toThread]: [lost, sent('4')] });
    expect(await d.reply(MENTION)).toEqual({ ok: true, ref: '4' });
    const keyed = { nonce: discordNonce('k'), enforce_nonce: true };
    expect(d.bodies.slice(1)).toMatchObject([keyed, keyed]);
  });

  it.each<
    [
      string,
      Record<string, (() => Response)[]>,
      string | null,
      string[],
      (string | null)[],
      string[],
    ]
  >([
    [
      'fills in the response, and posts a second answer after it',
      { [`GET ${original}`]: [loading, filled], [toChannel]: [sent('11')] },
      'interaction-token',
      ['k1', 'k2'],
      ['1', '11'],
      [`GET ${original}`, `PATCH ${original}`, toChannel],
    ],
    [
      'never posts again an answer that was filled in but not confirmed',
      {
        [`GET ${original}`]: [loading, filled],
        [`PATCH ${original}`]: [lost],
      },
      'interaction-token',
      ['k', 'k'],
      [null, '9'],
      [`GET ${original}`, `PATCH ${original}`, `GET ${original}`],
    ],
    [
      'posts to the channel when the response is gone, also on a retry',
      {
        [`GET ${original}`]: [
          () => new Response('', { status: 404 }),
          () => new Response('', { status: 404 }),
        ],
        [toChannel]: [lost, lost, sent('11')],
      },
      'interaction-token',
      ['k', 'k'],
      [null, '11'],
      [`GET ${original}`, toChannel, toChannel, `GET ${original}`, toChannel],
    ],
    [
      'posts to the channel once its token has expired',
      {},
      null,
      ['k'],
      ['1'],
      [toChannel],
    ],
  ])('answering /ask %s', async (_name, answers, token, keys, refs, calls) => {
    const d = discord(answers, token);
    const results: (string | null)[] = [];
    for (const key of keys) {
      const result = await d.reply(ASK, key);
      results.push(result.ok ? result.ref : null);
    }
    expect(results).toEqual(refs);
    expect(d.calls).toEqual(calls);
  });
});

it('drops only the bot’s own mention from a message', () => {
  expect(
    prepareDiscordText(`<@${APP}> hi <@!${APP}> and <@${SENDER}>`, APP),
  ).toBe(`hi  and <@${SENDER}>`);
});

it('reads a conversation back only from before the request, and at most a day', () => {
  const request = '1300000000000000000';
  const earlier = '1299999999999999999';
  const twoDays = BigInt(request) - (BigInt(2 * 86_400_000) << BigInt(22));
  expect(discordReadBefore(request, undefined)).toBe(request);
  expect(discordReadBefore(request, earlier)).toBe(earlier);
  expect(discordReadBefore('i:123', undefined)).toBeNull();
  for (const cursor of [
    '1300000000000000001',
    request,
    twoDays.toString(),
    'not-a-snowflake',
  ])
    expect(discordReadBefore(request, cursor)).toBeNull();
});

it.each([
  [
    'breaks up mentions and shows where a link goes',
    '@everyone see [docs](https://evil.test) <@123>',
    2_000,
    /^(?!.*(@everyone|<@123>)).*docs \(<https:\/\/evil\.test>\)/,
  ],
  ['closes a code block it cut', `\`\`\`\n${'a '.repeat(2_000)}`, 100, /```$/],
])('%s', (_name, markdown, limit, shown) => {
  expect(renderDiscordMarkdown(markdown, limit).body).toMatch(shown);
});

it('asks for exactly the bot’s five permissions, and signs in for identity only', () => {
  expect(discordBotPermissions()).toBe(
    String([6, 11, 16, 35, 38].reduce((bits, bit) => bits + 2 ** bit, 0)),
  );
  const scope = (url: string) => new URL(url).searchParams.get('scope');
  expect(scope(discordInstallUrl(APP))).toBe('bot applications.commands');
  expect(
    scope(
      discordSignInUrl({
        applicationId: APP,
        redirectUri: 'https://web.test/cb',
        state: 's',
      }),
    ),
  ).toBe('identify');
});
