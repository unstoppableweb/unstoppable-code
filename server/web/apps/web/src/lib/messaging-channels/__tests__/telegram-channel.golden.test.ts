/**
 * Golden: Telegram as a messaging channel (CAN-9005).
 *
 * Pins who can reach a computer through the hosted Telegram bot, and how its
 * answers read:
 * - the webhook: a request without the exact secret header is refused and
 *   records nothing; an update is recorded once per update id, its text only
 *   as ciphertext; a private chat is a direct message; in a group only a
 *   mention of the bot or a reply to the bot is recorded, and everything
 *   else (other chatter, edits, bots, channels) is ignored; `/start` never
 *   reaches the core;
 * - linking: the deep-link token is 43 characters of 256-bit randomness,
 *   only its hash is stored, it expires in ten minutes, it is bound to the
 *   account and computer that made it, and it links once: a second `/start`
 *   with it links nothing. The Telegram id linked is the sender of the
 *   signed update, never anything the page chose;
 * - replies: model Markdown becomes Telegram HTML with every value escaped,
 *   a long reply is split at 4,096 characters with its tags balanced, a
 *   group answer replies to the person's message, a status for a group
 *   mention goes to the sender's private chat and never into the group, a
 *   429 is the core's rate limit with Telegram's wait, and sends to one chat
 *   are paced.
 * - a named Bot's reply (CAN-10496): the first message of the post and
 *   every edit of it start with the Bot's escaped name in bold, inside the 4,096 split; Orchestrator
 *   posts and edits and every notice are unchanged.
 *
 * What it does not prove: the Prisma SQL (the stores are the channel core's,
 * pinned elsewhere), or the dispatch and reply policy, which the channel core
 * golden pins with its test adapter.
 */

import { createHash } from 'node:crypto';
import type { PublishResult } from '@canopy/pubsub';
import {
  createTelegramAdapter,
  isTelegramGroupChat,
} from '@/lib/messaging-channels/adapters/telegram/adapter';
import {
  createTelegramBotApi,
  TELEGRAM_ERRORS,
  type TelegramBotApi,
} from '@/lib/messaging-channels/adapters/telegram/bot-api';
import {
  createTelegramCopy,
  TELEGRAM_ATTACHMENT_NOTE,
  TELEGRAM_GROUP_NOTE,
} from '@/lib/messaging-channels/adapters/telegram/copy';
import { TELEGRAM_NOTE_PREFIX } from '@canopy/protocol/remote-control/channels';
import {
  markdownToTelegramHtml,
  splitTelegramHtml,
} from '@/lib/messaging-channels/adapters/telegram/format';
import {
  parseTelegramStart,
  parseTelegramUpdate,
  prepareTelegramText,
} from '@/lib/messaging-channels/adapters/telegram/update';
import {
  CHANNEL_RATE_LIMITED,
  type ChannelPostAuthor,
} from '@/lib/messaging-channels/core/contract';
import type { ChannelEventKey } from '@/lib/messaging-channels/core/ids';
import {
  receiveChannelWebhook,
  type ChannelEventRecord,
  type ChannelIngressDeps,
} from '@/lib/messaging-channels/core/ingress';
import type {
  ChannelLinkAttempt,
  NewChannelLinkAttempt,
} from '@/lib/messaging-channels/core/ports';
import type { ChannelLinkCommit } from '@/lib/messaging-channels/channel-links';
import {
  completeTelegramLink,
  startTelegramLink,
  type TelegramLinkCompleteDeps,
} from '@/lib/telegram/link';
import type { TelegramConfig } from '@/lib/telegram/config';
import type { PolicyToolCatalog } from '@/lib/oauth-server/contract';
import type { OAuthServerIdentity } from '@/lib/oauth-server/issuer';

/** Whose agent a post speaks for (CAN-9800); this adapter shows none. */
const AUTHOR: ChannelPostAuthor = {
  userId: 7,
  agent: { kind: 'orchestrator' },
};

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const SECRET = 'telegram-webhook-secret-0123456789';
const BOT = { botId: '7000000001', username: 'UnstoppableBot' };
const CONFIG: TelegramConfig = {
  token: `${BOT.botId}:AAH-test-token-abcdefghijklmnop`,
  botId: BOT.botId,
  username: BOT.username,
  webhookSecret: SECRET,
};
const CREDENTIAL = {
  token: CONFIG.token,
  botId: BOT.botId,
  username: BOT.username,
};
const PERSON = 4242;
const GROUP = -1001234567;
const TEXT = 'what is failing on my pull request?';

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

interface MessageInput {
  readonly updateId?: number;
  readonly chat?: { id: number; type: string; is_forum?: boolean };
  readonly from?: { id: number; is_bot: boolean } | null;
  readonly text?: string;
  readonly entities?: readonly Record<string, unknown>[];
  readonly replyToBot?: boolean;
  readonly topic?: number;
  readonly edited?: boolean;
}

function update(input: MessageInput = {}): string {
  const message = {
    message_id: 77,
    date: 1_796_000_000,
    chat: input.chat ?? { id: PERSON, type: 'private' },
    ...(input.from === null
      ? {}
      : { from: input.from ?? { id: PERSON, is_bot: false } }),
    text: input.text ?? TEXT,
    ...(input.entities === undefined ? {} : { entities: input.entities }),
    ...(input.replyToBot === true
      ? {
          reply_to_message: {
            message_id: 70,
            from: { id: Number(BOT.botId), is_bot: true },
          },
        }
      : {}),
    ...(input.topic === undefined
      ? {}
      : { message_thread_id: input.topic, is_topic_message: true }),
  };
  return JSON.stringify({
    update_id: input.updateId ?? 900,
    [input.edited === true ? 'edited_message' : 'message']: message,
  });
}

function headers(secret: string | null): Headers {
  return new Headers(
    secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret },
  );
}

// ---------------------------------------------------------------------------
// A fake Bot API at the fetch boundary
// ---------------------------------------------------------------------------

interface ApiCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly at: number;
}

function fakeTelegram(
  answer: (
    method: string,
    call: number,
  ) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { ok: true, result: { message_id: 500 } },
  }),
): {
  readonly calls: ApiCall[];
  readonly api: TelegramBotApi;
  readonly urls: string[];
  clock: { now: number };
} {
  const calls: ApiCall[] = [];
  const urls: string[] = [];
  const clock = { now: 1_000_000 };
  const api = createTelegramBotApi({
    baseUrl: 'https://api.telegram.test',
    now: () => clock.now,
    sleep: (ms) => {
      clock.now += ms;
      return Promise.resolve();
    },
    fetch: (input, init) => {
      const url = String(input);
      urls.push(url);
      const method = url.split('/').pop() ?? '';
      const body: unknown = JSON.parse(String(init?.body ?? '{}'));
      calls.push({
        method,
        body: typeof body === 'object' && body !== null ? { ...body } : {},
        at: clock.now,
      });
      const { status, body: payload } = answer(method, calls.length);
      return Promise.resolve(new Response(JSON.stringify(payload), { status }));
    },
  });
  return { calls, api, urls, clock };
}

function adapterWith(
  api: TelegramBotApi,
): ReturnType<typeof createTelegramAdapter> {
  return createTelegramAdapter({
    bot: BOT,
    webhookSecret: SECRET,
    copy: { product: 'Unstoppable Code', origin: 'https://web.test' },
    api,
    sleep: () => Promise.resolve(),
  });
}

// ---------------------------------------------------------------------------
// Ingress through the core's generic endpoint
// ---------------------------------------------------------------------------

function memoryIngress(enabled = true): {
  readonly rows: ChannelEventRecord[];
  readonly jobs: unknown[];
  readonly deps: ChannelIngressDeps;
} {
  const rows: ChannelEventRecord[] = [];
  const jobs: unknown[] = [];
  const same = (a: ChannelEventKey, b: ChannelEventKey): boolean =>
    a.channel === b.channel && a.realm === b.realm && a.eventKey === b.eventKey;
  return {
    rows,
    jobs,
    deps: {
      store: {
        insert: (record) => {
          if (rows.some((row) => same(row, record)))
            return Promise.resolve('duplicate');
          rows.push(record);
          return Promise.resolve('inserted');
        },
        markPublished: () => Promise.resolve(),
      },
      publishDispatch: (job): Promise<PublishResult> => {
        jobs.push(job);
        return Promise.resolve({
          status: 'published',
          eventId: 'e',
          messageId: 'm',
        });
      },
      isEnabled: () => Promise.resolve(enabled),
      now: () => new Date('2026-12-03T12:00:00Z'),
      onStampFailed: () => undefined,
      onIngressFailed: () => undefined,
    },
  };
}

describe('the webhook', () => {
  const adapter = adapterWith(fakeTelegram().api);
  const ingress = adapter.ingress;
  if (ingress === undefined) throw new Error('Telegram has a webhook');

  it.each([
    ['no secret', null],
    ['a wrong secret', 'not-the-secret'],
    ['a secret with a different length', `${SECRET}x`],
  ])('refuses a request with %s and records nothing', async (_name, secret) => {
    const memory = memoryIngress();
    const result = await receiveChannelWebhook(
      'telegram',
      ingress,
      headers(secret),
      update(),
      memory.deps,
    );
    expect(result.status).toBe(401);
    expect(memory.rows).toEqual([]);
    expect(memory.jobs).toEqual([]);
  });

  it('records a private message once per update id, text only as ciphertext', async () => {
    const memory = memoryIngress();
    const first = await receiveChannelWebhook(
      'telegram',
      ingress,
      headers(SECRET),
      update(),
      memory.deps,
    );
    const redelivered = await receiveChannelWebhook(
      'telegram',
      ingress,
      headers(SECRET),
      update(),
      memory.deps,
    );
    expect([first.outcome, redelivered.outcome]).toEqual([
      'published',
      'duplicate',
    ]);
    expect(memory.rows).toHaveLength(1);
    const row = memory.rows[0];
    expect(row).toMatchObject({
      channel: 'telegram',
      realm: BOT.botId,
      eventKey: '900',
      kind: 'direct_message',
      conversationId: String(PERSON),
      threadId: 'main',
      senderId: String(PERSON),
      messageId: '77',
    });
    expect(row?.textEnc).not.toBeNull();
    expect(JSON.stringify(memory.rows)).not.toContain(TEXT);
    expect(JSON.stringify(memory.jobs)).not.toContain(TEXT);
    expect(memory.jobs).toEqual([
      {
        schemaVersion: 1,
        channel: 'telegram',
        realm: BOT.botId,
        eventKey: '900',
        eventType: 'direct_message',
      },
    ]);
  });

  it('records nothing while the bot is switched off', async () => {
    const memory = memoryIngress(false);
    const result = await receiveChannelWebhook(
      'telegram',
      ingress,
      headers(SECRET),
      update(),
      memory.deps,
    );
    expect(result.outcome).toBe('ignored:disabled');
    expect(memory.rows).toEqual([]);
  });
});

describe('which updates reach the core', () => {
  const group = { id: GROUP, type: 'supergroup' };
  const kindOf = (raw: string): string => {
    const parsed = parseTelegramUpdate(raw, BOT);
    return parsed.kind === 'message'
      ? parsed.message.kind
      : parsed.kind === 'ignored'
        ? `ignored:${parsed.reason}`
        : parsed.kind;
  };

  it('answers mentions and replies to the bot in a group, and nothing else', () => {
    expect(kindOf(update({ chat: group, text: 'lunch at noon?' }))).toBe(
      'ignored:not_addressed',
    );
    expect(
      kindOf(
        update({
          chat: group,
          text: '@UnstoppableBot check the build',
          entities: [{ type: 'mention', offset: 0, length: 15 }],
        }),
      ),
    ).toBe('mention');
    // Another bot's handle is not ours.
    expect(
      kindOf(
        update({
          chat: group,
          text: '@OtherBot check the build',
          entities: [{ type: 'mention', offset: 0, length: 9 }],
        }),
      ),
    ).toBe('ignored:not_addressed');
    expect(
      kindOf(update({ chat: group, text: 'and the tests?', replyToBot: true })),
    ).toBe('mention');
  });

  it('ignores edits, bots, anonymous senders and channels', () => {
    expect(kindOf(update({ edited: true }))).toBe('ignored:not_message');
    expect(kindOf(update({ from: { id: 9, is_bot: true } }))).toBe(
      'ignored:not_a_person',
    );
    expect(kindOf(update({ from: null }))).toBe('ignored:not_a_person');
    expect(kindOf(update({ chat: { id: -100999, type: 'channel' } }))).toBe(
      'ignored:unsupported_chat',
    );
  });

  it('keeps one tab per sender per group, and one per topic', () => {
    const mention = (topic?: number, from = PERSON): unknown => {
      const parsed = parseTelegramUpdate(
        update({
          chat: { ...group, is_forum: true },
          from: { id: from, is_bot: false },
          replyToBot: true,
          ...(topic === undefined ? {} : { topic }),
        }),
        BOT,
      );
      return parsed.kind === 'message' ? parsed.message.address : null;
    };
    expect(mention()).toMatchObject({ threadId: 'main', senderId: '4242' });
    expect(mention(15)).toMatchObject({ threadId: '15', senderId: '4242' });
    expect(mention(undefined, 5151)).toMatchObject({ senderId: '5151' });
    const privateTopic = parseTelegramUpdate(update({ topic: 3 }), BOT);
    expect(
      privateTopic.kind === 'message' && privateTopic.message.address.threadId,
    ).toBe('3');
  });

  it('keeps /start for the link flow, in a private chat only', () => {
    const token = 'A'.repeat(43);
    expect(kindOf(update({ text: `/start ${token}` }))).toBe(
      'ignored:start_command',
    );
    expect(parseTelegramStart(update({ text: `/start ${token}` }))).toEqual({
      updateId: '900',
      chatId: String(PERSON),
      senderId: String(PERSON),
      payload: token,
    });
    expect(
      parseTelegramStart(update({ chat: group, text: `/start ${token}` })),
    ).toBeNull();
  });

  it('removes the bot’s own handle from the text the Orchestrator reads', () => {
    expect(
      prepareTelegramText('@UnstoppableBot  check @alice’s PR', BOT.username),
    ).toBe('check @alice’s PR');
  });

  it('sends each note as its own leading paragraph the computer can drop (CAN-10498)', () => {
    // The computer drops these before matching a Bot's name, keyed on the
    // shared prefix and the closing bracket, never on their wording.
    for (const note of [TELEGRAM_GROUP_NOTE, TELEGRAM_ATTACHMENT_NOTE]) {
      expect(note.startsWith(TELEGRAM_NOTE_PREFIX)).toBe(true);
      expect(note.endsWith(']')).toBe(true);
      expect(note).not.toContain('\n\n');
    }
    const copy = createTelegramCopy({
      product: 'Unstoppable Code',
      origin: 'https://web.test',
    });
    expect(
      copy
        .compose('design, hi', {
          kind: 'mention',
          threadReply: false,
          fileCount: 1,
        })
        .split('\n\n'),
    ).toEqual([TELEGRAM_GROUP_NOTE, TELEGRAM_ATTACHMENT_NOTE, 'design, hi']);
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

describe('rendering', () => {
  it('turns Markdown into Telegram HTML with every value escaped', () => {
    const html = markdownToTelegramHtml(
      [
        '## Summary',
        '**2 checks** fail in `ci <lint>` & <script>alert(1)</script>',
        '- see [the run](https://github.com/acme/app/actions/runs/1)',
        '- [github.com](https://evil.example/phish)',
        '```ts',
        'const a = 1 < 2;',
        '```',
      ].join('\n'),
    );
    expect(html).toContain('<b>Summary</b>');
    expect(html).toContain('<b>2 checks</b>');
    expect(html).toContain('<code>ci &lt;lint&gt;</code>');
    expect(html).toContain('&amp; &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain(
      '<a href="https://github.com/acme/app/actions/runs/1">the run</a>',
    );
    // Link text that names another host shows the real address instead.
    expect(html).not.toContain('<a href="https://evil.example/phish">');
    expect(html).toContain('https://evil.example/phish');
    expect(html).toContain(
      '<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>',
    );
    expect(html).not.toMatch(/<script/);
  });

  it('splits a long reply at 4,096 characters with balanced tags', () => {
    const paragraph = `<b>${'word '.repeat(300)}</b>`;
    const html = Array.from({ length: 8 }, () => paragraph).join('\n');
    const parts = splitTelegramHtml(html);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(4_096);
      const opened = (part.match(/<b>/g) ?? []).length;
      const closed = (part.match(/<\/b>/g) ?? []).length;
      expect(opened).toBe(closed);
    }
    expect(
      parts
        .join('')
        .replace(/<\/?b>/g, '')
        .replace(/\s+/g, ''),
    ).toBe(html.replace(/<\/?b>/g, '').replace(/\s+/g, ''));
  });

  it('words the unlinked sender’s notice with labels that exist', () => {
    const copy = createTelegramCopy({
      product: 'Unstoppable Code',
      origin: 'https://web.test',
    });
    expect(copy.setupNotice({ kind: 'connect' }, 'dm')).toBe(
      'This Telegram account isn\'t connected to a computer yet. In Unstoppable Code, go to <a href="https://web.test/account/integrations">Settings → Connections</a> and select Connect next to Telegram.',
    );
    expect(copy.offline('Studio <Mac>', 'dm')).toContain('Studio &lt;Mac&gt;');
  });
});

// ---------------------------------------------------------------------------
// Egress
// ---------------------------------------------------------------------------

describe('egress', () => {
  const dm = {
    conversationId: String(PERSON),
    threadId: 'main',
    messageId: '77',
    senderId: String(PERSON),
  };
  const inGroup = {
    conversationId: String(GROUP),
    threadId: '15',
    messageId: '88',
    senderId: String(PERSON),
  };

  it('answers a group mention as a reply in its topic, as HTML', async () => {
    const telegram = fakeTelegram();
    const result = await adapterWith(telegram.api).reply.postKeyed(
      CREDENTIAL,
      inGroup,
      '<b>done</b>',
      'key',
      AUTHOR,
    );
    expect(result).toEqual({ ok: true, ref: '500' });
    expect(telegram.calls).toEqual([
      expect.objectContaining({
        method: 'sendMessage',
        body: expect.objectContaining({
          chat_id: String(GROUP),
          text: '<b>done</b>',
          parse_mode: 'HTML',
          message_thread_id: 15,
          reply_parameters: {
            message_id: 88,
            allow_sending_without_reply: true,
          },
        }),
      }),
    ]);
    expect(isTelegramGroupChat(String(GROUP))).toBe(true);
  });

  it('sends a group mention’s status to the sender’s private chat, never the group', async () => {
    const telegram = fakeTelegram();
    await adapterWith(telegram.api).dispatch.postPrivate(
      CREDENTIAL,
      inGroup,
      'notice',
      'thread',
    );
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]?.body.chat_id).toBe(String(PERSON));
    expect(telegram.calls[0]?.body).not.toHaveProperty('reply_parameters');
  });

  it('shows typing and the 👀 mark while working, and clears the mark', async () => {
    const telegram = fakeTelegram();
    const adapter = adapterWith(telegram.api);
    await adapter.dispatch.setWorking(CREDENTIAL, dm, null);
    await adapter.dispatch.mark(CREDENTIAL, dm, 'pending');
    await adapter.reply.clearPending(CREDENTIAL, dm);
    expect(telegram.calls.map((call) => [call.method, call.body])).toEqual([
      ['sendChatAction', { chat_id: String(PERSON), action: 'typing' }],
      [
        'setMessageReaction',
        {
          chat_id: String(PERSON),
          message_id: 77,
          reaction: [{ type: 'emoji', emoji: '👀' }],
        },
      ],
      [
        'setMessageReaction',
        { chat_id: String(PERSON), message_id: 77, reaction: [] },
      ],
    ]);
  });

  it('splits a long reply into paced messages, the first one only replying', async () => {
    const telegram = fakeTelegram();
    const long = `<i>${'x'.repeat(5_000)}</i>`;
    const result = await adapterWith(telegram.api).reply.postKeyed(
      CREDENTIAL,
      inGroup,
      long,
      'key',
      AUTHOR,
    );
    expect(result.ok).toBe(true);
    expect(telegram.calls.length).toBe(2);
    expect(telegram.calls[0]?.body).toHaveProperty('reply_parameters');
    expect(telegram.calls[1]?.body).not.toHaveProperty('reply_parameters');
    // 20 a minute in a group: three seconds apart.
    expect((telegram.calls[1]?.at ?? 0) - (telegram.calls[0]?.at ?? 0)).toBe(
      3_000,
    );
  });

  it('reads Telegram’s errors as the core expects', async () => {
    const answers: Record<string, { status: number; body: unknown }> = {
      sendMessage: {
        status: 429,
        body: {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 7',
          parameters: { retry_after: 7 },
        },
      },
      sendChatAction: {
        status: 403,
        body: { ok: false, error_code: 403, description: 'Forbidden' },
      },
    };
    const telegram = fakeTelegram(
      (method) => answers[method] ?? answers.sendMessage!,
    );
    const adapter = adapterWith(telegram.api);
    expect(
      await adapter.reply.postKeyed(CREDENTIAL, dm, 'hi', 'key', AUTHOR),
    ).toEqual({
      ok: false,
      error: CHANNEL_RATE_LIMITED,
      retryAfterMs: 7_000,
    });
    const typing = await adapter.dispatch.setWorking(CREDENTIAL, dm, null);
    expect(typing).toEqual({ ok: false, error: TELEGRAM_ERRORS.forbidden });
    expect(adapter.reply.isPermanent(TELEGRAM_ERRORS.forbidden)).toBe(true);
    expect(adapter.dispatch.classifyFailure(TELEGRAM_ERRORS.network)).toBe(
      'unknown',
    );
    expect(adapter.dispatch.classifyFailure(CHANNEL_RATE_LIMITED)).toBe(
      'transient',
    );
    // The token rides only in the request path.
    expect(telegram.urls[0]).toBe(
      `https://api.telegram.test/bot${CONFIG.token}/sendMessage`,
    );
  });
});

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------

const sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const COMPUTER = {
  agentRemoteIdentityId: 31,
  remoteId: '0f6f7a1c-0000-4000-8000-000000000031',
  paired: true,
};

interface LinkWorld {
  readonly attempts: (ChannelLinkAttempt & { consumedAt: Date | null })[];
  readonly commits: ChannelLinkCommit[];
  readonly start: Parameters<typeof startTelegramLink>[1];
  readonly complete: TelegramLinkCompleteDeps;
  /** The flag for the account; read live by both flows. */
  readonly flag: { on: boolean };
  /** Active links by Telegram sender, as the commit leaves them. */
  readonly links: Map<string, { userId: number; linkedAt: Date }>;
}

function linkWorld(): LinkWorld {
  const attempts: (ChannelLinkAttempt & { consumedAt: Date | null })[] = [];
  const commits: ChannelLinkCommit[] = [];
  const flag = { on: true };
  const links = new Map<string, { userId: number; linkedAt: Date }>();
  const start: Parameters<typeof startTelegramLink>[1] = {
    config: () => CONFIG,
    gateEnabled: () => Promise.resolve(flag.on),
    findComputer: (_userId, lookup) =>
      Promise.resolve(lookup.remoteId === COMPUTER.remoteId ? COMPUTER : null),
    countPending: () =>
      Promise.resolve(attempts.filter((a) => a.consumedAt === null).length),
    attempts: {
      create: (attempt: NewChannelLinkAttempt): Promise<void> => {
        attempts.push({
          ...attempt,
          id: attempts.length + 1,
          consumedAt: null,
        });
        return Promise.resolve();
      },
    },
  };
  const complete: TelegramLinkCompleteDeps = {
    config: () => CONFIG,
    attempts: {
      consume: (channel, stateHash, now) => {
        const found = attempts.find(
          (a) =>
            a.channel === channel &&
            a.stateHash === stateHash &&
            a.consumedAt === null &&
            a.expiresAt.getTime() > now.getTime(),
        );
        if (found === undefined) return Promise.resolve(null);
        found.consumedAt = now;
        return Promise.resolve(found);
      },
    },
    loadAccount: (userId) =>
      Promise.resolve({
        externalId: `user-ext-${userId}`,
        active: true,
        label: `u${userId}•••@example.test`,
      }),
    gateEnabledFor: () => Promise.resolve(flag.on),
    findComputer: () => Promise.resolve(COMPUTER),
    computerName: () => Promise.resolve('MacBook Pro'),
    activeLink: (_botId, senderId) => {
      const link = links.get(senderId);
      return Promise.resolve(
        link === undefined ? null : { ...link, computerName: 'MacBook Pro' },
      );
    },
    consumedAttempt: (stateHash) => {
      const found = attempts.find(
        (a) => a.stateHash === stateHash && a.consumedAt !== null,
      );
      return Promise.resolve(
        found?.consumedAt == null
          ? null
          : { userId: found.userId, consumedAt: found.consumedAt },
      );
    },
    identity: () =>
      ({
        brand: 'unstoppable-code',
        issuer: { issuerUrl: 'https://web.test' },
        resources: { tasks: 'https://web.test/mcp/tasks' },
      }) as unknown as OAuthServerIdentity,
    catalog: [] as PolicyToolCatalog,
    ensureClient: () => Promise.resolve(),
    // The refusal itself is `commitChannelLinkInTx`'s, pinned below.
    commit: (commit) => {
      const held = links.get(commit.externalUserId);
      if (held !== undefined && held.userId !== commit.userId)
        return Promise.resolve({
          ok: false as const,
          reason: 'linked_elsewhere' as const,
        });
      commits.push(commit);
      links.set(commit.externalUserId, {
        userId: commit.userId,
        linkedAt: commit.now,
      });
      return Promise.resolve({
        ok: true as const,
        linkExternalId: 'link-1',
        superseded: 0,
      });
    },
  };
  return { attempts, commits, start, complete, flag, links };
}

function tokenOf(url: string): string {
  return new URL(url).searchParams.get('start') ?? '';
}

describe('a reply from a named Bot (CAN-10496)', () => {
  const dm = {
    conversationId: String(PERSON),
    threadId: 'main',
    messageId: '77',
    senderId: String(PERSON),
  };
  const inGroup = {
    conversationId: String(GROUP),
    threadId: '15',
    messageId: '88',
    senderId: String(PERSON),
  };
  const bot = (name: string): ChannelPostAuthor => ({
    userId: 7,
    agent: { kind: 'bot', name },
  });

  async function sentTexts(
    author: ChannelPostAuthor,
    html: string,
    target = inGroup,
  ): Promise<string[]> {
    const telegram = fakeTelegram();
    const result = await adapterWith(telegram.api).reply.postKeyed(
      CREDENTIAL,
      target,
      html,
      'key',
      author,
    );
    expect(result.ok).toBe(true);
    return telegram.calls.map((call) => String(call.body.text));
  }

  async function editedText(
    author: ChannelPostAuthor,
    html: string,
  ): Promise<unknown> {
    const telegram = fakeTelegram();
    const result = await adapterWith(telegram.api).reply.editPosted(
      CREDENTIAL,
      dm,
      '500',
      html,
      author,
    );
    expect(result.ok).toBe(true);
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]?.method).toBe('editMessageText');
    return telegram.calls[0]?.body.text;
  }

  it('starts the post and every edit of it with the Bot’s name in bold', async () => {
    expect(await sentTexts(bot('Design'), 'done', dm)).toEqual([
      '<b>Design</b>\ndone',
    ]);
    expect(
      await editedText(bot('Design'), 'done\n\n<b>Status:</b> Finished'),
    ).toBe('<b>Design</b>\ndone\n\n<b>Status:</b> Finished');
  });

  it('escapes the name, keeps it on one line and cuts it by code points', async () => {
    const [text] = await sentTexts(
      bot('  <i>Fix</i> &\n<a href="x">Ops</a>  🎨 '),
      'hi',
    );
    expect(text).toBe(
      '<b>&lt;i&gt;Fix&lt;/i&gt; &amp; &lt;a href="x"&gt;Ops&lt;/a&gt; 🎨</b>\nhi',
    );
    expect(
      await sentTexts(bot('De\u0000si\u0085gn\u202E\u2066 Ops\u0007'), 'hi'),
    ).toEqual(['<b>De si gn Ops</b>\nhi']);
    const long = await sentTexts(bot(`${'n'.repeat(79)}🎨🎨`), 'hi');
    expect(long).toEqual([`<b>${'n'.repeat(79)}🎨</b>\nhi`]);
  });

  it('counts the name line inside the 4,096 split', async () => {
    const body = 'x'.repeat(4_096 - 3);
    expect(await sentTexts(AUTHOR, body)).toEqual([body]);
    const parts = await sentTexts(bot('Design'), body);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.startsWith('<b>Design</b>\n')).toBe(true);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(4_096);
    expect(parts.join('').replace('<b>Design</b>\n', '')).toBe(body);
  });

  it('leaves Orchestrator posts and edits byte for byte as they were', async () => {
    const orchestrator: ChannelPostAuthor = {
      userId: 7,
      agent: { kind: 'orchestrator', imageUrl: 'https://img.test/o.png' },
    };
    const long = `<i>${'x'.repeat(5_000)}</i>`;
    for (const author of [
      AUTHOR,
      orchestrator,
      bot(' \n '),
      bot('\u200B\u200F\uFEFF'),
    ]) {
      expect(await sentTexts(author, '<b>done</b>')).toEqual(['<b>done</b>']);
      expect(await sentTexts(author, long)).toEqual(splitTelegramHtml(long));
      expect(await editedText(author, 'done')).toBe('done');
    }
  });

  it('never names the Bot on a setup or status notice', async () => {
    const telegram = fakeTelegram();
    const adapter = adapterWith(telegram.api);
    await adapter.dispatch.postPrivate(CREDENTIAL, inGroup, 'notice', 'thread');
    await adapter.dispatch.postKeyed(
      CREDENTIAL,
      dm,
      'notice',
      'key',
      bot('Design'),
    );
    expect(telegram.calls.map((call) => call.body.text)).toEqual([
      'notice',
      'notice',
    ]);
  });
});

describe('linking', () => {
  const now = new Date('2026-12-03T12:00:00Z');

  it('makes a single-use, ten-minute token bound to the account and computer, storing only its hash', async () => {
    const world = linkWorld();
    const started = await startTelegramLink(
      { userId: 7, sessionId: null, remoteId: COMPUTER.remoteId, now },
      world.start,
    );
    if (!('ok' in started) || !started.ok) throw new Error('should start');
    expect(started.url).toMatch(
      /^https:\/\/t\.me\/UnstoppableBot\?start=[A-Za-z0-9_-]{43}$/,
    );
    const token = tokenOf(started.url);
    expect(world.attempts).toEqual([
      expect.objectContaining({
        channel: 'telegram',
        flow: 'deep_link',
        stateHash: sha256(token),
        userId: 7,
        realm: BOT.botId,
        agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
        expiresAt: new Date(now.getTime() + 10 * 60_000),
      }),
    ]);
    expect(JSON.stringify(world.attempts)).not.toContain(token);
    expect(started.expiresAt).toBe('2026-12-03T12:10:00.000Z');
  });

  it('refuses a computer that isn’t the account’s, and is unavailable with the flag off', async () => {
    const world = linkWorld();
    expect(
      await startTelegramLink(
        { userId: 7, sessionId: null, remoteId: 'someone-elses', now },
        world.start,
      ),
    ).toEqual({ ok: false, reason: 'computer_not_paired' });
    world.flag.on = false;
    expect(
      await startTelegramLink(
        { userId: 7, sessionId: null, remoteId: COMPUTER.remoteId, now },
        world.start,
      ),
    ).toEqual({ unavailable: true });
    expect(world.attempts).toEqual([]);
  });

  it('links the update’s sender to the token’s account once', async () => {
    const world = linkWorld();
    const started = await startTelegramLink(
      { userId: 7, sessionId: null, remoteId: COMPUTER.remoteId, now },
      world.start,
    );
    if (!('ok' in started) || !started.ok) throw new Error('should start');
    const start = {
      updateId: '901',
      chatId: String(PERSON),
      senderId: String(PERSON),
      payload: tokenOf(started.url),
    };
    expect(await completeTelegramLink(start, world.complete, now)).toEqual({
      kind: 'linked',
      computerName: 'MacBook Pro',
      accountLabel: 'u7•••@example.test',
    });
    expect(world.commits).toEqual([
      expect.objectContaining({
        channel: 'telegram',
        realm: BOT.botId,
        externalUserId: String(PERSON),
        userId: 7,
        computer: {
          agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
          remoteId: COMPUTER.remoteId,
        },
      }),
    ]);
    // Someone else with the same token, or a replay: nothing more is linked.
    const replay = await completeTelegramLink(
      { ...start, updateId: '902', senderId: '666', chatId: '666' },
      world.complete,
      now,
    );
    expect(replay).toEqual({ kind: 'expired' });
    expect(world.commits).toHaveLength(1);
  });

  it('links nothing for an expired, malformed or unknown token, or with the flag off', async () => {
    const world = linkWorld();
    const started = await startTelegramLink(
      { userId: 7, sessionId: null, remoteId: COMPUTER.remoteId, now },
      world.start,
    );
    if (!('ok' in started) || !started.ok) throw new Error('should start');
    const start = {
      updateId: '903',
      chatId: String(PERSON),
      senderId: String(PERSON),
      payload: tokenOf(started.url),
    };
    const later = new Date(now.getTime() + 10 * 60_000 + 1);
    expect(await completeTelegramLink(start, world.complete, later)).toEqual({
      kind: 'expired',
    });
    expect(
      await completeTelegramLink(
        { ...start, payload: 'short' },
        world.complete,
        now,
      ),
    ).toEqual({ kind: 'expired' });
    expect(
      await completeTelegramLink(
        { ...start, payload: 'B'.repeat(43) },
        world.complete,
        now,
      ),
    ).toEqual({ kind: 'expired' });
    world.flag.on = false;
    expect(await completeTelegramLink(start, world.complete, now)).toEqual({
      kind: 'unavailable',
    });
    expect(world.commits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Review hardening: identity takeover, redelivery, split replies, the webhook
// body and unserved jobs
// ---------------------------------------------------------------------------

describe('a Telegram account already linked elsewhere', () => {
  const now = new Date('2026-12-03T12:00:00Z');

  async function startFor(world: LinkWorld, userId: number): Promise<string> {
    const started = await startTelegramLink(
      { userId, sessionId: null, remoteId: COMPUTER.remoteId, now },
      world.start,
    );
    if (!('ok' in started) || !started.ok) throw new Error('should start');
    return tokenOf(started.url);
  }

  it('is never moved by someone else’s deep link, and the reply names the account', async () => {
    const world = linkWorld();
    const mine = await startFor(world, 7);
    const linked = await completeTelegramLink(
      {
        updateId: '1',
        chatId: String(PERSON),
        senderId: String(PERSON),
        payload: mine,
      },
      world.complete,
      now,
    );
    expect(linked).toMatchObject({
      kind: 'linked',
      accountLabel: 'u7•••@example.test',
    });
    // Another account's token, tapped by the same Telegram account.
    const theirs = await startFor(world, 99);
    expect(
      await completeTelegramLink(
        {
          updateId: '2',
          chatId: String(PERSON),
          senderId: String(PERSON),
          payload: theirs,
        },
        world.complete,
        now,
      ),
    ).toEqual({ kind: 'linked_elsewhere' });
    expect(world.links.get(String(PERSON))?.userId).toBe(7);
    expect(world.commits).toHaveLength(1);
  });

  it('answers a redelivered /start only for the token that linked', async () => {
    const world = linkWorld();
    const token = await startFor(world, 7);
    const start = {
      updateId: '3',
      chatId: String(PERSON),
      senderId: String(PERSON),
      payload: token,
    };
    await completeTelegramLink(start, world.complete, now);
    expect(await completeTelegramLink(start, world.complete, now)).toEqual({
      kind: 'already_linked',
      computerName: 'MacBook Pro',
      accountLabel: 'u7•••@example.test',
    });
    // A recently linked sender with some other unknown token isn't told so.
    expect(
      await completeTelegramLink(
        { ...start, payload: 'C'.repeat(43) },
        world.complete,
        now,
      ),
    ).toEqual({ kind: 'expired' });
  });

  it('is refused inside the link transaction, before anything is written', async () => {
    const writes: string[] = [];
    const tx = {
      $executeRaw: () => Promise.resolve(1),
      oAuthClient: {
        findUnique: () => Promise.resolve({ id: 5, isEnabled: true }),
      },
      channelAccountLink: {
        findMany: () => Promise.resolve([{ id: 1, userId: 99 }]),
        create: () => {
          writes.push('create');
          return Promise.resolve({ externalId: 'x' });
        },
        updateMany: () => {
          writes.push('updateMany');
          return Promise.resolve({ count: 1 });
        },
        findUnique: () => Promise.resolve(null),
      },
    };
    const { commitChannelLinkInTx } =
      await import('@/lib/messaging-channels/channel-links');
    const result = await commitChannelLinkInTx(
      tx as unknown as Parameters<typeof commitChannelLinkInTx>[0],
      {
        channel: 'telegram',
        realm: BOT.botId,
        realmName: BOT.username,
        externalUserId: String(PERSON),
        userId: 7,
        userExternalId: 'user-ext-7',
        computer: { agentRemoteIdentityId: 31, remoteId: COMPUTER.remoteId },
        connection: {
          brand: 'unstoppable-code',
          resourceUrl: 'https://web.test/mcp/tasks',
          issuerUrl: 'https://web.test',
          redirectUri: 'https://t.me/UnstoppableBot',
          policy: {} as never,
          catalog: [],
        },
        now,
      },
    );
    expect(result).toEqual({ ok: false, reason: 'linked_elsewhere' });
    expect(writes).toEqual([]);
  });
});

describe('a long reply whose later part fails', () => {
  const inGroup = {
    conversationId: String(GROUP),
    threadId: 'main',
    messageId: '88',
    senderId: String(PERSON),
  };
  const long = `<i>${'y'.repeat(9_000)}</i>`;

  it('waits out a short rate limit and goes on, sending the first part once', async () => {
    let limited = false;
    const telegram = fakeTelegram((_method, call) => {
      if (call === 2 && !limited) {
        limited = true;
        return {
          status: 429,
          body: { ok: false, error_code: 429, parameters: { retry_after: 2 } },
        };
      }
      return {
        status: 200,
        body: { ok: true, result: { message_id: 500 + call } },
      };
    });
    const result = await adapterWith(telegram.api).reply.postKeyed(
      CREDENTIAL,
      inGroup,
      long,
      'key',
      AUTHOR,
    );
    expect(result).toEqual({ ok: true, ref: '501' });
    // Three parts and one retry of the limited part; only the first part,
    // which answers the person's message, carries the reply reference.
    expect(telegram.calls.length).toBe(4);
    expect(
      telegram.calls.filter((call) => 'reply_parameters' in call.body),
    ).toHaveLength(1);
    expect(telegram.calls[2]?.body.text).toBe(telegram.calls[1]?.body.text);
  });

  it('ends a permanent failure after the first part as delivered, never repeating it', async () => {
    const telegram = fakeTelegram((_method, call) =>
      call === 1
        ? { status: 200, body: { ok: true, result: { message_id: 600 } } }
        : {
            status: 400,
            body: { ok: false, error_code: 400, description: 'Bad Request' },
          },
    );
    const result = await adapterWith(telegram.api).reply.postKeyed(
      CREDENTIAL,
      inGroup,
      long,
      'key',
      AUTHOR,
    );
    expect(result).toEqual({ ok: true, ref: '600' });
    expect(telegram.calls.length).toBe(2);
  });
});

describe('more hardening', () => {
  it('ignores /start in a group, so its token never reaches the core', () => {
    const parsed = parseTelegramUpdate(
      update({
        chat: { id: GROUP, type: 'supergroup' },
        text: `/start@UnstoppableBot ${'A'.repeat(43)}`,
        entities: [{ type: 'bot_command', offset: 0, length: 21 }],
      }),
      BOT,
    );
    expect(parsed).toEqual({ kind: 'ignored', reason: 'start_command' });
  });

  it('shows a very long link as text and keeps every part within the limit', () => {
    const url = `https://example.com/${'p'.repeat(2_000)}`;
    const html = markdownToTelegramHtml(
      `see [the page](${url}) ${'z '.repeat(3_000)}`,
    );
    expect(html).not.toContain('<a href');
    for (const part of splitTelegramHtml(html)) {
      expect(part.length).toBeLessThanOrEqual(4_096);
    }
  });

  it('checks the secret before reading the body, and caps a body without a length', async () => {
    process.env.TELEGRAM_BOT_TOKEN = CONFIG.token;
    process.env.TELEGRAM_BOT_USERNAME = BOT.username;
    process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
    const { handleTelegramWebhook, readBoundedBody } =
      await import('@/lib/telegram/webhook');
    let read = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read = true;
          controller.enqueue(new Uint8Array(1024));
        },
      },
      { highWaterMark: 0 },
    );
    const refused = await handleTelegramWebhook(
      new Request('https://web.test/api/v1/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong' },
        body,
        duplex: 'half',
      } as RequestInit),
    );
    expect(refused.status).toBe(401);
    expect(read).toBe(false);
    // An endless body with no Content-Length stops at the cap.
    let chunks = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    expect(
      await readBoundedBody(
        new Request('https://web.test/x', {
          method: 'POST',
          body: endless,
          duplex: 'half',
        } as RequestInit),
        256 * 1024,
      ),
    ).toBeNull();
    expect(chunks).toBeLessThan(10);
  });

  it('waits on a job whose channel this process has no workers for', async () => {
    const { ChannelDispatchSubscriber } =
      await import('@/worker/channel-consumers');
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
    await (
      subscriber as unknown as {
        handle(job: unknown, context: unknown): Promise<void>;
      }
    ).handle(
      {
        schemaVersion: 1,
        channel: 'telegram',
        realm: BOT.botId,
        eventKey: '1',
        eventType: 'mention',
      },
      { deliveryAttempt: 1, signal: new AbortController().signal, nack },
    );
    expect(nack).toHaveBeenCalledTimes(1);
  });

  it('names the account in the Connected reply and words a refusal plainly', async () => {
    const { telegramLinkReplyText } = await import('@/lib/telegram/webhook');
    const context = { product: 'Unstoppable Code', origin: 'https://web.test' };
    expect(
      telegramLinkReplyText(
        {
          kind: 'linked',
          computerName: 'MacBook Pro',
          accountLabel: 'a•••@example.test',
        },
        context,
      ),
    ).toContain(
      'Connected to a•••@example.test. Messages you send here now start work on <b>MacBook Pro</b>.',
    );
    expect(
      telegramLinkReplyText({ kind: 'linked_elsewhere' }, context),
    ).toContain('already connected to another Unstoppable Code account');
  });
});
