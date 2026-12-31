import { createHash } from 'node:crypto';
import { TELEGRAM_NOTE_PREFIX } from '@canopy/protocol/remote-control/channels';
import { createTelegramAdapter } from '@/lib/messaging-channels/adapters/telegram/adapter';
import { createTelegramBotApi } from '@/lib/messaging-channels/adapters/telegram/bot-api';
import {
  markdownToTelegramHtml,
  splitTelegramHtml,
} from '@/lib/messaging-channels/adapters/telegram/format';
import { parseTelegramStart } from '@/lib/messaging-channels/adapters/telegram/update';
import { commitChannelLinkInTx } from '@/lib/messaging-channels/channel-links';
import type { ChannelPostAuthor } from '@/lib/messaging-channels/core/contract';
import {
  receiveChannelWebhook,
  type ChannelEventRecord,
} from '@/lib/messaging-channels/core/ingress';
import type { NewChannelLinkAttempt } from '@/lib/messaging-channels/core/ports';
import {
  completeTelegramLink,
  startTelegramLink,
  type TelegramLinkCompleteDeps,
} from '@/lib/telegram/link';
import {
  handleTelegramWebhook,
  telegramLinkReplyText,
} from '@/lib/telegram/webhook';
import { ChannelDispatchSubscriber } from '@/worker/channel-consumers';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const SECRET = 'telegram-webhook-secret-0123456789';
const CONFIG = {
  token: '7000000001:AAH-test-token-abcdefghijklmnop',
  botId: '7000000001',
  username: 'UnstoppableBot',
  webhookSecret: SECRET,
};
const COPY = { product: 'Unstoppable Code', origin: 'https://web.test' };
const SETTINGS =
  '<a href="https://web.test/account/integrations">Settings → Connections</a>';
const PERSON = 4242;
const GROUP = { id: -1001234567, type: 'supergroup' };
const ORCHESTRATOR: ChannelPostAuthor = {
  userId: 7,
  agent: { kind: 'orchestrator' },
};
const bot = (name: string): ChannelPostAuthor => ({
  userId: 7,
  agent: { kind: 'bot', name },
});
const DM = {
  conversationId: String(PERSON),
  threadId: 'main',
  messageId: '77',
  senderId: String(PERSON),
};
const IN_GROUP = {
  ...DM,
  conversationId: String(GROUP.id),
  threadId: '15',
  messageId: '88',
};

type Answer = [status: number, body: object] | 'unreachable';
const sent = (id: number): Answer => [
  200,
  { ok: true, result: { message_id: id } },
];
const failed = (status: number, extra = {}): Answer => [
  status,
  { ok: false, error_code: status, ...extra },
];

function telegram(answer: (call: number) => Answer = () => sent(500)) {
  const calls: { method: string; body: Record<string, unknown>; at: number }[] =
    [];
  let now = 0;
  const sleep = async (ms: number): Promise<void> => {
    now += ms;
  };
  const adapter = createTelegramAdapter({
    bot: CONFIG,
    webhookSecret: SECRET,
    copy: COPY,
    sleep,
    api: createTelegramBotApi({
      baseUrl: 'https://api.telegram.test',
      now: () => now,
      sleep,
      fetch: async (input, init) => {
        const [base, method = ''] = String(input).split(`${CONFIG.token}/`);
        expect(base).toBe('https://api.telegram.test/bot');
        calls.push({ method, body: JSON.parse(String(init?.body)), at: now });
        const answered = answer(calls.length);
        if (answered === 'unreachable') throw new Error('offline');
        return Response.json(answered[1], { status: answered[0] });
      },
    }),
  });
  const reply = (html: string, author = ORCHESTRATOR, target = IN_GROUP) =>
    adapter.reply.postKeyed(CONFIG, target, html, 'key', author);
  const texts = (): string[] => calls.map(({ body }) => String(body.text));
  return { adapter, calls, reply, texts };
}

const update = (message: object, id = 900): string =>
  JSON.stringify({
    update_id: id,
    message: {
      message_id: 77,
      date: 1_796_000_000,
      chat: { id: PERSON, type: 'private' },
      from: { id: PERSON, is_bot: false },
      text: 'what is failing?',
      ...message,
    },
  });

async function receive(body: string, secret: string | null = SECRET) {
  const { ingress } = telegram().adapter;
  if (ingress === undefined) throw new Error('Telegram has a webhook');
  const records: ChannelEventRecord[] = [];
  const { status, outcome } = await receiveChannelWebhook(
    'telegram',
    ingress,
    new Headers(
      secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret },
    ),
    body,
    {
      store: {
        insert: async (record) => {
          records.push(record);
          return 'inserted';
        },
        markPublished: async () => undefined,
      },
      publishDispatch: async () => ({
        status: 'published',
        eventId: 'e',
        messageId: 'm',
      }),
      isEnabled: async () => true,
      now: () => new Date(),
      onStampFailed: () => undefined,
      onIngressFailed: () => undefined,
    },
  );
  return { status, outcome, records };
}

beforeAll(() => {
  Object.assign(process.env, {
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 9).toString('base64'),
    SECRET_ENCRYPTION_ACTIVE_VERSION: '1',
    TELEGRAM_BOT_TOKEN: CONFIG.token,
    TELEGRAM_BOT_USERNAME: CONFIG.username,
    TELEGRAM_WEBHOOK_SECRET: SECRET,
  });
});

describe('messages from Telegram', () => {
  it.each([null, '', 'not-the-secret', `${SECRET}x`])(
    'refuses a request whose secret is %j',
    async (secret) => {
      expect(await receive(update({}), secret)).toMatchObject({
        status: 401,
        records: [],
      });
    },
  );

  const forum = { ...GROUP, is_forum: true };
  const from = { id: 7000000001, is_bot: true };
  const reply_to_message = { message_id: 70, from };
  const inTopic = { message_thread_id: 15, is_topic_message: true };
  const mention = (text: string, type = 'mention', extra = {}) => ({
    chat: GROUP,
    text,
    entities: [{ type, offset: 0, length: text.indexOf(' '), ...extra }],
  });
  it.each<[string, object, string | object]>([
    ['a private message', {}, { kind: 'direct_message', threadId: 'main' }],
    ['a private topic', { message_thread_id: 3 }, { threadId: '3' }],
    [
      'a photo',
      { text: undefined, caption: 'look', photo: [{}] },
      { kind: 'direct_message', fileCount: 1 },
    ],
    ['group chatter', { chat: GROUP }, 'not_addressed'],
    [
      'a mention',
      mention('@unstoppablebot check the build'),
      { kind: 'mention', conversationId: String(GROUP.id) },
    ],
    [
      'a mention by name',
      mention('Bot check it', 'text_mention', { user: from }),
      { kind: 'mention' },
    ],
    ['a mention of another bot', mention('@OtherBot check'), 'not_addressed'],
    [
      'a reply to the bot',
      { chat: GROUP, reply_to_message, message_thread_id: 15 },
      { kind: 'mention', threadId: 'main' },
    ],
    [
      'a reply to somebody else',
      { chat: GROUP, reply_to_message: { message_id: 70 } },
      'not_addressed',
    ],
    [
      'a reply in a forum topic',
      { chat: forum, reply_to_message, ...inTopic },
      { threadId: '15' },
    ],
    [
      'chatter in a topic the bot opened',
      {
        chat: forum,
        reply_to_message: { ...reply_to_message, message_id: 15 },
        ...inTopic,
      },
      'not_addressed',
    ],
    [
      'another sender',
      { chat: GROUP, reply_to_message, from: { id: 5151, is_bot: false } },
      { senderId: '5151' },
    ],
    ['a bot', { from }, 'not_a_person'],
    ['nobody', { from: undefined }, 'not_a_person'],
    ['an anonymous admin', { sender_chat: GROUP }, 'not_a_person'],
    ['a channel', { chat: { id: -1, type: 'channel' } }, 'unsupported_chat'],
    ['a link command', { text: `/start ${'A'.repeat(43)}` }, 'start_command'],
    [
      'a link command in a group',
      mention(`/start@UnstoppableBot ${'A'.repeat(43)}`, 'bot_command'),
      'start_command',
    ],
  ])('reads %s', async (_what, message, expected) => {
    const { outcome, records } = await receive(update(message));
    if (typeof expected === 'string')
      expect([outcome, records]).toEqual([`ignored:${expected}`, []]);
    else
      expect(records).toMatchObject([
        {
          channel: 'telegram',
          realm: CONFIG.botId,
          eventKey: '900',
          messageId: '77',
          senderId: String(PERSON),
          ...expected,
        },
      ]);
  });

  it('ignores edits', async () => {
    const edited = update({}).replace('"message"', '"edited_message"');
    expect((await receive(edited)).outcome).toBe('ignored:not_message');
  });

  it('checks the secret before it reads a body, and stops reading an endless one', async () => {
    const post = async (secret: string): Promise<number[]> => {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(new Uint8Array(256 * 1024));
          },
        },
        { highWaterMark: 0 },
      );
      const init = {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': secret },
        body,
        duplex: 'half',
      };
      const { status } = await handleTelegramWebhook(
        new Request('https://web.test/api/v1/telegram/webhook', init),
      );
      return [status, reads];
    };
    expect(await post('wrong')).toEqual([401, 0]);
    expect(await post(SECRET)).toEqual([413, 4]);
  });

  it('hands the Orchestrator the request without the handle, after notes the computer can drop', () => {
    const { copy, prepareText } = telegram().adapter;
    const text = prepareText('@UnstoppableBot  check @alice’s PR', CONFIG);
    expect(text).toBe('check @alice’s PR');
    const parts = copy
      .compose(text, { kind: 'mention', threadReply: false, fileCount: 1 })
      .split('\n\n');
    expect(parts).toHaveLength(3);
    expect(parts.pop()).toBe(text);
    for (const note of parts) {
      expect(note.startsWith(TELEGRAM_NOTE_PREFIX)).toBe(true);
      expect(note.endsWith(']')).toBe(true);
    }
  });

  it('keeps a job for later when this process has no workers for its channel', async () => {
    const subscriber = new ChannelDispatchSubscriber(
      'sub',
      { info: () => undefined, warn: () => undefined, error: () => undefined },
      () => {
        throw new Error('not opened');
      },
      new Map(),
      () => null,
    );
    const nack = jest.fn();
    await Reflect.apply(subscriber['handle'], subscriber, [
      {
        schemaVersion: 1,
        channel: 'telegram',
        realm: CONFIG.botId,
        eventKey: '1',
        eventType: 'mention',
      },
      { deliveryAttempt: 1, signal: new AbortController().signal, nack },
    ]);
    expect(nack).toHaveBeenCalledTimes(1);
  });
});

describe('writing for Telegram', () => {
  it('turns Markdown into HTML, escaping every value and never disguising a link', () => {
    const long = `https://example.com/${'p'.repeat(2_000)}`;
    expect(
      markdownToTelegramHtml(
        [
          '## Summary',
          '**2 checks** fail in `ci <lint>` & <script>alert(1)</script>',
          '- see [the run](https://github.com/acme/runs/1?a="b")',
          '1. [github.com](https://evil.example/phish)',
          `> [the page](${long})`,
          '[bad](javascript:alert(1)',
          '```ts',
          'const a = 1 < 2;',
          '```',
          '| a | <b> |',
        ].join('\n'),
      ).split('\n'),
    ).toEqual([
      '<b>Summary</b>',
      '<b>2 checks</b> fail in <code>ci &lt;lint&gt;</code> &amp; &lt;script&gt;alert(1)&lt;/script&gt;',
      '• see <a href="https://github.com/acme/runs/1?a=%22b%22">the run</a>',
      '1. https://evil.example/phish',
      `<blockquote>${long}</blockquote>`,
      '[bad](javascript:alert(1)',
      '<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>',
      '<pre>| a | &lt;b&gt; |</pre>',
    ]);
  });

  it('splits a long reply into messages Telegram accepts, losing nothing', () => {
    const html = `<b>${'word &amp; '.repeat(900)}<i>${'x'.repeat(5_000)}</i></b>`;
    const parts = splitTelegramHtml(html);
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(4_096);
      expect(part.replace(/&amp;/g, '')).not.toContain('&');
      for (const tag of ['b', 'i'])
        expect(part.split(`<${tag}>`)).toHaveLength(
          part.split(`</${tag}>`).length,
        );
    }
    const words = (value: string): string => value.replace(/<[^>]*>|\s/g, '');
    expect(words(parts.join(''))).toBe(words(html));
  });

  it('words its notices with places that exist and escapes a computer’s name', () => {
    const { copy } = telegram().adapter;
    expect(copy.setupNotice({ kind: 'connect' }, 'dm')).toBe(
      `This Telegram account isn't connected to a computer yet. In Unstoppable Code, go to ${SETTINGS} and select Connect next to Telegram.`,
    );
    expect(copy.offline('Studio <Mac>', 'dm')).toContain('Studio &lt;Mac&gt;');
    expect(
      telegramLinkReplyText(
        {
          kind: 'linked',
          computerName: 'Studio <Mac>',
          accountLabel: 'a•••@example.test',
        },
        COPY,
      ),
    ).toContain(
      'Connected to a•••@example.test. Messages you send here now start work on <b>Studio &lt;Mac&gt;</b>.',
    );
    expect(telegramLinkReplyText({ kind: 'linked_elsewhere' }, COPY)).toContain(
      'already connected to another Unstoppable Code account',
    );
  });
});

describe('posting to Telegram', () => {
  it('replies to a group mention in its topic, but sends notices to the person only', async () => {
    const { adapter, calls, reply } = telegram();
    expect(await reply('<b>done</b>')).toEqual({ ok: true, ref: '500' });
    await adapter.dispatch.postPrivate(CONFIG, IN_GROUP, 'notice', 'thread');
    await adapter.dispatch.postPrivate(CONFIG, DM, 'notice', 'dm');
    const message = {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    const notice = { ...message, chat_id: String(PERSON), text: 'notice' };
    expect(calls.map(({ method, body }) => [method, body])).toEqual([
      [
        'sendMessage',
        {
          ...message,
          chat_id: String(GROUP.id),
          text: '<b>done</b>',
          message_thread_id: 15,
          reply_parameters: {
            message_id: 88,
            allow_sending_without_reply: true,
          },
        },
      ],
      ['sendMessage', notice],
      ['sendMessage', notice],
    ]);
  });

  it('shows typing and the 👀 mark while working, then clears the mark', async () => {
    const { adapter, calls } = telegram();
    await adapter.dispatch.setWorking(CONFIG, DM, null);
    await adapter.dispatch.mark(CONFIG, DM, 'pending');
    await adapter.reply.clearPending(CONFIG, DM);
    const chat = { chat_id: String(PERSON) };
    expect(calls.map(({ method, body }) => [method, body])).toEqual([
      ['sendChatAction', { ...chat, action: 'typing' }],
      [
        'setMessageReaction',
        {
          ...chat,
          message_id: 77,
          reaction: [{ type: 'emoji', emoji: '👀' }],
        },
      ],
      ['setMessageReaction', { ...chat, message_id: 77, reaction: [] }],
    ]);
  });

  const LONG = `<i>${'y'.repeat(9_000)}</i>`;
  const limited = failed(429, { parameters: { retry_after: 7 } });

  it('sends a long reply in order at a pace Telegram allows, waiting out a rate limit without repeating', async () => {
    const { calls, reply, texts } = telegram((call) =>
      call === 2 ? limited : sent(500 + call),
    );
    expect(await reply(LONG)).toEqual({ ok: true, ref: '501' });
    const [first, second, third] = splitTelegramHtml(LONG);
    expect(texts()).toEqual([first, second, second, third]);
    expect(calls.map(({ at }) => at)).toEqual([0, 3_000, 10_000, 13_000]);
    expect(calls.map(({ body }) => 'reply_parameters' in body)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('counts a long reply as delivered once its first part is, never sending it twice', async () => {
    const { calls, reply } = telegram((call) =>
      call === 1 ? sent(600) : failed(400),
    );
    expect(await reply(LONG)).toEqual({ ok: true, ref: '600' });
    expect(calls).toHaveLength(2);
  });

  it.each<[string, Answer, string]>([
    ['a rate limit', limited, 'transient'],
    ['a bad request', failed(400), 'permanent'],
    ['a revoked token', failed(401), 'permanent'],
    ['a person who blocked the bot', failed(403), 'permanent'],
    ['a deleted chat', failed(404), 'permanent'],
    ['an outage', failed(502), 'unknown'],
    ['no answer', 'unreachable', 'unknown'],
  ])(
    'tells the core whether to retry after %s',
    async (_case, answer, kind) => {
      const { adapter, reply } = telegram(() => answer);
      const result = await reply('hi');
      if (result.ok) throw new Error('should fail');
      expect(result.retryAfterMs).toBe(
        kind === 'transient' ? 7_000 : undefined,
      );
      expect({
        kind: adapter.dispatch.classifyFailure(result.error),
        permanent: adapter.reply.isPermanent(result.error),
        unknown: adapter.reply.isUnknownDelivery(result.error),
      }).toEqual({
        kind,
        permanent: kind === 'permanent',
        unknown: kind === 'unknown',
      });
    },
  );

  it.each([
    ['Design', 'Design'],
    [
      '  <i>Fix</i> &\n<a href="x">Ops</a>  🎨 ',
      '&lt;i&gt;Fix&lt;/i&gt; &amp; &lt;a href="x"&gt;Ops&lt;/a&gt; 🎨',
    ],
    ['De\u0000si\u0085gn\u202E\u2066 Ops\u0007', 'De si gn Ops'],
    [`${'n'.repeat(79)}🎨🎨`, `${'n'.repeat(79)}🎨`],
    [' \n ', null],
    ['\u200B\u200F\uFEFF', null],
  ])(
    'starts a post and its edits with the Bot’s name on one line: %j',
    async (name, shown) => {
      const { adapter, calls, reply, texts } = telegram();
      const line = shown === null ? '' : `<b>${shown}</b>\n`;
      await reply('hi', bot(name));
      await adapter.reply.editPosted(CONFIG, DM, '500', 'hi', bot(name));
      expect(texts()).toEqual([`${line}hi`, `${line}hi`]);
      expect(calls[1]).toMatchObject({
        method: 'editMessageText',
        body: { chat_id: String(PERSON), message_id: 500 },
      });
    },
  );

  it('counts the Bot’s name in the message limit and leaves it off notices and Orchestrator posts', async () => {
    const { adapter, reply, texts } = telegram();
    const body = 'x'.repeat(4_093);
    await reply(body);
    await adapter.dispatch.postKeyed(CONFIG, DM, 'notice', 'key', bot('Ops'));
    expect(texts()).toEqual([body, 'notice']);
    const named = telegram();
    await named.reply(body, bot('Design'));
    const parts = named.texts();
    expect(parts.map(({ length }) => length <= 4_096)).toEqual([true, true]);
    expect(parts.join('')).toBe(`<b>Design</b>\n${body}`);
  });
});

describe('connecting a Telegram account', () => {
  const NOW = new Date('2026-12-03T12:00:00Z');
  const COMPUTER = {
    agentRemoteIdentityId: 31,
    remoteId: '0f6f7a1c-0000-4000-8000-000000000031',
    paired: true,
  };

  function world() {
    const attempts: (NewChannelLinkAttempt & {
      id: number;
      consumedAt: Date | null;
    })[] = [];
    const links = new Map<string, { userId: number; linkedAt: Date }>();
    const state = { enabled: true, active: true, paired: true };
    const owners = [7, 99];
    const computerOf = (userId: number, known: boolean) =>
      known && owners.includes(userId)
        ? { ...COMPUTER, paired: state.paired }
        : null;
    const heldElsewhere = {
      $executeRaw: async () => 1,
      oAuthClient: { findUnique: async () => ({ id: 5, isEnabled: true }) },
      channelAccountLink: {
        findMany: async () => [...links.values()].map((l) => ({ id: 1, ...l })),
      },
    };
    const deps: TelegramLinkCompleteDeps = {
      config: () => CONFIG,
      attempts: {
        consume: async (_channel, stateHash, now) => {
          const found = attempts.find(
            (attempt) =>
              attempt.stateHash === stateHash &&
              attempt.consumedAt === null &&
              attempt.expiresAt > now,
          );
          return found ? Object.assign(found, { consumedAt: now }) : null;
        },
      },
      loadAccount: async (userId) => ({
        externalId: `user-${userId}`,
        active: state.active,
        label: `u${userId}•••@example.test`,
      }),
      gateEnabledFor: async () => state.enabled,
      findComputer: async (userId, { agentRemoteIdentityId }) =>
        computerOf(
          userId,
          agentRemoteIdentityId === COMPUTER.agentRemoteIdentityId,
        ),
      computerName: async () => 'MacBook Pro',
      activeLink: async (_botId, senderId) => {
        const link = links.get(senderId);
        return link ? { ...link, computerName: 'MacBook Pro' } : null;
      },
      consumedAttempt: async (stateHash) => {
        const found = attempts.find((a) => a.stateHash === stateHash);
        return found?.consumedAt
          ? { userId: found.userId, consumedAt: found.consumedAt }
          : null;
      },
      identity: jest.fn().mockReturnValue({
        brand: 'unstoppable-code',
        issuer: { issuerUrl: 'https://web.test' },
        resources: { tasks: 'https://web.test/mcp/tasks' },
      }),
      catalog: [],
      ensureClient: async () => undefined,
      commit: async (commit) => {
        const held = links.get(commit.externalUserId);
        if (held !== undefined && held.userId !== commit.userId)
          return Reflect.apply(commitChannelLinkInTx, undefined, [
            heldElsewhere,
            commit,
          ]);
        expect(commit).toMatchObject({
          channel: 'telegram',
          realm: CONFIG.botId,
          computer: { remoteId: COMPUTER.remoteId },
        });
        links.set(commit.externalUserId, {
          userId: commit.userId,
          linkedAt: commit.now,
        });
        return { ok: true, linkExternalId: 'link-1', superseded: 0 };
      },
    };
    const start = (userId: number, remoteId = COMPUTER.remoteId) =>
      startTelegramLink(
        { userId, sessionId: null, remoteId, now: NOW },
        {
          config: () => CONFIG,
          gateEnabled: async () => state.enabled,
          findComputer: async (person, lookup) =>
            computerOf(person, lookup.remoteId === COMPUTER.remoteId),
          countPending: async (person) =>
            attempts.filter(
              (attempt) =>
                attempt.consumedAt === null && attempt.userId === person,
            ).length,
          attempts: {
            create: async (attempt) => {
              attempts.push({ ...attempt, id: 1, consumedAt: null });
            },
          },
        },
      );
    const token = async (userId: number): Promise<string> => {
      const started = await start(userId);
      if (!('ok' in started) || !started.ok) throw new Error('should start');
      expect(started.expiresAt).toBe('2026-12-03T12:10:00.000Z');
      const [, minted = ''] =
        /^https:\/\/t\.me\/UnstoppableBot\?start=([\w-]{43})$/.exec(
          started.url,
        ) ?? [];
      return minted;
    };
    const send = (payload: string, sender = PERSON, afterMs = 0) => {
      const command = parseTelegramStart(
        update({
          text: `/start ${payload}`,
          chat: { id: sender, type: 'private' },
          from: { id: sender, is_bot: false },
        }),
      );
      if (command === null) throw new Error('not a start command');
      return completeTelegramLink(command, deps, new Date(+NOW + afterMs));
    };
    const linked = (): unknown[] =>
      [...links].map(([sender, { userId }]) => [sender, userId]);
    return { attempts, state, start, token, send, linked };
  }

  it('links the sender to the account that made the link, once, storing only the token’s hash', async () => {
    const { attempts, token, send, linked } = world();
    const minted = await token(7);
    expect(attempts).toMatchObject([
      {
        stateHash: createHash('sha256').update(minted).digest('hex'),
        userId: 7,
        realm: CONFIG.botId,
        agentRemoteIdentityId: 31,
        expiresAt: new Date(+NOW + 10 * 60_000),
      },
    ]);
    expect(JSON.stringify(attempts)).not.toContain(minted);
    const connection = {
      computerName: 'MacBook Pro',
      accountLabel: 'u7•••@example.test',
    };
    expect(await send('')).toEqual({ kind: 'hello', computerName: null });
    expect(await send(minted)).toEqual({ kind: 'linked', ...connection });
    expect(await send(minted)).toEqual({
      kind: 'already_linked',
      ...connection,
    });
    expect(await send(minted, 666)).toEqual({ kind: 'expired' });
    expect(linked()).toEqual([[String(PERSON), 7]]);
  });

  it('never moves a Telegram account that somebody else’s account holds', async () => {
    const { token, send, linked } = world();
    await send(await token(7));
    expect(await send(await token(99))).toEqual({ kind: 'linked_elsewhere' });
    expect(linked()).toEqual([[String(PERSON), 7]]);
  });

  it('links nothing for an old or unknown token, or once the account or computer can’t be used', async () => {
    const { state, token, send, linked } = world();
    const expired = { kind: 'expired' };
    expect(await send(await token(7), PERSON, 10 * 60_000)).toEqual(expired);
    expect(await send('short')).toEqual(expired);
    expect(await send('B'.repeat(43))).toEqual(expired);
    for (const [change, kind] of [
      ['enabled', 'unavailable'],
      ['active', 'unavailable'],
      ['paired', 'computer_unpaired'],
    ] as const) {
      const minted = await token(7);
      state[change] = false;
      expect(await send(minted)).toEqual({ kind });
      state[change] = true;
    }
    expect(linked()).toEqual([]);
  });

  it('gives out a link only for the account’s own paired computer, five at a time', async () => {
    const { attempts, state, start } = world();
    const unpaired = { ok: false, reason: 'computer_not_paired' };
    expect(await start(7, 'someone-elses')).toEqual(unpaired);
    expect(await start(8)).toEqual(unpaired);
    state.paired = false;
    expect(await start(7)).toEqual(unpaired);
    state.paired = true;
    state.enabled = false;
    expect(await start(7)).toEqual({ unavailable: true });
    state.enabled = true;
    expect(attempts).toEqual([]);
    for (let n = 0; n < 5; n += 1)
      expect(await start(7)).toMatchObject({ ok: true });
    expect(await start(7)).toEqual({ ok: false, reason: 'too_many_attempts' });
    expect(await start(99)).toMatchObject({ ok: true });
  });
});
