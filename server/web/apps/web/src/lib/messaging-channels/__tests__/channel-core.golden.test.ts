import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { BOT_SILENCE_TOKEN } from '@canopy/agent-transcript/lib/bot-silence';
import type { PublishResult } from '@canopy/pubsub';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
} from '@canopy/protocol/remote-control/channels';
import { classifyChannelSendRefusal } from '@/lib/messaging-channels/core/dispatch';
import {
  createChannelWorkers,
  type ChannelTableRow,
  type ChannelTableStores,
} from '@/lib/messaging-channels/core/channel-workers';
import type {
  ChannelAdapter,
  ChannelCallResult,
  ChannelMessageKind,
  ChannelPostAuthor,
  ChannelReplyTarget,
  InboundMessage,
} from '@/lib/messaging-channels/core/contract';
import {
  channelCommandId,
  channelPostKey,
  channelTabChatId,
  channelUserMessageId,
  type ChannelEventKey,
} from '@/lib/messaging-channels/core/ids';
import type {
  ChannelDispatchJobBody,
  ChannelEventRecord,
  ChannelReplyJobBody,
} from '@/lib/messaging-channels/core/ingress';
import {
  isFollowUpEligible,
  type ChannelFollowUpWindow,
} from '@/lib/messaging-channels/core/follow-up-window';
import type { ChannelLinkTarget } from '@/lib/messaging-channels/core/link-evaluation';
import type { ChannelOrchestratorMessage } from '@/lib/messaging-channels/core/orchestrator-session';
import type {
  ChannelDispatchInsert,
  ChannelReplyFinalKind,
} from '@/lib/messaging-channels/core/ports';
import { runRelevanceCompetition } from '@/lib/messaging-channels/core/relevance';
import {
  prepareInterestTerms,
  preparePost,
  rankInterestCandidates,
} from '@/lib/messaging-channels/core/interest-match';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const SECRET = 'test-adapter-secret';
const SENDER = 'person-7';
const TEXT = 'please summarize the open pull requests';
const START = Date.parse('2026-12-03T12:00:00Z');
const PUBLISHED: PublishResult = {
  status: 'published',
  eventId: 'p',
  messageId: 'p',
};
const KEY: ChannelEventKey = {
  channel: 'test',
  realm: 'bot-1',
  eventKey: 'update-1',
};
const ADDRESS = {
  channel: 'test' as const,
  realm: 'bot-1',
  conversationId: 'chat-42',
  threadId: 'msg-1',
  senderId: SENDER,
};
const TARGET: ChannelReplyTarget = {
  conversationId: 'chat-42',
  threadId: 'msg-1',
  messageId: 'msg-1',
  senderId: SENDER,
};
const OWNER: ChannelPostAuthor = {
  userId: 42,
  agent: { kind: 'orchestrator' },
};

interface StoredEvent {
  readonly record: ChannelEventRecord;
  readonly native: ChannelTableRow;
  publishedAt: Date | null;
  sendStartedAt: Date | null;
  statusPostedAt: Date | null;
  completedAt: Date | null;
  outcome: string | null;
  sent: ChannelDispatchInsert | null;
  finalKind: ChannelReplyFinalKind | null;
  finalPostedAt: Date | null;
  repliedAt: Date | null;
}

const NO_FOLLOW_UPS: ChannelFollowUpWindow = { open: null, anchor: null };
let followUps = NO_FOLLOW_UPS;
let clock = START;
let events: StoredEvent[] = [];
let posts: unknown[][] = [];
let notices = new Map<string, Date>();
let sends: ChannelOrchestratorMessage[] = [];
let answer: RemoteControlChatMessage[] = [];
let sessions = 0;
let dispatchJobs: ChannelDispatchJobBody[] = [];
let replyJobs: ChannelReplyJobBody[] = [];
let completed: unknown[] = [];
let logs: unknown[] = [];
let target: ChannelLinkTarget;
let sendRejection: string | null = null;
let enabled: () => Promise<boolean>;
let publish: () => Promise<PublishResult>;

const post = async (...entry: unknown[]): Promise<ChannelCallResult> => {
  posts.push(entry);
  return { ok: true, ref: 'posted' };
};
const quiet = async (): Promise<ChannelCallResult> => ({ ok: true, ref: null });
const unexpected = async (): Promise<never> => {
  throw new Error('not part of these flows');
};
const sign = (body: string): string =>
  createHmac('sha256', SECRET).update(body).digest('hex');

const adapter: ChannelAdapter<string> = {
  id: 'test',
  capabilities: {
    threads: 'none',
    groups: false,
    historyRead: false,
    editMessages: false,
    maxMessageChars: 2_000,
    workingIndicator: 'typing',
  },
  linking: 'code',
  ingress: {
    verify: (headers, rawBody) =>
      headers.get('x-test-signature') === sign(rawBody)
        ? { ok: true }
        : { ok: false, reason: 'bad_signature' },
    parse: (rawBody) => {
      const { challenge, ...fields } = JSON.parse(rawBody);
      return challenge === undefined
        ? { kind: 'message', message: inbound(fields) }
        : { kind: 'challenge', body: challenge };
    },
  },
  prepareText: (raw) => raw.replace(/^@bot\s*/, '').trim(),
  copy: {
    stale: () => 'missed',
    offline: (name) => `${name} is offline`,
    threadRefused: () => 'refused',
    desktopRefused: () => 'desktop refused',
    busy: () => 'busy',
    gaveUp: () => 'gave up',
    greeting: () => 'hello',
    setupNotice: (notice) => `notice:${notice.kind}`,
    compose: (prepared) => prepared,
    sessionTitle: () => null,
    replyBodyMax: 2_000,
    statusLineMax: 200,
    render: (markdown) => ({ body: markdown, truncated: false }),
    truncationNote: () => '(cut)',
    handoffNote: () => 'task',
    handoffTitle: (title) => title,
    mentionPrefix: () => '',
    approval: () => 'waiting for approval',
    status: (_target, _surface, kind) => `status:${kind}`,
    statusLine: (raw) => raw,
    cardText: (base) => base,
    cardBase: (text) => text,
    trackingLine: (kind) => kind,
    trackingExpiredPost: () => 'expired',
    trackingTurnStopped: () => 'stopped',
  },
  dispatch: {
    postPrivate: (_token, _target, text) => post('private', text),
    postKeyed: (_token, to, text, key, author) =>
      post('public', text, key, author, to),
    findKeyed: async () => 'not_found',
    mark: quiet,
    setWorking: quiet,
    classifyFailure: () => 'transient',
    isWorkingUnavailable: () => false,
  },
  reply: {
    postKeyed: (_token, to, text, key, author) =>
      post('reply', text, key, author, to),
    findPosted: async () => ({ found: false }),
    editPosted: unexpected,
    clearPending: quiet,
    endWorking: quiet,
    isUnknownDelivery: () => false,
    isPermanent: () => false,
    isPermanentEdit: () => false,
    isWorkingUnavailable: () => false,
  },
};

const find = (key: ChannelEventKey): StoredEvent | undefined =>
  events.find(
    ({ record }) =>
      record.channel === key.channel &&
      record.realm === key.realm &&
      record.eventKey === key.eventKey,
  );
const stored = (key: ChannelEventKey): StoredEvent => {
  const event = find(key);
  if (event === undefined) throw new Error(`no event ${key.eventKey}`);
  return event;
};
const targetOf = (row: ChannelTableRow): ChannelReplyTarget => ({
  conversationId: row.conversationId,
  threadId: row.threadId,
  messageId: row.messageId,
  senderId: row.senderId,
});

const stores: ChannelTableStores<ChannelTableRow> = {
  events: {
    insert: async (record) => {
      if (find(record) !== undefined) return 'duplicate';
      events.push({
        record,
        native: { ...record, id: BigInt(events.length + 1) },
        publishedAt: null,
        sendStartedAt: null,
        statusPostedAt: null,
        completedAt: null,
        outcome: null,
        sent: null,
        finalKind: null,
        finalPostedAt: null,
        repliedAt: null,
      });
      return 'inserted';
    },
    markPublished: async (key, at) => {
      stored(key).publishedAt = at;
    },
  },
  dispatchEvents: {
    load: async (key) => {
      const event = stored(key);
      return {
        eventType: event.record.kind,
        eventTime: event.record.eventTime,
        target: targetOf(event.native),
        textEnc: event.record.textEnc,
        keyVersion: event.record.keyVersion,
        fileCount: event.record.fileCount,
        abandonedAt: null,
        dispatchAttempts: 0,
        dispatchSendStartedAt: event.sendStartedAt,
        statusPostedAt: event.statusPostedAt,
        dispatchCompletedAt: event.completedAt,
        native: event.native,
      };
    },
    claim: async (key, token) =>
      stored(key).completedAt === null
        ? { ok: true, token, attempts: 1 }
        : { ok: false, reason: 'completed' },
    release: async () => undefined,
    markSendStarted: async (key, _token, now) => {
      stored(key).sendStartedAt = now;
      return 'ok';
    },
    reserveStatusPost: async (key, _token, now) => {
      stored(key).statusPostedAt = now;
      return 'reserved';
    },
    clearStatusPost: async (key) => {
      stored(key).statusPostedAt = null;
    },
    complete: async (key, _token, outcome, now) => {
      Object.assign(stored(key), { completedAt: now, outcome });
      return 'ok';
    },
  },
  dispatches: {
    hasMapping: async (key) => stored(key).sent !== null,
    insertMapping: async (key, _token, insert) => {
      stored(key).sent = insert;
      return 'inserted';
    },
  },
  notices: {
    reserve: async (row, _reason, now) => {
      const last = notices.get(row.senderId);
      if (last !== undefined && +now - +last < 86_400_000)
        return { reserved: false };
      notices.set(row.senderId, now);
      return { reserved: true, previous: null };
    },
    revert: unexpected,
  },
  followUps: {
    isEligible: async ({ eventTime }) =>
      isFollowUpEligible(followUps, eventTime),
    stopConversation: unexpected,
    settleAmbientOwner: unexpected,
  },
  replies: {
    load: async (key) => {
      const { native, sent, ...event } = stored(key);
      if (sent === null) return null;
      return {
        ...sent,
        id: native.id,
        target: targetOf(native),
        finalKind: event.finalKind,
        finalReservedAt: null,
        finalPostedAt: event.finalPostedAt,
        finalMessageRef: null,
        finalCardBase: null,
        approvalReservedAt: null,
        pendingMarkedAt: null,
        resultExpectedAt: null,
        resultMessageId: null,
        resultKind: null,
        resultReservedAt: null,
        resultPostedAt: null,
        platformRetryAt: null,
        replyCompletedAt: event.repliedAt,
        trackingState: null,
        trackingStartedAt: null,
        trackingCardEditedAt: null,
        trackingPostCount: 0,
        native,
      };
    },
    claim: async (key) =>
      stored(key).repliedAt === null
        ? { ok: true, attempts: 1 }
        : { ok: false, reason: 'completed' },
    release: async () => undefined,
    reserveFinal: async (key, _token, kind) => {
      stored(key).finalKind = kind;
      return { result: 'reserved' };
    },
    restampFinal: async () => 'ok',
    confirmFinal: async (key, _token, _ref, now) => {
      stored(key).finalPostedAt = now;
      return 'ok';
    },
    clearFinal: unexpected,
    reserveApproval: unexpected,
    confirmApproval: unexpected,
    clearApproval: unexpected,
    reservePendingMark: async () => 'reserved',
    expectResult: unexpected,
    claimResultMessage: unexpected,
    reserveResult: unexpected,
    restampResult: unexpected,
    confirmResult: unexpected,
    clearResult: unexpected,
    setPlatformRetryAt: unexpected,
    hasOtherWorkingHolder: async () => false,
    complete: async (key, _token, outcome, now) => {
      completed.push(outcome);
      stored(key).repliedAt = now;
      return 'ok';
    },
  },
};

const log = (message: string, meta?: unknown): void => {
  logs.push([message, meta]);
};
const workers = createChannelWorkers(adapter, {
  stores,
  resolve: async (row) =>
    row.senderId === SENDER ? target : { ok: false, reason: 'not_linked' },
  credential: async () => 'bot-token',
  isIngressEnabled: () => enabled(),
  openSession: async () => {
    sessions += 1;
    return {
      ok: true,
      release: () => undefined,
      session: {
        send: async (sent) => {
          const { commandId } = sent;
          if (sendRejection !== null)
            return {
              commandId,
              revision: 0,
              outcome: 'rejected',
              reason: sendRejection,
            };
          sends.push(sent);
          return {
            commandId,
            revision: 1,
            outcome: 'applied',
            delivery: 'accepted',
            worktreeId: 'entry-1',
          };
        },
        turnStatus: async () => ({ state: 'completed', worktreeId: 'entry-1' }),
        readReply: async () => answer,
        readFollowing: async () => null,
        scoreRelevance: async () => null,
      },
    };
  },
  publishDispatch: (job) => {
    dispatchJobs.push(job);
    return publish();
  },
  publishReply: async (job) => {
    replyJobs.push(job);
    return PUBLISHED;
  },
  markConnectionUsed: async () => undefined,
  dispatchActionToolNames: new Set(['DispatchAction']),
  logger: { info: log, warn: log, error: log },
  now: () => new Date(clock),
  sleep: async (ms) => {
    clock += ms;
  },
  newToken: () => '00000000-0000-4000-8000-000000000001',
});

interface Fields {
  readonly eventKey?: string;
  readonly messageId?: string;
  readonly channel?: 'test' | 'slack';
  readonly sender?: string;
  readonly senderRealm?: string;
  readonly kind?: ChannelMessageKind;
  readonly text?: string;
  readonly fileCount?: number;
}

function inbound(fields: Fields = {}): InboundMessage {
  const messageId = fields.messageId ?? 'msg-1';
  return {
    eventKey: fields.eventKey ?? 'update-1',
    address: {
      ...ADDRESS,
      channel: fields.channel ?? 'test',
      threadId: messageId,
      senderId: fields.sender ?? SENDER,
    },
    messageId,
    kind: fields.kind ?? 'direct_message',
    text: fields.text ?? `@bot ${TEXT}`,
    fileCount: fields.fileCount ?? 0,
    sentAt: new Date(clock),
    ...(fields.senderRealm === undefined
      ? {}
      : { senderRealm: fields.senderRealm }),
  };
}

const webhook = (
  body: string,
  signature = sign(body),
): ReturnType<typeof workers.receiveWebhook> =>
  workers.receiveWebhook(new Headers({ 'x-test-signature': signature }), body);
const deliver = async (fields: Fields = {}): Promise<string> =>
  (await webhook(JSON.stringify(fields))).outcome;
const context = (): { deliveryAttempt: number; signal: AbortSignal } => ({
  deliveryAttempt: 1,
  signal: new AbortController().signal,
});
async function dispatchAll(): Promise<void> {
  expect(dispatchJobs.length).toBeGreaterThan(0);
  for (const job of dispatchJobs.splice(0))
    expect(await workers.handleDispatch(job, context())).toBe('ack');
}
const outcomes = (): unknown[] => events.map(({ outcome }) => outcome);

beforeEach(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  clock = START;
  followUps = NO_FOLLOW_UPS;
  events = [];
  posts = [];
  notices = new Map();
  sends = [];
  answer = [];
  sessions = 0;
  dispatchJobs = [];
  replyJobs = [];
  completed = [];
  logs = [];
  sendRejection = null;
  target = {
    ok: true,
    userId: 42,
    linkId: 9,
    connection: { id: 3, externalId: 'conn-ext' },
    desktop: {
      remoteId: '11111111-1111-4111-8111-111111111111',
      relayDeviceId: 'relay-1',
      name: 'Work laptop',
      online: true,
    },
  };
  enabled = async () => true;
  publish = async () => PUBLISHED;
});

afterEach(() => {
  const exposed = inspect([logs, dispatchJobs, replyJobs], { depth: 8 });
  expect(exposed).not.toContain(TEXT);
  expect(exposed).not.toContain(SENDER);
});

it('an untagged reply is answered for 24 hours after the last post, and not later or once stopped', async () => {
  const day = 86_400_000;
  const answered: string[] = [];
  for (const [reply, open, age] of [
    ['prompt', true, day],
    ['late', true, day + 1],
    ['stopped', false, 60_000],
  ] as const) {
    followUps = { open, anchor: new Date(clock - age) };
    const before = sends.length;
    await deliver({ kind: 'follow_up', eventKey: reply, messageId: reply });
    await dispatchAll();
    if (sends.length > before) answered.push(reply);
  }
  expect(answered).toEqual(['prompt']);
});

it.each(['webhook', 'trusted worker'])(
  'a message from a %s reaches the linked computer once and its answer is posted once, however often each step is redelivered',
  async (source) => {
    const receive = (): Promise<string> =>
      source === 'webhook' ? deliver() : workers.receiveTrustedEvent(inbound());
    expect(await receive()).toBe('published');
    expect(await receive()).toBe('duplicate');
    expect(events).toHaveLength(1);
    expect(events[0]?.publishedAt).toEqual(new Date(START));
    expect(events[0]?.record.textEnc).toEqual(expect.any(String));
    expect(inspect(events, { depth: 8 })).not.toContain(TEXT);

    expect(dispatchJobs).toEqual([
      { schemaVersion: 1, ...KEY, eventType: 'direct_message' },
    ]);
    const [job] = dispatchJobs;
    if (job === undefined) throw new Error('no dispatch job');
    dispatchJobs.push(job);
    await dispatchAll();
    const userMessageId = channelUserMessageId(ADDRESS, 'msg-1');
    expect(sends).toEqual([
      {
        commandId: channelCommandId(KEY),
        chatId: channelTabChatId(ADDRESS),
        userMessageId,
        text: TEXT,
      },
    ]);

    answer = ['thinking out loud', 'Two are open.'].map((text, index) => ({
      messageId: `m-${index}`,
      chatId: 'tab',
      role: 'assistant',
      status: 'complete',
      text,
      createdAtMs: START,
    }));
    expect(replyJobs).toEqual([{ schemaVersion: 1, ...KEY }]);
    const [replyJob] = replyJobs;
    if (replyJob === undefined) throw new Error('no reply job');
    for (let i = 0; i < 2; i += 1)
      expect(await workers.handleReply(replyJob, context())).toBe('ack');
    expect(posts).toEqual([
      ['reply', 'Two are open.', channelPostKey(KEY, 'final'), OWNER, TARGET],
    ]);
    expect(completed).toEqual(['replied']);
  },
);

it('a turn that chose to stay silent is answered with a status, never the silence token', async () => {
  await deliver();
  await dispatchAll();
  answer = [
    {
      messageId: 'm-1',
      chatId: 'tab',
      role: 'assistant',
      status: 'complete',
      text: BOT_SILENCE_TOKEN,
      createdAtMs: START,
    },
  ];
  const [replyJob] = replyJobs;
  if (replyJob === undefined) throw new Error('no reply job');
  expect(await workers.handleReply(replyJob, context())).toBe('ack');
  expect(posts).toHaveLength(1);
  expect(inspect(posts)).not.toContain(BOT_SILENCE_TOKEN);
  expect(completed).toEqual(['turn_stopped']);
});

describe('what a channel accepts', () => {
  it('refuses a forged request, echoes a challenge and stores nothing for either', async () => {
    expect(await webhook(JSON.stringify({}), 'forged')).toMatchObject({
      status: 401,
      body: '',
    });
    expect(await webhook(JSON.stringify({ challenge: 'c-1' }))).toMatchObject({
      status: 200,
      body: 'c-1',
    });
    expect(events).toEqual([]);
  });

  it('drops an unusable message for good, even while enablement cannot be read', async () => {
    enabled = () => Promise.reject(new Error('flag store down'));
    expect(await webhook('{not json')).toMatchObject({
      status: 200,
      outcome: 'ignored:malformed',
    });
    const event = inbound();
    const unreadable = {
      ...event,
      get text(): string {
        throw new Error('adapter bug');
      },
    };
    const bad: InboundMessage[] = [
      inbound({ sender: 'two words' }),
      inbound({ senderRealm: 'x'.repeat(129) }),
      inbound({ fileCount: -1 }),
      inbound({ fileCount: 1.5 }),
      inbound({ fileCount: 2_147_483_648 }),
      inbound({ text: 'x'.repeat(65_537) }),
      { ...event, sentAt: new Date(Number.NaN) },
      unreadable,
    ];
    for (const message of bad)
      expect(await workers.receiveTrustedEvent(message)).toBe('malformed');
    expect(await deliver({ sender: 'two words' })).toBe('ignored:malformed');
    expect(await deliver({ channel: 'slack' })).toBe('ignored:wrong_channel');
    expect(
      await workers.receiveTrustedEvent(inbound({ channel: 'slack' })),
    ).toBe('wrong_channel');
    expect(events).toEqual([]);
  });

  it('stores the largest message it allows, with the realm its sender came from', async () => {
    await deliver({
      fileCount: 2_147_483_647,
      text: 'x'.repeat(65_536),
      senderRealm: 'other-team',
    });
    expect(events[0]?.record).toMatchObject({
      fileCount: 2_147_483_647,
      senderRealm: 'other-team',
      conversationId: 'chat-42',
      senderId: SENDER,
    });
  });

  it('ignores a message while the channel is off and asks for a retry when it cannot tell', async () => {
    enabled = async () => false;
    expect(await deliver()).toBe('ignored:disabled');
    expect(await workers.receiveTrustedEvent(inbound())).toBe('disabled');
    enabled = (): Promise<boolean> =>
      Promise.reject(
        Object.assign(new Error('db unreachable at 10.0.0.5'), {
          code: 'P1001',
        }),
      );
    expect(await webhook(JSON.stringify({}))).toMatchObject({ status: 500 });
    enabled = (): Promise<boolean> => Promise.reject('flag store down');
    expect(await workers.receiveTrustedEvent(inbound())).toBe('error');
    expect(events).toEqual([]);
    expect(logs).toEqual([
      [
        'test_ingress.failed',
        { ...KEY, errorName: 'Error', errorCode: 'P1001' },
      ],
      ['test_ingress.failed', { ...KEY, errorName: 'unknown' }],
    ]);
    expect(inspect(logs, { depth: 8 })).not.toContain('10.0.0.5');
  });

  it('keeps a message pending when its job cannot be queued', async () => {
    publish = () => {
      throw new Error('publisher misconfigured');
    };
    expect(await deliver()).toBe('publish_deferred');
    expect(events[0]?.publishedAt).toBeNull();
  });
});

describe('a message that does not run', () => {
  it.each([
    ['not_linked', 'connect'],
    ['connection_revoked', 'reconnect'],
    ['connection_expired', 'reconnect'],
    ['connection_invalid', 'reconnect'],
    ['desktop_unpaired', 'reconnect'],
    ['not_enabled', 'not_available'],
    ['client_disabled', 'not_available'],
    ['account_inactive', null],
  ] as const)(
    'a sender refused as %s is told privately to %s',
    async (reason, notice) => {
      target = { ok: false, reason };
      await deliver();
      await dispatchAll();
      expect(posts).toEqual(
        notice === null ? [] : [['private', `notice:${notice}`]],
      );
      expect([sessions, replyJobs]).toEqual([0, []]);
    },
  );

  it('repeats the setup notice for every direct message but once a day for mentions', async () => {
    target = { ok: false, reason: 'not_linked' };
    const send = async (kind: ChannelMessageKind, id: number) => {
      await deliver({ kind, eventKey: `e-${id}`, messageId: `m-${id}` });
      await dispatchAll();
      return posts.length;
    };
    expect(await send('direct_message', 1)).toBe(1);
    expect(await send('direct_message', 2)).toBe(2);
    notices.clear();
    expect(await send('mention', 3)).toBe(3);
    expect(await send('mention', 4)).toBe(3);
    clock += 86_400_000;
    expect(await send('mention', 5)).toBe(4);
  });

  it('says a sleeping computer is offline, greets an empty message and leaves ambient chatter alone', async () => {
    await deliver({ text: '@bot' });
    await deliver({ kind: 'ambient', eventKey: 'e-2', messageId: 'm-2' });
    await dispatchAll();
    expect(posts).toEqual([
      ['public', 'hello', channelPostKey(KEY, 'greeting'), OWNER, TARGET],
    ]);
    if (target.ok)
      target = { ...target, desktop: { ...target.desktop, online: false } };
    await deliver({ eventKey: 'e-3', messageId: 'm-3' });
    await dispatchAll();
    expect(posts.slice(1)).toEqual([['private', 'Work laptop is offline']]);
    expect(sessions).toBe(0);
  });

  it("reads a computer's refusal as a channel's own gate only for that channel", async () => {
    const channels = ['slack', 'telegram', 'discord', 'webhook'] as const;
    for (const channel of [...channels, 'test' as const]) {
      for (const gate of channels) {
        const read = (reasons: Record<typeof gate, string>): string =>
          classifyChannelSendRefusal(channel, reasons[gate]);
        const own = channel === gate;
        expect(read(HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS)).toBe(
          own ? 'gate_off' : 'other',
        );
        expect(read(HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS)).toBe(
          own ? 'gate_unavailable' : 'other',
        );
      }
      expect(classifyChannelSendRefusal(channel, undefined)).toBe('other');
      for (const released of [
        'This chat is running a turn. Send your message again when it finishes.',
        'This chat runs background work, which has to end first.',
        'This Bot is still working. Send your message when it finishes.',
        'An agent send to a chat whose turn is running is not queued by this core yet.',
      ])
        expect(classifyChannelSendRefusal(channel, released)).toBe('bot_busy');
    }
    sendRejection = HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS.slack;
    await deliver();
    await dispatchAll();
    expect(outcomes()).toEqual(['send_rejected']);
  });
});

describe('who is asked about a post nobody was mentioned in', () => {
  it('ranks people whose interests add up: an id is enough, a name needs more, loose words never are', () => {
    const interests: Record<
      string,
      Partial<Record<'id' | 'name' | 'phrase', string[]>>
    > = {
      phrases: { phrase: ['deploy pipeline', 'failing', 'do', 'so do'] },
      'a name': { name: ['canopy'] },
      'a name and a phrase': { name: ['canopy'], phrase: ['deploy pipeline'] },
      'words posing as ids': { id: ['deploy pipeline', 'see'] },
      'the same name twice': { name: ['canopy', 'Canopy'] },
      'two names': { name: ['canopy', 'pipeline'] },
      'an issue': { id: ['CAN-9803'] },
      'a longer issue number': { id: ['CAN-980'] },
      'a pull request': { id: ['#12544'], name: ['canopy'] },
      'another pull request': { id: ['#125'] },
    };
    const people = Object.entries(interests).map(([person, terms]) => ({
      person,
      terms: prepareInterestTerms(
        (['id', 'name', 'phrase'] as const).flatMap((kind) =>
          (terms[kind] ?? []).map((text) => ({
            text,
            kind,
          })),
        ),
      ),
    }));
    const ranked = (text: string, limit = 10): string[] =>
      rankInterestCandidates(preparePost(text), people, limit).map(
        ({ person }) => person,
      );
    const text =
      'Why is PR 12544 failing in canopy? See the deploy pipeline for CAN-9803, so do I';
    expect(ranked(text)).toEqual(['a pull request', 'two names', 'an issue']);
    expect(rankInterestCandidates(preparePost(text), people, 1)).toEqual([
      { person: 'a pull request', sum: 1.6 },
    ]);
    for (const form of ['#12544', 'pull 12544'])
      expect(ranked(`look at ${form}`)).toEqual(['a pull request']);
  });

  type Computer =
    | number
    | null
    | 'offline'
    | 'refuses'
    | 'late'
    | 'stuck'
    | 'slow 80';
  const never = new Promise<never>(() => undefined);

  it.each<[string, [Computer, number][], number | null, number, number]>([
    [
      'the best of the first three reachable',
      [
        ['offline', 5],
        [70, 4],
        [90, 3],
        [80, 2],
        [95, 1],
      ],
      2,
      3,
      0,
    ],
    [
      'the closer match on a tied score',
      [
        [80, 1],
        [80, 1.6],
      ],
      1,
      2,
      0,
    ],
    [
      'the first answer on a full tie',
      [
        ['slow 80', 1],
        [80, 1],
      ],
      1,
      2,
      0,
    ],
    [
      'nobody below a score of 60',
      [
        [59, 1],
        [null, 1],
        [101, 1],
      ],
      null,
      3,
      0,
    ],
    ['a score of exactly 60', [[60, 1]], 0, 1, 0],
    [
      'whoever answers within 15 seconds',
      [
        ['late', 3],
        ['refuses', 2],
        [65, 1],
      ],
      2,
      3,
      15_000,
    ],
    [
      'someone reachable past a computer that never resolves',
      [
        ['stuck', 4],
        [75, 3],
        [70, 2],
        [99, 1],
      ],
      1,
      2,
      15_000,
    ],
    [
      'without waiting for a computer below the first three',
      [
        [70, 4],
        [71, 3],
        [72, 2],
        ['stuck', 1],
      ],
      2,
      3,
      0,
    ],
  ])(
    'gives the reply to %s',
    async (_name, computers, winner, contacted, waited) => {
      let now = 0;
      const outcome = await runRelevanceCompetition(
        computers.map(([, sum], person) => ({ person, sum })),
        {
          reach: async (person) => {
            const computer = computers[person]?.[0] ?? null;
            if (computer === 'stuck') return never;
            if (computer === 'offline') return null;
            return async () => {
              if (computer === 'slow 80') {
                await Promise.resolve();
                return 80;
              }
              if (computer === 'late') return never;
              if (computer === 'refuses') throw new Error('unavailable');
              return computer;
            };
          },
          now: () => now,
          sleep: async (ms) => {
            await new Promise((resolve) => setImmediate(resolve));
            now += ms;
          },
        },
      );
      expect(outcome).toMatchObject({ contacted, latencyMs: waited });
      expect(outcome.winner?.person ?? null).toBe(winner);
    },
  );
});
