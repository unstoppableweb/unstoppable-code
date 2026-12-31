import { inspect } from 'node:util';
import { BOT_SILENCE_TOKEN } from '@canopy/agent-transcript/lib/bot-silence';
import type { HostedSlackTurnStatus } from '@canopy/protocol/remote-control/channels';
import {
  SLACK_NO_REPLY_MARKER,
  SLACK_OWNER_MENTION_TOKEN,
} from '@canopy/protocol/remote-control/channels';
import { isOwnBotAvatarKey } from '@/lib/uploads/gcs-config';
import type {
  ChannelAmbientLimits,
  ChannelAmbientReservation,
} from '@/lib/messaging-channels/core/ports';
import type { SlackMentionInput } from '@/lib/slack/link/resolve';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type { SlackSessionOpenResult } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import type { SlackEventKey } from '@/lib/slack/event-store';
import {
  noteSlackThreadHuman,
  slackHumanAnsweredAfter,
  SLACK_NO_THREAD_HUMANS,
  type SlackThreadHumans,
} from '@/lib/slack/follow-up-store';
import type { SlackMentionTarget } from '@/lib/slack/link/resolve';
import {
  handleSlackReplyJob,
  SLACK_REPLY_CLAIM_LEASE_MS,
  SLACK_REPLY_DEADLINE_MS,
  SLACK_REPLY_EXPIRY_MS,
  SLACK_REPLY_READBACK_FLOOR_MS,
  SLACK_REPLY_WORK_TIMEOUT_MS,
  type SlackReplyDeps,
} from '@/lib/slack/reply';
import { markdownToMrkdwn } from '@/lib/slack/reply-format';
import type { SlackReplyJob } from '@/lib/slack/reply-publisher';
import type {
  SlackDispatchUpdateRow,
  SlackReplyFinalKind,
  SlackReplyRow,
  SlackReplyStore,
} from '@/lib/slack/reply-store';
import {
  createSlackAttributionResolver,
  type SlackAttributionResolver,
} from '@/lib/slack/attribution';
import type {
  SlackApiResult,
  SlackKeyedMessageResult,
} from '@/lib/slack/web-api';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const START = Date.UTC(2026, 10, 24, 12, 0, 0);
const PRODUCT = 'Unstoppable Code';
const SENDER = 'U0SENDER1';
const CHANNEL = 'C0SECRET1';
const BOT = 'U0BOTUSER';
const BOT_TOKEN = 'xoxb-secret-token';
const SECRET_TEXT = 'the secret answer text';
const KEY: SlackEventKey = { teamId: 'T0001', appId: 'A0001', eventId: 'Ev01' };
const FINAL_KEY = 'T0001/A0001/Ev01:final';
const APPROVAL_KEY = 'T0001/A0001/Ev01:approval';
const RESULT_KEY = 'T0001/A0001/Ev01:result';
const DISPATCH_TOOL = 'mcp__uc_app_advisor__DispatchAction';
const OWNER_DISPLAY_NAME = 'Aaron';
const OWNER_REAL_NAME = 'Aaron Quirk';
const OWNER_IMAGE =
  'https://storage.googleapis.com/public-bucket/avatars/42.png';
const OWNER_EXTERNAL_ID = '0f8e3a52-7c1d-4b6e-9a2f-5d4c3b2a1908';
const PUBLIC_ORIGIN = 'https://storage.googleapis.com/public-bucket/';
const ownerBotImages = async () => (url: string) =>
  url.startsWith(PUBLIC_ORIGIN) &&
  isOwnBotAvatarKey(url.slice(PUBLIC_ORIGIN.length), OWNER_EXTERNAL_ID);
const LINE = "Aaron's agent";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

let clock: number;
let row: Mutable<SlackReplyRow> | null;
let claimToken: string | null;
let claimedAt: number | null;
let tokenSeq: number;

interface Post {
  readonly method: string;
  readonly args: Record<string, unknown>;
}
let posts: Post[];
let thread: Array<{
  key: string;
  ts: string;
  user: string;
  text: string;
}>;
let userInfoAnswer: () => SlackApiResult;
let userInfoCalls: Array<{ token: string; user: string }>;
let attribution: SlackAttributionResolver;
let updates: Array<Mutable<SlackDispatchUpdateRow>>;
let updateTurns: Map<
  string,
  {
    statuses: HostedSlackTurnStatus[];
    reply: readonly RemoteControlChatMessage[] | null;
  }
>;
let trackingEnabled: boolean;
let postAnswers: Array<
  'ok' | 'unknown_accepted' | 'unknown_dropped' | SlackApiResult
>;
let readAnswers: SlackKeyedMessageResult[];
let resolveAnswer: () => Promise<SlackMentionTarget>;
let resolves: number;
let opens: number;
let releases: number;
let openAnswer: () => Promise<SlackSessionOpenResult | null>;
let statuses: HostedSlackTurnStatus[];
let replyMessages: readonly RemoteControlChatMessage[] | null;
let following: readonly RemoteControlChatMessage[] | null;
let resultStatuses: HostedSlackTurnStatus[];
let resultReplyMessages: readonly RemoteControlChatMessage[] | null;
let takenResults: Set<string>;
let botTokenAnswer: () => Promise<{
  botToken: string;
  botUserId: string;
  scopes: string[];
} | null>;
let onReserveFinal: (() => void) | null;
let statusCalls: Array<Record<string, unknown>>;
let ambientGate: ChannelAmbientReservation;
let threadHumans: SlackThreadHumans;
let ambientCalls: ChannelAmbientLimits[];
let resolveInputs: SlackMentionInput[];
const logs: Array<{
  level: string;
  message: string;
  meta?: Record<string, unknown>;
}> = [];

function rowFixture(): Mutable<SlackReplyRow> {
  return {
    ...KEY,
    channelId: CHANNEL,
    threadTs: '1700000000.000100',
    messageTs: '1700000000.000200',
    senderUserId: SENDER,
    userId: 7,
    slackAccountLinkId: 11,
    remoteId: '11111111-1111-4111-8111-111111111111',
    relayDeviceId: 'relay-device-1',
    chatId: 'slack-chat-1',
    userMessageId: 'slack-msg-1',
    sentAt: new Date(START),
    source: 'mention',
    replyAttempts: 0,
    finalKind: null,
    finalReservedAt: null,
    finalPostedAt: null,
    finalMessageTs: null,
    finalCardBase: null,
    approvalReservedAt: null,
    approvalPostedAt: null,
    pendingMarkedAt: null,
    resultExpectedAt: null,
    resultMessageId: null,
    resultKind: null,
    resultReservedAt: null,
    resultPostedAt: null,
    resultMessageTs: null,
    slackRetryAt: null,
    replyOutcome: null,
    replyCompletedAt: null,
    senderTeamId: 'T0SENDER',
    enterpriseId: null,
    owner: null,
    eventTime: new Date(START),
    id: BigInt(1),
    trackingState: null,
    trackingStartedAt: null,
    trackingCheckedAt: null,
    trackingCardEditedAt: null,
    trackingPostCount: 0,
  };
}

function linked(
  overrides: { linkId?: number; remoteId?: string; online?: boolean } = {},
): SlackMentionTarget {
  return {
    ok: true,
    userId: 7,
    linkId: overrides.linkId ?? 11,
    connection: { id: 3, externalId: 'conn-1' },
    desktop: {
      remoteId: overrides.remoteId ?? '11111111-1111-4111-8111-111111111111',
      relayDeviceId: 'relay-device-1',
      name: 'Work laptop',
      online: overrides.online ?? true,
    },
  };
}

function assistant(text: string): RemoteControlChatMessage {
  return {
    messageId: `m-${Math.random()}`,
    chatId: 'slack-chat-1',
    role: 'assistant',
    status: 'complete',
    text,
    createdAtMs: START,
  };
}

const unused = (): Promise<never> => Promise.reject(new Error('unused'));

const write = (
  token: string,
  change: (held: Mutable<SlackReplyRow>) => unknown,
): 'ok' | 'claim_lost' =>
  row === null || claimToken !== token || change(row) === false
    ? 'claim_lost'
    : 'ok';

const writeUpdate = (
  token: string,
  updateId: bigint,
  change: (update: Mutable<SlackDispatchUpdateRow>) => unknown,
): 'ok' | 'claim_lost' =>
  write(token, () => {
    const update = updates.find((candidate) => candidate.id === updateId);
    return update === undefined ? false : change(update);
  });

const store: SlackReplyStore = {
  load: async () => (row === null ? null : { ...row }),
  claim: async (_key, token, leaseMs) => {
    if (row === null || row.replyCompletedAt !== null) {
      return { ok: false, reason: 'completed' };
    }
    if (claimedAt !== null && clock - claimedAt < leaseMs) {
      return { ok: false, reason: 'held' };
    }
    claimToken = token;
    claimedAt = clock;
    row.replyAttempts += 1;
    return { ok: true, attempts: row.replyAttempts };
  },
  release: async (_key, token) => {
    if (claimToken === token) {
      claimToken = null;
      claimedAt = null;
    }
  },
  reserveFinal: async (_key, token, kind, now) => {
    onReserveFinal?.();
    if (row === null || claimToken !== token) return { result: 'claim_lost' };
    if (row.finalKind !== null) {
      return {
        result: 'already',
        kind: row.finalKind,
        reservedAt: row.finalReservedAt,
        postedAt: row.finalPostedAt,
      };
    }
    row.finalKind = kind;
    row.finalReservedAt = now;
    return { result: 'reserved' };
  },
  reserveAmbientFinal: async (_key, token, limits, now) => {
    ambientCalls.push(limits);
    if (row === null || claimToken !== token) return 'claim_lost';
    if (row.finalKind !== null) return 'already';
    if (slackHumanAnsweredAfter(threadHumans, row)) return 'superseded';
    if (ambientGate !== 'reserved') return ambientGate;
    row.finalKind = 'reply';
    row.finalReservedAt = now;
    return 'reserved';
  },
  restampFinal: async (_key, token, now) =>
    write(token, (held) => {
      if (held.finalKind === null) return false;
      held.finalReservedAt = now;
    }),
  confirmFinal: async (_key, token, ts, now, cardBase) =>
    write(token, (held) => {
      if (held.finalKind === null) return false;
      held.finalPostedAt = now;
      held.finalMessageTs = ts;
      held.finalCardBase = cardBase ?? null;
    }),
  clearFinal: unused,
  reserveApproval: async (_key, token, now) => {
    if (row === null || claimToken !== token) return 'claim_lost';
    if (row.approvalReservedAt !== null) return 'already';
    row.approvalReservedAt = now;
    return 'reserved';
  },
  confirmApproval: async (_key, token, now) =>
    write(token, (held) => {
      held.approvalPostedAt = now;
    }),
  reservePendingMark: unused,
  clearApproval: unused,
  expectResult: unused,
  claimResultMessage: async (_key, token, messageId) => {
    if (row === null || claimToken !== token) return 'claim_lost';
    if (row.resultMessageId !== null)
      return row.resultMessageId === messageId ? 'claimed' : 'taken';
    if (takenResults.has(messageId)) return 'taken';
    row.resultMessageId = messageId;
    return 'claimed';
  },
  reserveResult: async (_key, token, kind, now) => {
    if (row === null || claimToken !== token) return 'claim_lost';
    if (row.resultKind !== null) return 'already';
    row.resultKind = kind;
    row.resultReservedAt = now;
    return 'reserved';
  },
  restampResult: async (_key, token, now) =>
    write(token, (held) => {
      if (held.resultReservedAt === null) return false;
      held.resultReservedAt = now;
    }),
  confirmResult: async (_key, token, ts, now) =>
    write(token, (held) => {
      if (held.resultReservedAt === null) return false;
      held.resultPostedAt = now;
      held.resultMessageTs = ts;
    }),
  clearResult: unused,
  setSlackRetryAt: unused,
  hasOtherStatusHolder: async () => false,
  complete: async (_key, token, outcome, now, trackingEnd) => {
    const written = write(token, (held) => {
      if (held.replyCompletedAt !== null) return false;
      held.replyCompletedAt = now;
      held.replyOutcome = outcome;
      held.finalCardBase = null;
      if (held.trackingState !== null) {
        held.trackingState =
          trackingEnd ??
          (held.trackingState === 'active' ? 'stopped' : held.trackingState);
      }
    });
    if (written === 'ok') {
      claimToken = null;
      claimedAt = null;
    }
    return written;
  },
  startTracking: async (_key, token, now) =>
    write(token, (held) => {
      if (held.trackingState !== null) return false;
      held.trackingState = 'active';
      held.trackingStartedAt = now;
      held.trackingCheckedAt = now;
    }),
  park: async (_key, token) => {
    const written = write(token, (held) => {
      held.trackingCheckedAt = new Date(clock);
    });
    if (written === 'ok') {
      claimToken = null;
      claimedAt = null;
    }
    return written;
  },
  claimUpdate: async (_key, token, _row, messageId) => {
    if (row === null || claimToken !== token) return { result: 'claim_lost' };
    if (takenResults.has(messageId)) return { result: 'taken' };
    const existing = updates.find((update) => update.messageId === messageId);
    if (existing !== undefined)
      return { result: 'claimed', update: { ...existing } };
    const created: Mutable<SlackDispatchUpdateRow> = {
      id: BigInt(updates.length + 1),
      seq: updates.length + 1,
      messageId,
      kind: null,
      statusKind: null,
      attempts: 0,
      reservedAt: null,
      postedAt: null,
      messageTs: null,
      cardEditedAt: null,
      completedAt: null,
    };
    updates.push(created);
    return { result: 'claimed', update: { ...created } };
  },
  reserveUpdate: async (_key, token, updateId, now, anyState = false) => {
    if (row === null || claimToken !== token) return 'claim_lost';
    const update = updates.find((candidate) => candidate.id === updateId);
    if (!anyState && row.trackingState !== 'active') return 'stopped';
    if (update === undefined || update.reservedAt !== null) return 'already';
    update.reservedAt = now;
    return 'reserved';
  },
  restampUpdate: unused,
  confirmUpdate: async (_key, token, updateId, ts, now) =>
    writeUpdate(token, updateId, (update) => {
      if (update.postedAt !== null) return;
      update.postedAt = now;
      update.messageTs = ts;
      if (row !== null) row.trackingPostCount += 1;
    }),
  clearUpdate: unused,
  setUpdateKind: async (_key, token, updateId, kind, statusKind) =>
    writeUpdate(token, updateId, (update) => {
      update.kind = kind;
      update.statusKind = statusKind;
    }),
  markCardEdited: async (_key, token, updateId, now) =>
    write(token, (held) => {
      held.trackingCardEditedAt = now;
      const update = updates.find((candidate) => candidate.id === updateId);
      if (update !== undefined) update.cardEditedAt = now;
    }),
  bumpUpdateAttempts: unused,
  finishUpdate: async (_key, token, updateId, kind, now) =>
    writeUpdate(token, updateId, (update) => {
      update.kind ??= kind;
      update.completedAt ??= now;
    }),
  loadUpdates: async () => updates.map((update) => ({ ...update })),
  nextTrackedBoundary: async () => null,
};

function slackTsNow(): string {
  return (clock / 1000).toFixed(6);
}

function metadataKey(args: Record<string, unknown>): string {
  const metadata = args.metadata;
  if (typeof metadata !== 'object' || metadata === null) return '';
  const payload: unknown = Reflect.get(metadata, 'event_payload');
  if (typeof payload !== 'object' || payload === null) return '';
  const key: unknown = Reflect.get(payload, 'key');
  return typeof key === 'string' ? key : '';
}

const deps = (): SlackReplyDeps => ({
  store,
  resolve: async (input) => {
    resolves += 1;
    resolveInputs.push(input);
    return resolveAnswer();
  },
  openSession: async (input) => {
    opens += 1;
    if (!input.online) return { ok: false, code: 'host_offline' };
    const scripted = await openAnswer();
    if (scripted !== null) return scripted;
    return sessionResult();
  },
  botToken: async () => botTokenAnswer(),
  slack: {
    postMessage: async (_token, message) => {
      const args = { ...message };
      posts.push({ method: 'postMessage', args });
      const answer = postAnswers.shift() ?? 'ok';
      const ts = slackTsNow();
      if (answer === 'ok' || answer === 'unknown_accepted') {
        thread.push({
          key: metadataKey(args),
          ts,
          user: BOT,
          text: message.text,
        });
      }
      if (answer === 'ok') return { ok: true, body: { ts } };
      if (answer === 'unknown_accepted' || answer === 'unknown_dropped') {
        return { ok: false, error: 'request_failed' };
      }
      return answer;
    },
    findKeyedBotMessage: async (_token, target) => {
      posts.push({ method: 'read', args: { ...target } });
      const scripted = readAnswers.shift();
      if (scripted !== undefined) return scripted;
      const oldest = Number(target.oldest ?? '0');
      const latest = Number(target.latest ?? 'Infinity');
      const match = thread.find(
        (message) =>
          message.key === target.key &&
          message.user === target.botUserId &&
          Number(message.ts) >= oldest &&
          Number(message.ts) <= latest,
      );
      return match === undefined
        ? { found: false }
        : { found: true, ts: match.ts };
    },
    updateMessage: async (_token, message) => {
      posts.push({ method: 'updateMessage', args: { ...message } });
      const match = thread.find((entry) => entry.ts === message.ts);
      if (match === undefined) return { ok: false, error: 'message_not_found' };
      match.text = message.text;
      return { ok: true, body: { ts: message.ts } };
    },
    setAgentSessionStatus: async (_token, target) => {
      statusCalls.push({ ...target });
      return { ok: true, body: {} };
    },
    addReaction: async (_token, target) => {
      posts.push({ method: 'addReaction', args: { ...target } });
      return { ok: true, body: {} };
    },
    removeReaction: async (_token, target) => {
      posts.push({ method: 'removeReaction', args: { ...target } });
      return { ok: true, body: {} };
    },
  },
  copy: { product: PRODUCT, origin: 'https://unstoppable.example' },
  attribution,
  dispatchActionToolNames: new Set([DISPATCH_TOOL]),
  trackingEnabled,
  logger: {
    info: (message, meta) => logs.push({ level: 'info', message, meta }),
    warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
    error: (message, meta) => logs.push({ level: 'error', message, meta }),
  },
  now: () => new Date(clock),
  sleep: async (ms, signal) => {
    if (signal.aborted) return;
    clock += ms;
  },
  newToken: () => {
    tokenSeq += 1;
    return `00000000-0000-4000-8000-${String(tokenSeq).padStart(12, '0')}`;
  },
});

function sessionResult(): SlackSessionOpenResult {
  let index = 0;
  let resultIndex = 0;
  const isSlackMessage = (target: { userMessageId: string }): boolean =>
    target.userMessageId === 'slack-msg-1';
  return {
    ok: true,
    session: {
      send: () => Promise.reject(new Error('unused')),
      turnStatus: async (target) => {
        const turn = updateTurns.get(target.userMessageId);
        if (turn !== undefined) {
          return turn.statuses[0] ?? { state: 'running' };
        }
        if (!isSlackMessage(target)) {
          const status = resultStatuses[
            Math.min(resultIndex, resultStatuses.length - 1)
          ] ?? { state: 'running' };
          resultIndex += 1;
          return status;
        }
        const status = statuses[Math.min(index, statuses.length - 1)] ?? {
          state: 'running',
        };
        index += 1;
        return status;
      },
      readReply: async (target) =>
        updateTurns.get(target.userMessageId)?.reply ??
        (isSlackMessage(target) ? replyMessages : resultReplyMessages),
      readFollowing: async () => following,
      scoreRelevance: () => Promise.reject(new Error('unused')),
    },
    release: () => {
      releases += 1;
    },
  };
}

const JOB: SlackReplyJob = { schemaVersion: 1, ...KEY };

function deliver(
  options: { attempt?: number | null; signal?: AbortSignal } = {},
): Promise<'ack' | 'nack'> {
  return handleSlackReplyJob(
    JOB,
    {
      deliveryAttempt:
        options.attempt === null ? undefined : (options.attempt ?? 1),
      signal: options.signal ?? new AbortController().signal,
    },
    deps(),
  );
}

const postsUnder = (key: string) =>
  posts.filter(
    (post) => post.method === 'postMessage' && metadataKey(post.args) === key,
  );
const finalPosts = () => postsUnder(FINAL_KEY);
const resultPosts = () => postsUnder(RESULT_KEY);
const approvalPosts = () => postsUnder(APPROVAL_KEY);
const reads = () => posts.filter((post) => post.method === 'read');
const rawTextOf = (post: Post | undefined): string =>
  typeof post?.args.text === 'string' ? post.args.text : '';
const textOf = (post: Post | undefined): string => {
  const text = rawTextOf(post);
  expect(text.startsWith(`${LINE}\n\n`)).toBe(true);
  return text.slice(LINE.length + 2);
};
const blocksOf = (post: Post | undefined): unknown => post?.args.blocks ?? null;
const outcome = () => row?.replyOutcome ?? null;

function completed(...messages: RemoteControlChatMessage[]): void {
  statuses = [{ state: 'completed', worktreeId: 'slack-entry', closed: true }];
  replyMessages = messages;
}

function reserveAs(kind: SlackReplyFinalKind, at: number): void {
  if (row === null) throw new Error('no row');
  row.finalKind = kind;
  row.finalReservedAt = new Date(at);
}

beforeEach(() => {
  clock = START + 60_000;
  row = rowFixture();
  claimToken = null;
  claimedAt = null;
  tokenSeq = 0;
  posts = [];
  thread = [];
  postAnswers = [];
  readAnswers = [];
  resolveAnswer = async () => linked();
  resolves = 0;
  opens = 0;
  releases = 0;
  openAnswer = async () => null;
  statuses = [{ state: 'running' }];
  replyMessages = [];
  following = [];
  resultStatuses = [{ state: 'running' }];
  resultReplyMessages = [];
  takenResults = new Set();
  botTokenAnswer = async () => ({
    botToken: BOT_TOKEN,
    botUserId: BOT,
    scopes: [],
  });
  onReserveFinal = null;
  statusCalls = [];
  ambientGate = 'reserved';
  threadHumans = SLACK_NO_THREAD_HUMANS;
  ambientCalls = [];
  resolveInputs = [];
  updates = [];
  updateTurns = new Map();
  trackingEnabled = false;
  userInfoCalls = [];
  userInfoAnswer = () => ({
    ok: true,
    body: {
      user: {
        id: SENDER,
        name: 'aaron.q',
        real_name: OWNER_REAL_NAME,
        profile: {
          display_name: OWNER_DISPLAY_NAME,
          real_name: OWNER_REAL_NAME,
        },
      },
    },
  });
  attribution = createSlackAttributionResolver({
    userInfo: async (token, user) => {
      userInfoCalls.push({ token, user });
      return userInfoAnswer();
    },
    ownerImage: async () => OWNER_IMAGE,
    ownerBotImages,
    now: () => new Date(clock),
    logger: {
      warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
    },
  });
  logs.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
  expect(releases).toBeLessThanOrEqual(opens);
  const recorded = inspect(logs, { depth: 8 });
  for (const sentinel of [
    SECRET_TEXT,
    BOT_TOKEN,
    SENDER,
    CHANNEL,
    BOT,
    'narration',
    OWNER_REAL_NAME,
    OWNER_IMAGE,
  ]) {
    expect(recorded).not.toContain(sentinel);
  }
});

const prompt = (
  messageId: string,
  overrides: Partial<RemoteControlChatMessage> = {},
): RemoteControlChatMessage => ({
  messageId,
  chatId: 'slack-chat-1',
  role: 'user',
  status: 'complete',
  text: 'prompt',
  createdAtMs: START,
  ...overrides,
});
const fired = (messageId: string): RemoteControlChatMessage =>
  prompt(messageId, { watcherFired: { kind: 'Chat finished' } });

describe('the reply', () => {
  it("posts the final answer once, without the sender's mention, then removes 👀 and releases the status", async () => {
    completed(assistant(`Here is **${SECRET_TEXT}**.`));
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(textOf(finalPosts()[0])).toBe(`Here is *${SECRET_TEXT}*.`);
    expect(finalPosts()[0]?.args.threadTs).toBe('1700000000.000100');
    expect(outcome()).toBe('replied');
    expect(row?.finalMessageTs).not.toBeNull();
    const swaps = posts.filter((post) => post.method.endsWith('Reaction'));
    expect(swaps.map((post) => [post.method, post.args.name])).toEqual([
      ['removeReaction', 'eyes'],
    ]);
    expect(swaps[0]?.args.timestamp).toBe('1700000000.000200');
    expect(statusCalls).toEqual([
      { channel: CHANNEL, threadTs: '1700000000.000100', status: 'active' },
    ]);
    expect(releases).toBe(1);
    posts = [];
    statusCalls = [];
    expect(await deliver()).toBe('ack');
    expect(posts).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it('posts turn_stopped for a failed or cancelled turn, never its partial text', async () => {
    for (const state of ['failed', 'cancelled'] as const) {
      row = rowFixture();
      posts = [];
      statuses = [{ state, worktreeId: 'e' }];
      replyMessages = [assistant('Let me check the narration…')];
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('turn_stopped');
      expect(textOf(finalPosts()[0])).toBe(
        `The Bot stopped before it replied. Check ${PRODUCT} on your computer.`,
      );
      expect(posts.some((post) => post.method === 'addReaction')).toBe(false);
    }
  });
});

describe('thread follow-ups', () => {
  const reactionCalls = () =>
    posts
      .filter((post) => post.method.endsWith('Reaction'))
      .map((post) => [post.method, post.args.name]);

  it('posts nothing for the marker, removes 👀 with no ✅, and leaves the window alone', async () => {
    for (const answer of [
      SLACK_NO_REPLY_MARKER,
      `  \`${SLACK_NO_REPLY_MARKER}\`\n`,
    ]) {
      row = rowFixture();
      row.source = 'follow_up';
      posts = [];
      completed(assistant(answer));
      expect(await deliver()).toBe('ack');
      expect(posts.filter((post) => post.method === 'postMessage')).toEqual([]);
      expect(reactionCalls()).toEqual([['removeReaction', 'eyes']]);
      expect(outcome()).toBe('no_reply_needed');
      expect(row?.finalKind).toBeNull();
      expect(row?.finalPostedAt).toBeNull();
    }
  });

  it('answers a mention or a direct message that ended silently with a status, never the token (CAN-11194)', async () => {
    for (const source of ['mention', 'direct_message'] as const) {
      for (const answer of [
        BOT_SILENCE_TOKEN,
        `[[status]]\n${BOT_SILENCE_TOKEN}`,
      ]) {
        row = rowFixture();
        row.source = source;
        posts = [];
        completed(assistant(answer));
        expect(await deliver()).toBe('ack');
        expect(finalPosts()).toHaveLength(1);
        expect(textOf(finalPosts()[0])).toContain('stopped before it replied');
        expect(textOf(finalPosts()[0])).not.toContain(BOT_SILENCE_TOKEN);
        expect(outcome()).toBe('turn_stopped');
      }
    }
  });
});

describe('ambient replies (CAN-9801)', () => {
  const OWNER = 'U0OWNER01';
  const ambientRow = (): Mutable<SlackReplyRow> => ({
    ...rowFixture(),
    source: 'ambient',
    owner: { userId: OWNER, teamId: null },
  });
  const nothingTouched = (): void => {
    expect(posts.filter((post) => post.method === 'postMessage')).toEqual([]);
    expect(posts.filter((post) => post.method.endsWith('Reaction'))).toEqual(
      [],
    );
    expect(statusCalls).toEqual([]);
  };

  beforeEach(() => {
    row = ambientRow();
  });

  afterEach(() => {
    expect(inspect(logs, { depth: 8 })).not.toContain(OWNER);
  });

  it('posts a useful answer through the ambient reservation, mentioning the owner once where it names them, resolving the owner and touching no mark or status', async () => {
    completed(
      assistant(
        `It is deployed. I can pick up the rollback if ${SLACK_OWNER_MENTION_TOKEN} gives the go-ahead. ${SLACK_OWNER_MENTION_TOKEN}`,
      ),
    );
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls.map((call) => call.user)).toEqual([OWNER]);
    expect(ambientCalls).toEqual([
      { perConversation: 6, perOwner: 3, windowMs: 60 * 60_000 },
    ]);
    expect(finalPosts()).toHaveLength(1);
    const text = textOf(finalPosts()[0]);
    expect(text).toContain(`if <@${OWNER}> gives the go-ahead`);
    expect(text.split(`<@${OWNER}>`)).toHaveLength(2);
    expect(resolveInputs.map((input) => input.slackUserId)).toEqual([OWNER]);
    expect(posts.filter((post) => post.method.endsWith('Reaction'))).toEqual(
      [],
    );
    expect(statusCalls).toEqual([]);
    expect(outcome()).toBe('replied');
    expect(row?.finalPostedAt).not.toBeNull();
  });

  it('stays silent, never queued, when the thread moved on, its replies were stopped or a limit is reached', async () => {
    for (const gate of ['superseded', 'stopped', 'limited'] as const) {
      row = ambientRow();
      posts = [];
      claimToken = null;
      claimedAt = null;
      ambientGate = gate;
      completed(assistant('A useful answer.'));
      expect(await deliver()).toBe('ack');
      nothingTouched();
      expect(outcome()).toBe(`ambient_${gate}`);
      expect(row?.finalKind).toBeNull();
    }
  });

  it('posts nothing for the marker, an empty turn, or a turn that failed, stopped or waits on the owner', async () => {
    const cases: [() => void, string][] = [
      [() => completed(assistant(SLACK_NO_REPLY_MARKER)), 'no_reply_needed'],
      [() => completed(assistant(BOT_SILENCE_TOKEN)), 'no_reply_needed'],
      [() => completed(), 'no_reply_needed'],
      [
        () => (statuses = [{ state: 'failed', worktreeId: 'slack-entry' }]),
        'ambient_quiet',
      ],
      [
        () => (statuses = [{ state: 'cancelled', worktreeId: 'slack-entry' }]),
        'ambient_quiet',
      ],
      [
        () =>
          (statuses = [
            { state: 'waiting_on_user', worktreeId: 'slack-entry' },
          ]),
        'ambient_quiet',
      ],
    ];
    for (const [arrange, expected] of cases) {
      row = ambientRow();
      posts = [];
      claimToken = null;
      claimedAt = null;
      arrange();
      expect(await deliver()).toBe('ack');
      nothingTouched();
      expect(approvalPosts()).toEqual([]);
      expect(outcome()).toBe(expected);
    }
    expect(ambientCalls).toEqual([]);
  });

  it("never lets the poster's own follow-ups silence it, while anyone else's reply, the owner's too, does; several follow-ups still get one reply (CAN-9835)", async () => {
    const OTHER = 'U0OTHER01';
    const ROOT = rowFixture().messageTs;
    const after = (n: number): string => `1700000000.00030${n}`;
    const cases: [string, [string, string][], string][] = [
      ['no reply', [], 'replied'],
      ['one follow-up from the poster', [[after(1), SENDER]], 'replied'],
      [
        'several follow-ups from the poster',
        [
          [after(1), SENDER],
          [after(2), SENDER],
          [after(3), SENDER],
        ],
        'replied',
      ],
      [
        "someone else's earlier message, then the poster's",
        [
          ['1700000000.000150', OTHER],
          [after(1), SENDER],
        ],
        'replied',
      ],
      ['a reply from someone else', [[after(1), OTHER]], 'ambient_superseded'],
      ['a reply from the owner', [[after(1), OWNER]], 'ambient_superseded'],
      [
        "someone else's reply, then the poster's",
        [
          [after(1), OTHER],
          [after(2), SENDER],
        ],
        'ambient_superseded',
      ],
      [
        "the poster's, then someone else's arriving late",
        [
          [after(2), SENDER],
          [after(1), OTHER],
        ],
        'ambient_superseded',
      ],
    ];
    for (const [name, replies, expected] of cases) {
      row = ambientRow();
      posts = [];
      claimToken = null;
      claimedAt = null;
      threadHumans = noteSlackThreadHuman(SLACK_NO_THREAD_HUMANS, ROOT, SENDER);
      for (const [ts, sender] of replies) {
        threadHumans = noteSlackThreadHuman(threadHumans, ts, sender);
      }
      completed(
        assistant('Staging is up; the 502s are the old load balancer.'),
      );
      expect(await deliver()).toBe('ack');
      const replied = expected === 'replied';
      expect({ name, outcome: outcome() }).toEqual({ name, outcome: expected });
      expect({ name, posts: finalPosts().length }).toEqual({
        name,
        posts: replied ? 1 : 0,
      });
      threadHumans = noteSlackThreadHuman(threadHumans, after(9), SENDER);
      claimToken = null;
      claimedAt = null;
      expect(await deliver()).toBe('ack');
      expect({ name, posts: finalPosts().length }).toEqual({
        name,
        posts: replied ? 1 : 0,
      });
    }
  });
});

describe('results after an acknowledgment', () => {
  const acknowledged = (): void => {
    if (row === null) throw new Error('no row');
    row.finalKind = 'reply';
    row.finalReservedAt = new Date(START);
    row.finalPostedAt = new Date(START);
    row.resultExpectedAt = new Date(START);
    statuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
  };

  it('claims the first watcher turn no other row of the tab took', async () => {
    acknowledged();
    takenResults = new Set(['w-1']);
    following = [
      fired('w-1'),
      prompt('cont', { continuesTurn: true }),
      fired('w-2'),
    ];
    resultStatuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    resultReplyMessages = [assistant('Result two.')];
    expect(await deliver()).toBe('ack');
    expect(row?.resultMessageId).toBe('w-2');
    expect(textOf(resultPosts()[0])).toBe(`Result two.`);
  });

  it('finds a result send Slack accepted after an unknown answer and never re-posts it', async () => {
    acknowledged();
    following = [fired('w-1')];
    resultStatuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    resultReplyMessages = [assistant('Done.')];
    postAnswers = ['unknown_accepted'];
    expect(await deliver()).toBe('nack');
    expect(await deliver({ attempt: 2 })).toBe('nack');
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver({ attempt: 3 })).toBe('ack');
    expect(resultPosts()).toHaveLength(1);
    expect(reads()).toHaveLength(1);
    expect(reads()[0]?.args.key).toBe(RESULT_KEY);
    expect(outcome()).toBe('result');
  });

  it('never switches a reserved result to the deadline status: not found past the deadline ends post_unknown', async () => {
    acknowledged();
    if (row === null) throw new Error('no row');
    row.resultKind = 'reply';
    row.resultReservedAt = new Date(START + 60_000);
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('result:post_unknown');
    expect(resultPosts()).toEqual([]);
    expect(reads()).toHaveLength(1);
    expect(opens).toBe(0);
  });

  it('ends link_changed with no result post and no session once consent ended', async () => {
    acknowledged();
    following = [fired('w-1')];
    resolveAnswer = async () => ({ ok: false, reason: 'not_linked' });
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('link_changed');
    expect(posts).toEqual([]);
    expect(opens).toBe(0);
  });
});

describe('work tracking', () => {
  const armedStatus = (): HostedSlackTurnStatus => ({
    state: 'completed',
    worktreeId: 'slack-entry',
    watchers: { armedThisTurn: true, pending: true },
  });
  const updateTurn = (
    messageId: string,
    text: string,
    pending = true,
  ): void => {
    updateTurns.set(messageId, {
      statuses: [
        {
          state: 'completed',
          worktreeId: 'slack-entry',
          watchers: { armedThisTurn: false, pending },
        },
      ],
      reply: [assistant(text)],
    });
  };
  const updatePosts = () =>
    posts.filter(
      (post) =>
        post.method === 'postMessage' &&
        metadataKey(post.args).startsWith('T0001/A0001/Ev01:update:'),
    );
  const edits = () => posts.filter((post) => post.method === 'updateMessage');
  const card = () => thread.find((entry) => entry.key === FINAL_KEY);

  async function trackedCard(): Promise<void> {
    trackingEnabled = true;
    statuses = [armedStatus()];
    replyMessages = [assistant('On it. Updates here.')];
    expect(await deliver()).toBe('ack');
    expect(row?.trackingState).toBe('active');
  }

  it('follows the work: updates oldest first, a status edits the card, done posts without a mention and ends', async () => {
    await trackedCard();
    expect(edits()).toEqual([]);
    following = [assistant('ack'), fired('w-1'), fired('w-2')];
    updateTurn('w-1', `[[status]] PR opened\n\nOpened ${SECRET_TEXT}.`);
    updateTurn('w-2', '[[status:done]] Merged', false);
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts().map((post) => textOf(post))).toEqual([
      `Opened ${SECRET_TEXT}.`,
      `Merged`,
    ]);
    expect(card()?.text).toContain('*Status:* Merged');
    expect(card()?.text).not.toContain('PR opened');
    expect(row?.trackingState).toBe('done');
    expect(outcome()).toBe('tracking_done');
    expect(
      posts.filter((post) => post.method === 'removeReaction'),
    ).toHaveLength(1);
  });

  it('never processes a watcher turn a legacy row of the tab already claimed', async () => {
    await trackedCard();
    takenResults = new Set(['w-1']);
    following = [fired('w-1'), fired('w-2')];
    updateTurn('w-1', `Legacy result ${SECRET_TEXT}.`);
    updateTurn('w-2', '[[status:done]] Merged', false);
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updates.map((update) => update.messageId)).toEqual(['w-2']);
    expect(updatePosts().map((post) => textOf(post))).toEqual([`Merged`]);
    expect(outcome()).toBe('tracking_done');
  });

  it('a ✋ ends tracking with a card line and no post', async () => {
    await trackedCard();
    if (row === null) throw new Error('no row');
    row.trackingState = 'stopped';
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts()).toEqual([]);
    expect(card()?.text).toContain(
      'Stopped following this work, as you asked.',
    );
    expect(outcome()).toBe('tracking_stopped');
  });
});

describe('replay safety', () => {
  it('posts once across a restart after the claim', async () => {
    claimToken = 'crashed-copy';
    claimedAt = clock;
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('nack');
    expect(posts).toEqual([]);
    clock += SLACK_REPLY_CLAIM_LEASE_MS;
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
  });

  it('finds a timed-out send Slack accepted and never re-posts it', async () => {
    completed(assistant('Answer.'));
    postAnswers = ['unknown_accepted'];
    expect(await deliver()).toBe('nack');
    expect(row?.finalKind).toBe('reply');
    clock += SLACK_REPLY_READBACK_FLOOR_MS - 1;
    expect(await deliver()).toBe('nack');
    expect(reads()).toHaveLength(0);
    clock += 1;
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(reads()).toHaveLength(1);
    expect(outcome()).toBe('replied');
    expect(posts.some((post) => post.method === 'removeReaction')).toBe(true);
  });

  it('skips a send whose reservation write ran late, then posts once', async () => {
    completed(assistant('Answer.'));
    onReserveFinal = () => {
      clock += 8_000;
    };
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
    expect(row?.finalKind).toBe('reply');
    onReserveFinal = null;
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBe('replied');
  });

  it('re-posts once a send Slack never got, and finds a second unknown send', async () => {
    completed(assistant('Answer.'));
    postAnswers = ['unknown_dropped', 'unknown_accepted'];
    expect(await deliver()).toBe('nack');
    clock += SLACK_REPLY_READBACK_FLOOR_MS + 60_000;
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(2);
    expect(row?.finalReservedAt?.getTime()).toBe(clock);
    clock += SLACK_REPLY_READBACK_FLOOR_MS + 5 * 60_000;
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(2);
    expect(outcome()).toBe('replied');
  });

  it('treats a read-back stopped at the page cap as unresolved, never not found', async () => {
    reserveAs('reply', clock);
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    readAnswers = [{ incomplete: true }];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
    expect(opens).toBe(0);
    clock = START + SLACK_REPLY_DEADLINE_MS;
    readAnswers = [{ incomplete: true }];
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied:post_unknown');
    expect(finalPosts()).toHaveLength(0);
  });

  it('treats internal_error as unknown: a send Slack accepted is found, not re-posted', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'internal_error' }];
    expect(await deliver()).toBe('nack');
    expect(row?.finalKind).toBe('reply');
    thread.push({
      key: metadataKey(finalPosts()[0]?.args ?? {}),
      ts: slackTsNow(),
      user: BOT,
      text: '',
    });
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBe('replied');
  });

  it('never switches kinds: a reply not found past the deadline ends post_unknown', async () => {
    reserveAs('reply', START + SLACK_REPLY_DEADLINE_MS - 60_000);
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied:post_unknown');
    expect(finalPosts()).toHaveLength(0);
    expect(opens).toBe(0);
  });

  it('posts nothing after the claim is lost', async () => {
    completed(assistant('Answer.'));
    onReserveFinal = () => {
      claimToken = 'another-copy';
    };
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
  });

  it('nacks, releases the session and posts nothing after a work timeout mid-wait', async () => {
    jest.useFakeTimers();
    let pending = 0;
    openAnswer = async () => ({
      ok: true,
      session: {
        send: () => Promise.reject(new Error('unused')),
        turnStatus: () => {
          pending += 1;
          return new Promise<HostedSlackTurnStatus>(() => undefined);
        },
        readReply: async () => null,
        readFollowing: async () => null,
        scoreRelevance: () => Promise.reject(new Error('unused')),
      },
      release: () => {
        releases += 1;
      },
    });
    const result = deliver();
    await jest.advanceTimersByTimeAsync(SLACK_REPLY_WORK_TIMEOUT_MS + 1);
    expect(await result).toBe('nack');
    expect(pending).toBe(1);
    expect(releases).toBe(1);
    expect(claimToken).toBeNull();
    expect(finalPosts()).toHaveLength(0);
    expect(logs.some((log) => log.message === 'slack_reply.stopped')).toBe(
      true,
    );
  });
});

describe('deadlines and statuses', () => {
  it('posts the approval status once across many redeliveries', async () => {
    statuses = [{ state: 'waiting_on_user' }];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect(await deliver({ attempt })).toBe('nack');
    }
    expect(approvalPosts()).toHaveLength(1);
    expect(textOf(approvalPosts()[0])).toBe(
      `<@${SENDER}> Waiting for your approval in ${PRODUCT} on your computer.`,
    );
    expect(row?.approvalPostedAt).not.toBeNull();
    completed(assistant('Approved and done.'));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
  });

  it('expires a row first seen 3 h past sent_at with no post and no session', async () => {
    clock = START + SLACK_REPLY_EXPIRY_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('expired');
    expect(posts).toEqual([]);
    expect(opens).toBe(0);
    expect(resolves).toBe(0);
  });

  it('posts nothing after a terminal status, even when the turn completes later', async () => {
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver()).toBe('ack');
    completed(assistant('Late answer.'));
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBe('deadline');
  });
});

describe('consent', () => {
  it('ends link_changed with no post and no session, past the deadline too', async () => {
    for (const at of [clock, START + SLACK_REPLY_DEADLINE_MS]) {
      row = rowFixture();
      clock = at;
      resolveAnswer = async () => ({ ok: false, reason: 'not_linked' });
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('link_changed');
    }
    expect(posts).toEqual([]);
    expect(opens).toBe(0);
  });

  it('retries a gate that reads off without reading the computer, then ends silently', async () => {
    for (const reason of ['not_enabled', 'slack_unavailable'] as const) {
      row = rowFixture();
      clock = START + 60_000;
      resolveAnswer = async () => ({ ok: false, reason });
      expect(await deliver()).toBe('nack');
      expect(opens).toBe(0);
      clock = START + SLACK_REPLY_DEADLINE_MS;
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('link_changed');
    }
    expect(posts).toEqual([]);
  });

  it('stops when the link or the computer differs from the mapping', async () => {
    for (const target of [
      linked({ linkId: 12 }),
      linked({ remoteId: 'other' }),
    ]) {
      row = rowFixture();
      resolveAnswer = async () => target;
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('link_changed');
    }
    expect(opens).toBe(0);
    expect(posts).toEqual([]);
  });

  it('completes install_disabled, and nacks a token refresh error', async () => {
    botTokenAnswer = async () => {
      throw new Error('refresh failed');
    };
    expect(await deliver()).toBe('nack');
    botTokenAnswer = async () => null;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('install_disabled');
    expect(posts).toEqual([]);
  });
});

describe('formatting', () => {
  it('escapes model text: no broadcast, mention or non-http link', () => {
    const out = markdownToMrkdwn(
      '<!here> <!channel> <@U123> [click](javascript:alert(1)) [x](https://a.example/p?q=1&r=2|3)',
    );
    expect(out).not.toMatch(/<[!@#]/);
    expect(out).toContain('&lt;!here&gt;');
    expect(out).toContain('[click](javascript:alert(1))');
    expect(out).toContain('<https://a.example/p?q=1&amp;r=2%7C3|x>');
    expect(out.match(/<https:/g)).toHaveLength(1);
    expect(markdownToMrkdwn('[www.bank.example](https://evil.example/x)')).toBe(
      '<https://evil.example/x>',
    );
    expect(markdownToMrkdwn('[the docs](https://a.example/d)')).toBe(
      '<https://a.example/d|the docs>',
    );
    expect(
      markdownToMrkdwn('[Log in at bank.example.](https://evil.example/x)'),
    ).toBe('<https://evil.example/x>');
    expect(markdownToMrkdwn('[**bank.example**](https://evil.example/x)')).toBe(
      '<https://evil.example/x>',
    );
    expect(markdownToMrkdwn('[trusted.c\u043em](https://evil.example/x)')).toBe(
      '<https://evil.example/x>',
    );
    expect(markdownToMrkdwn('[trusted\u3002com](https://evil.example/x)')).toBe(
      '<https://evil.example/x>',
    );
    expect(
      markdownToMrkdwn('[x](https://trusted.example@evil.example/x)'),
    ).not.toMatch(/<https:/);
  });
});

describe('attribution (CAN-9800)', () => {
  const contextOf = (text: string) => ({
    type: 'context',
    elements: [
      { type: 'image', image_url: OWNER_IMAGE, alt_text: 'Profile picture' },
      { type: 'mrkdwn', text, verbatim: true },
    ],
  });
  const sectionOf = (text: string) => ({
    type: 'section',
    text: { type: 'mrkdwn', text, verbatim: true },
  });

  it("a reply from the Bot the owner's computer routed to names that Bot, from its turn status, with no lookup of its own (CAN-9804)", async () => {
    completed(assistant('Dark variant mocked.'));
    statuses = [
      {
        state: 'completed',
        worktreeId: 'design-slack-entry',
        closed: true,
        agent: { kind: 'bot', name: 'Design' },
      },
    ];
    expect(await deliver()).toBe('ack');
    const [post] = finalPosts();
    const line = "Aaron's Design bot";
    expect(rawTextOf(post)).toBe(`${line}\n\nDark variant mocked.`);
    expect(blocksOf(post)).toEqual([
      contextOf(line),
      sectionOf('Dark variant mocked.'),
    ]);
    expect(userInfoCalls).toEqual([{ token: BOT_TOKEN, user: SENDER }]);

    row = rowFixture();
    posts = [];
    completed(assistant('Done.'));
    statuses = [
      {
        state: 'completed',
        worktreeId: 'design-slack-entry',
        closed: true,
        agent: { kind: 'bot', name: 'Design bots' },
      },
    ];
    expect(await deliver()).toBe('ack');
    expect(rawTextOf(finalPosts()[0])).toBe("Aaron's Design bots\n\nDone.");

    row = rowFixture();
    posts = [];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nAnswer.`);
  });

  it("a name is escaped, so it can't broadcast, mention or link", async () => {
    userInfoAnswer = () => ({
      ok: true,
      body: {
        user: {
          id: SENDER,
          profile: { display_name: '<!channel> &\n<@U999>', real_name: '' },
        },
      },
    });
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    const line = "&lt;!channel&gt; &amp; &lt;@U999&gt;'s agent";
    expect(rawTextOf(finalPosts()[0])).toBe(`${line}\n\nAnswer.`);
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line),
      sectionOf(`Answer.`),
    ]);
  });

  it('a bare link stays a link and a plain @here stays text', async () => {
    completed(
      assistant(
        'See https://a.example/pr/1, `https://code.example` and [docs](https://d.example) @here. Also https://e.example/x_ and **https://f.example**, (https://w.example/Foo_(bar)) and https://evil.example/x|https://bank.example',
      ),
    );
    expect(await deliver()).toBe('ack');
    const [post] = finalPosts();
    expect(blocksOf(post)).toEqual([
      contextOf(LINE),
      sectionOf(
        `See <https://a.example/pr/1>, \`https://code.example\` and <https://d.example/|docs> @here. Also <https://e.example/x_> and *<https://f.example>*, (<https://w.example/Foo_(bar)>) and <https://evil.example/x>|https://bank.example`,
      ),
    ]);
    expect(textOf(post)).toBe(
      `See https://a.example/pr/1, \`https://code.example\` and <https://d.example/|docs> @here. Also https://e.example/x_ and *https://f.example*, (https://w.example/Foo_(bar)) and https://evil.example/x|https://bank.example`,
    );
  });
});
