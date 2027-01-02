import { inspect } from 'node:util';
import type { PublishResult } from '@canopy/pubsub';
import type {
  SlackOrchestratorMessage,
  SlackOrchestratorSendReply,
  SlackSessionOpenResult,
  SlackSessionRefusal,
} from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import { SLACK_NO_REPLY_MARKER } from '@canopy/protocol/remote-control/channels';
import {
  handleSlackDispatchJob,
  SLACK_DISPATCH_CLAIM_LEASE_MS,
  SLACK_DISPATCH_MAX_ATTEMPTS,
  SLACK_DISPATCH_STALE_AFTER_MS,
  type SlackDispatchDeps,
} from '@/lib/slack/dispatch';
import {
  SLACK_DIRECT_MESSAGE_NOTE,
  slackDirectMessageText,
} from '@/lib/slack/direct-message-copy';
import type { SlackAgentThreadPost } from '@/lib/slack/agent-thread-store';
import {
  BUSY_NOTICE_WINDOW_MS,
  toldBusyThisSpell,
} from '@/lib/slack/busy-notice';
import {
  slackAgentThreadChatId,
  slackDispatchCommandId,
  slackTabChatId,
  slackUserMessageId,
} from '@/lib/slack/dispatch-ids';
import type { SlackDispatchJob } from '@/lib/slack/dispatch-publisher';
import type {
  SlackAmbientMessage,
  SlackConversationKey,
  SlackFollowUpMessage,
} from '@/lib/slack/follow-up-store';
import { SLACK_AMBIENT_NOTE, slackAmbientText } from '@/lib/slack/ambient-copy';
import {
  SLACK_MEMBER_FILL_COOLDOWN_MS,
  SLACK_MEMBER_LIST_MAX_AGE_MS,
  SLACK_MEMBER_MAX_PAGES,
  type SlackConversationRef,
} from '@/lib/slack/channel-members';
import type {
  SlackDispatchStore,
  SlackMentionDispatchRecord,
  SlackSetupNoticeStore,
} from '@/lib/slack/dispatch-store';
import type {
  SlackDispatchEventRow,
  SlackDispatchEventStore,
  SlackEventKey,
} from '@/lib/slack/event-store';
import type {
  SlackMentionInput,
  SlackMentionTarget,
} from '@/lib/slack/link/resolve';
import type { SlackReplyJob } from '@/lib/slack/reply-publisher';
import type { SlackApiResult } from '@/lib/slack/web-api';
import {
  createSlackAttributionResolver,
  type SlackAttributionResolver,
} from '@/lib/slack/attribution';

const TEAM = 'T0TESTAAAA';
const APP = 'A0TESTAPP1';
const CHANNEL = 'C0CHANNEL01';
const DM_CHANNEL = 'D0DMCHAN001';
const SENDER = 'U0SENDER01';
const OTHER_SENDER = 'U0SENDER02';
const OWNER_IMAGE =
  'https://storage.googleapis.com/public-bucket/avatars/7.png';
let attribution: SlackAttributionResolver;
const BOT = 'U0BOTUSER1';
const BOT_TOKEN = 'xoxb-sentinel-bot-token-0000';
const TEXT = 'sentinel please deploy the branch';
const AARON = 'U0AARON001';
const BEA = 'U0BEA00001';
const COMPUTER = 'Sentinel Laptop Name';
const MESSAGE_TS = '1732450000.000100';
const THREAD_TS = '1732449000.000100';
const PRODUCT = 'Sentinel Product';
const ORIGIN = 'https://app.example.test';
const REMOTE_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CONNECTION_ID = '5c4b3a29-1807-4f6e-9d5c-4b3a29180716';
const START = Date.UTC(2026, 10, 24, 12, 0, 0);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

const GATE_OFF =
  "This computer isn't listening for Slack mentions. Turn it on in Settings → Integrations on this computer.";
const ROUTING_UPDATE = 'Update this app to route Slack messages.';
const THREAD_REMOVED =
  "This Slack thread's chat was removed from this computer.";
const UNKNOWN_REFUSAL = 'sentinel unknown refusal prose';
const AMBIENT_UNAVAILABLE =
  "This computer can't answer Slack messages from other people.";

const logs: { level: string; message: string; meta: unknown }[] = [];

type Row = {
  -readonly [K in keyof SlackDispatchEventRow]: SlackDispatchEventRow[K];
} & {
  claimedAt: number | null;
  claimToken: string | null;
  outcome: string | null;
};

let clock = START;
let tokenSeq = 0;
let rows: Row[] = [];
let mappings: SlackMentionDispatchRecord[] = [];
let notices: Map<string, { sentAt: Date; reason: string }>;
let resolverInputs: SlackMentionInput[] = [];
let resolveAnswer: (input: SlackMentionInput) => SlackMentionTarget;
let opens: { userId: number; relayDeviceId: string; online: boolean }[] = [];
let openAnswer: () => Promise<SlackSessionRefusal | null>;
let sends: SlackOrchestratorMessage[] = [];
let sendAnswer: (
  message: SlackOrchestratorMessage,
) => Promise<SlackOrchestratorSendReply>;
let releases = 0;
let posts: { method: string; token: string; args: Record<string, unknown> }[];
let slackAnswers: Map<string, SlackApiResult[]>;
let readBack:
  | (() => Promise<
      'found' | 'not_found' | { error: string; retryAfterMs?: number }
    >)
  | null;
let replyJobs: SlackReplyJob[] = [];
let publishStatus: () => PublishResult['status'];
let botTokenAnswer: () => Promise<{
  botToken: string;
  botUserId: string;
  scopes: string[];
} | null>;
let failNext: Partial<Record<'insertMapping', number>>;
let sleepImpl: ((ms: number, signal: AbortSignal) => Promise<void>) | null =
  null;
let relevanceAnswer: (relayDeviceId: string) => Promise<number | null>;
let relevanceAsks: { relayDeviceId: string; text: string }[] = [];
let eligibilityReads: {
  key: SlackConversationKey;
  message: SlackFollowUpMessage;
}[] = [];
let eligibleAnswer: () => Promise<boolean>;
let stopWrites: {
  key: SlackConversationKey;
  beforeMessageTs: string;
  now: Date;
}[] = [];
let ambientReads: SlackAmbientMessage[] = [];
let ambientAnswer: () => Promise<boolean>;
let userInfoReads: string[] = [];
let userInfoAnswer: () => SlackApiResult;
let memberLists: Map<
  string,
  { fresh: boolean; cooling?: boolean; leased?: boolean; members: Set<string> }
>;
let fillFailures: SlackConversationRef[];
let memberReads: { ref: SlackConversationRef; userIds: readonly string[] }[];
let memberPages: SlackApiResult[];
let memberCalls: { channel: string; limit: number; cursor?: string }[];
let fillCommits: { ref: SlackConversationRef; members: readonly string[] }[];
let commitAnswer: () => 'committed' | 'changed';
let ownerWrites: { eventId: string; token: string; userId: string }[];
let ownerLost = false;
let fillBusy = false;
let memberCallMs = 0;
const FILL_STARTED = new Date('2026-11-24T11:59:00.000Z');
const MEMBER: SlackApiResult = {
  ok: true,
  body: { user: { is_restricted: false, is_ultra_restricted: false } },
};

const keyOf = (row: SlackEventKey): string =>
  [row.teamId, row.appId, row.eventId].join('/');
const find = (key: SlackEventKey): Row | undefined =>
  rows.find((row) => keyOf(row) === keyOf(key));

function rowFixture(overrides: Partial<Row> = {}): Row {
  return {
    teamId: TEAM,
    appId: APP,
    eventId: 'Ev0000000001',
    eventType: 'app_mention',
    eventTime: new Date(START),
    channelId: CHANNEL,
    senderUserId: SENDER,
    senderTeamId: null,
    enterpriseId: null,
    messageTs: MESSAGE_TS,
    threadTs: MESSAGE_TS,
    owner: null,
    ownerCandidates: [],
    ownerCandidateWeights: [],
    ownerSettledAt: null,
    textEnc: `enc:<@${BOT}> ${TEXT}`,
    keyVersion: 'v1',
    fileCount: 0,
    abandonedAt: null,
    dispatchAttempts: 0,
    dispatchSendStartedAt: null,
    statusPostedAt: null,
    dispatchCompletedAt: null,
    claimedAt: null,
    claimToken: null,
    outcome: null,
    ...overrides,
  };
}

const eventStore: SlackDispatchEventStore = {
  load: async (key) => {
    const row = find(key);
    return row === undefined ? null : { ...row };
  },
  claim: async (key, token, leaseMs) => {
    const row = find(key);
    if (!row || row.abandonedAt || row.dispatchCompletedAt) {
      return { ok: false, reason: 'completed' };
    }
    if (row.claimedAt !== null && row.claimedAt > clock - leaseMs) {
      return {
        ok: false,
        reason: 'held',
        remainingMs: row.claimedAt + leaseMs - clock,
      };
    }
    row.claimedAt = clock;
    row.claimToken = token;
    row.dispatchAttempts += 1;
    return { ok: true, token, attempts: row.dispatchAttempts };
  },
  release: async (key, token) => {
    const row = find(key);
    if (row && row.claimToken === token) {
      row.claimedAt = null;
      row.claimToken = null;
    }
  },
  markSendStarted: async (key, token, now) => {
    const row = find(key);
    if (!row || row.claimToken !== token) return 'claim_lost';
    row.dispatchSendStartedAt ??= now;
    return 'ok';
  },
  reserveStatusPost: async (key, token, now) => {
    const row = find(key);
    if (!row || row.claimToken !== token) return 'claim_lost';
    if (row.statusPostedAt !== null) return 'already_posted';
    row.statusPostedAt = now;
    return 'reserved';
  },
  reserveBusyStatusPost: async (key, token, now) => {
    const notices = rows.flatMap((row) =>
      row.outcome === 'refused:bot_busy' && row.statusPostedAt !== null
        ? [row.statusPostedAt]
        : [],
    );
    const active = mappings.at(-1)?.sentAt ?? null;
    return toldBusyThisSpell(notices, active, now)
      ? 'suppressed'
      : eventStore.reserveStatusPost(key, token, now);
  },
  clearStatusPost: async (key, token, stampedAt) => {
    const row = find(key);
    if (
      row &&
      row.claimToken === token &&
      row.statusPostedAt?.getTime() === stampedAt.getTime()
    ) {
      row.statusPostedAt = null;
    }
  },
  setOwner: async (key, token, owner) => {
    const row = find(key);
    if (
      ownerLost ||
      !row ||
      row.claimToken !== token ||
      row.dispatchSendStartedAt
    ) {
      return 'claim_lost';
    }
    ownerWrites.push({ eventId: key.eventId, token, userId: owner.userId });
    row.owner = owner;
    row.ownerSettledAt = new Date(clock);
    return 'ok';
  },
  complete: async (key, token, outcome, now) => {
    const row = find(key);
    if (!row || row.claimToken !== token || row.dispatchCompletedAt) {
      return 'claim_lost';
    }
    row.dispatchCompletedAt = now;
    row.outcome = outcome;
    row.claimedAt = null;
    row.claimToken = null;
    return 'ok';
  },
};

const dispatchStore: SlackDispatchStore = {
  findByEvent: async (key) =>
    mappings.find((mapping) => keyOf(mapping) === keyOf(key)) ?? null,
  insertMapping: async (key, claimToken, insert) => {
    if ((failNext.insertMapping ?? 0) > 0) {
      failNext.insertMapping = (failNext.insertMapping ?? 0) - 1;
      throw new Error('crash before the mapping');
    }
    const row = find(key);
    if (!row || row.claimToken !== claimToken) {
      if (mappings.some((mapping) => keyOf(mapping) === keyOf(key))) {
        return 'recorded';
      }
      return mappings.some((m) => m.userMessageId === insert.userMessageId)
        ? 'duplicate_message'
        : 'claim_lost';
    }
    if (mappings.some((mapping) => keyOf(mapping) === keyOf(key))) {
      return 'recorded';
    }
    if (mappings.some((m) => m.userMessageId === insert.userMessageId)) {
      return 'duplicate_message';
    }
    mappings.push({
      ...insert,
      teamId: row.teamId,
      appId: row.appId,
      eventId: row.eventId,
      channelId: row.channelId,
      threadTs: row.threadTs,
      messageTs: row.messageTs,
      senderUserId: row.senderUserId,
    });
    return 'inserted';
  },
};

const noticeStore: SlackSetupNoticeStore = {
  reserve: async (key, reason, now) => {
    notices.set([key.teamId, key.appId, key.slackUserId].join('/'), {
      sentAt: now,
      reason,
    });
    return { reserved: true, previous: null };
  },
  revert: () => Promise.reject(new Error('unused')),
  prune: async () => 0,
};

function linked(
  overrides: Partial<{ online: boolean; name: string }> = {},
): SlackMentionTarget {
  return {
    ok: true,
    userId: 7,
    linkId: 41,
    connection: { id: 501, externalId: CONNECTION_ID },
    desktop: {
      remoteId: REMOTE_ID,
      relayDeviceId: 'relay-device-1',
      name: overrides.name ?? COMPUTER,
      online: overrides.online ?? true,
    },
  };
}

function dedupingComputer(): (
  message: SlackOrchestratorMessage,
) => Promise<SlackOrchestratorSendReply> {
  const seen = new Set<string>();
  return async (message) => {
    const pair = `${message.chatId}/${message.userMessageId}`;
    const outcome = seen.has(pair) ? 'already_applied' : 'applied';
    seen.add(pair);
    return {
      commandId: message.commandId,
      revision: 1,
      outcome,
      worktreeId: 'slack-entry-1',
      ...(outcome === 'applied' ? { delivery: 'accepted' as const } : {}),
    };
  };
}

function slackResult(method: string): SlackApiResult {
  const queue = slackAnswers.get(method);
  const next = queue?.shift();
  return next ?? { ok: true, body: {} };
}

let connectionUses: number[] = [];
let agentPost: SlackAgentThreadPost | null = null;
let ownerChat: string | null = null;
let offlineNotedAt: Date | null = null;
let takesAgentThreads = true;
const deps = (): SlackDispatchDeps => ({
  events: eventStore,
  dispatches: dispatchStore,
  notices: noticeStore,
  followUps: {
    isEligible: async (key, message) => {
      eligibilityReads.push({ key, message });
      return eligibleAnswer();
    },
    isAmbientEligible: async (message) => {
      ambientReads.push(message);
      return ambientAnswer();
    },
    ambientBudget: async () => ({ channelFull: false, ownersFull: new Set() }),
    topicTriageLoad: async () => ({ channel: 1, people: new Map() }),
    stopConversation: async (key, beforeMessageTs, now) => {
      stopWrites.push({ key, beforeMessageTs, now });
    },
  },
  agentThreads: {
    findStarter: async (owner, userId) =>
      owner.threadTs === THREAD_TS && userId === agentPost?.userId
        ? agentPost
        : null,
    findOwnerChat: async () => ownerChat,
    reserveOfflineNote: async (_owner, now) => {
      if (offlineNotedAt !== null) return false;
      offlineNotedAt = now;
      return true;
    },
    revertOfflineNote: async (_owner, notedAt) => {
      if (offlineNotedAt?.getTime() === notedAt.getTime())
        offlineNotedAt = null;
    },
  },
  decryptAgentPost: ({ textEnc }) => textEnc.slice(4),
  members: {
    readMembers: async (ref, userIds, maxAgeMs, failureCooldownMs) => {
      expect(maxAgeMs).toBe(SLACK_MEMBER_LIST_MAX_AGE_MS);
      expect(failureCooldownMs).toBe(SLACK_MEMBER_FILL_COOLDOWN_MS);
      memberReads.push({ ref, userIds });
      const list = memberLists.get(ref.channelId);
      if (list?.fresh === true) {
        return {
          kind: 'fresh',
          members: new Set(userIds.filter((id) => list.members.has(id))),
        };
      }
      return list?.cooling === true ? { kind: 'cooling' } : { kind: 'stale' };
    },
    markFillFailed: async (ref, startedAt) => {
      expect(startedAt).toEqual(FILL_STARTED);
      fillFailures.push(ref);
      const list = memberLists.get(ref.channelId);
      if (list !== undefined) {
        list.cooling = true;
        list.leased = false;
      }
    },
    releaseFill: async (ref, startedAt) => {
      expect(startedAt).toEqual(FILL_STARTED);
      const list = memberLists.get(ref.channelId);
      if (list !== undefined) list.leased = false;
    },
    beginFill: async (ref) => {
      const list = memberLists.get(ref.channelId) ?? {
        fresh: false,
        members: new Set<string>(),
      };
      if (fillBusy || list.leased === true) return null;
      memberLists.set(ref.channelId, { ...list, leased: true });
      return FILL_STARTED;
    },
    commitFill: async (ref, startedAt, members) => {
      expect(startedAt).toEqual(FILL_STARTED);
      const answer = commitAnswer();
      const held = memberLists.get(ref.channelId);
      if (held !== undefined) held.leased = false;
      if (answer === 'committed') {
        fillCommits.push({ ref, members });
        memberLists.set(ref.channelId, {
          fresh: true,
          members: new Set(members),
        });
      }
      return answer;
    },
  },
  resolve: async (input) => {
    resolverInputs.push(input);
    return resolveAnswer(input);
  },
  markConnectionUsed: async (connectionId) => {
    connectionUses.push(connectionId);
  },
  openSession: async (input): Promise<SlackSessionOpenResult> => {
    opens.push(input);
    if (!input.online) return { ok: false, code: 'host_offline' };
    const refusal = await openAnswer();
    if (refusal !== null) return { ok: false, code: refusal };
    return {
      ok: true,
      session: {
        takesAgentThreads,
        send: async (message) => {
          sends.push(message);
          return sendAnswer(message);
        },
        turnStatus: () => Promise.reject(new Error('unused')),
        readReply: () => Promise.reject(new Error('unused')),
        readFollowing: () => Promise.reject(new Error('unused')),
        scoreRelevance: async (text) => {
          relevanceAsks.push({ relayDeviceId: input.relayDeviceId, text });
          return relevanceAnswer(input.relayDeviceId);
        },
      },
      release: () => {
        releases += 1;
      },
    };
  },
  botToken: () => botTokenAnswer(),
  attribution,
  slack: {
    postMessage: async (token, message) => {
      posts.push({ method: 'postMessage', token, args: { ...message } });
      return slackResult('postMessage');
    },
    postEphemeral: async (token, message) => {
      posts.push({ method: 'postEphemeral', token, args: { ...message } });
      return slackResult('postEphemeral');
    },
    addReaction: async (token, target) => {
      posts.push({ method: 'addReaction', token, args: { ...target } });
      return slackResult('addReaction');
    },
    userInfo: async (_token, user) => {
      userInfoReads.push(user);
      return userInfoAnswer();
    },
    conversationMembers: async (_token, page) => {
      memberCalls.push({ ...page });
      clock += memberCallMs;
      return memberPages.shift() ?? { ok: false, error: 'unexpected_call' };
    },
    setAgentSessionStatus: async (token, target) => {
      posts.push({ method: 'setStatus', token, args: { ...target } });
      return slackResult('setStatus');
    },
    findBotMessageWithKey: async (token, target) => {
      posts.push({ method: 'read', token, args: { ...target } });
      return readBack === null ? 'not_found' : readBack();
    },
  },
  publishReply: async (job) => {
    const status = publishStatus();
    if (status === 'published') replyJobs.push(job);
    return status === 'published'
      ? { status, eventId: job.eventId, messageId: 'm1' }
      : { status, eventId: job.eventId };
  },
  decryptText: (_key, textEnc) => {
    if (!textEnc.startsWith('enc:')) throw new Error('foreign envelope');
    return textEnc.slice(4);
  },
  copy: { product: PRODUCT, origin: ORIGIN },
  logger: {
    info: (message, meta) => logs.push({ level: 'info', message, meta }),
    warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
    error: (message, meta) => logs.push({ level: 'error', message, meta }),
  },
  now: () => new Date(clock),
  sleep: async (ms, signal) => {
    if (sleepImpl !== null) return sleepImpl(ms, signal);
    if (signal.aborted) return;
    clock += ms;
  },
  newToken: () => {
    tokenSeq += 1;
    return `00000000-0000-4000-8000-${String(tokenSeq).padStart(12, '0')}`;
  },
});

const jobFor = (
  row: SlackEventKey & { readonly eventType?: string },
): SlackDispatchJob => ({
  schemaVersion: 1,
  teamId: row.teamId,
  appId: row.appId,
  eventId: row.eventId,
  eventType: row.eventType ?? 'app_mention',
});

function deliver(
  row: SlackEventKey = rows[0] ?? rowFixture(),
  options: { attempt?: number; signal?: AbortSignal } = {},
): Promise<'ack' | 'nack'> {
  return handleSlackDispatchJob(
    jobFor(row),
    {
      deliveryAttempt: options.attempt ?? 1,
      signal: options.signal ?? new AbortController().signal,
    },
    deps(),
  );
}

const ephemerals = () =>
  posts.filter((post) => post.method === 'postEphemeral');
const inThread = () => posts.filter((post) => post.method === 'postMessage');
const reactions = () => posts.filter((post) => post.method === 'addReaction');
const statuses = () => posts.filter((post) => post.method === 'setStatus');
const tabOf = (owner: string): string =>
  slackTabChatId({
    teamId: TEAM,
    channelId: CHANNEL,
    threadTs: MESSAGE_TS,
    senderUserId: owner,
  });
const readsMembers = (): void => {
  botTokenAnswer = async () => ({
    botToken: BOT_TOKEN,
    botUserId: BOT,
    scopes: ['users:read', 'channels:read', 'groups:read'],
  });
};
const outcomeOf = (row: SlackEventKey = rows[0] ?? rowFixture()) =>
  find(row)?.outcome ?? null;

beforeEach(() => {
  attribution = createSlackAttributionResolver({
    userInfo: async () => ({
      ok: true,
      body: { user: { profile: { display_name: 'Aaron' } } },
    }),
    ownerImage: async () => OWNER_IMAGE,
    ownerBotImages: async () => null,
    now: () => new Date(clock),
    logger: { warn: () => undefined },
  });
  connectionUses = [];
  agentPost = null;
  ownerChat = null;
  offlineNotedAt = null;
  takesAgentThreads = true;
  clock = START;
  tokenSeq = 0;
  rows = [rowFixture()];
  mappings = [];
  notices = new Map();
  resolverInputs = [];
  resolveAnswer = () => linked();
  opens = [];
  openAnswer = async () => null;
  sends = [];
  sendAnswer = dedupingComputer();
  releases = 0;
  posts = [];
  slackAnswers = new Map();
  readBack = null;
  replyJobs = [];
  publishStatus = () => 'published';
  botTokenAnswer = async () => ({
    botToken: BOT_TOKEN,
    botUserId: BOT,
    scopes: ['users:read'],
  });
  failNext = {};
  sleepImpl = null;
  relevanceAnswer = () => Promise.reject(new Error('unused'));
  relevanceAsks = [];
  eligibilityReads = [];
  eligibleAnswer = async () => true;
  stopWrites = [];
  ambientReads = [];
  ambientAnswer = async () => true;
  userInfoReads = [];
  userInfoAnswer = () => MEMBER;
  memberLists = new Map();
  fillFailures = [];
  memberReads = [];
  memberPages = [];
  memberCalls = [];
  fillCommits = [];
  commitAnswer = () => 'committed';
  ownerWrites = [];
  ownerLost = false;
  fillBusy = false;
  memberCallMs = 0;
  logs.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
  const recorded = inspect(logs, { depth: 8 });
  for (const sentinel of [
    TEXT,
    BOT_TOKEN,
    SENDER,
    OTHER_SENDER,
    CHANNEL,
    DM_CHANNEL,
    COMPUTER,
    UNKNOWN_REFUSAL,
    GATE_OFF,
    THREAD_REMOVED,
  ]) {
    expect(recorded).not.toContain(sentinel);
  }
});

describe('dispatch', () => {
  it('sends the mention once under derived IDs, records it, sets the status and hands off', async () => {
    expect(await deliver()).toBe('ack');
    expect(sends).toEqual([
      {
        commandId: slackDispatchCommandId({
          teamId: TEAM,
          appId: APP,
          eventId: 'Ev0000000001',
        }),
        chatId: slackTabChatId({
          teamId: TEAM,
          channelId: CHANNEL,
          threadTs: MESSAGE_TS,
          senderUserId: SENDER,
        }),
        userMessageId: slackUserMessageId({
          teamId: TEAM,
          channelId: CHANNEL,
          messageTs: MESSAGE_TS,
        }),
        text: TEXT,
      },
    ]);
    expect(mappings).toEqual([
      expect.objectContaining({
        teamId: TEAM,
        appId: APP,
        eventId: 'Ev0000000001',
        channelId: CHANNEL,
        threadTs: MESSAGE_TS,
        messageTs: MESSAGE_TS,
        senderUserId: SENDER,
        userId: 7,
        slackAccountLinkId: 41,
        remoteId: REMOTE_ID,
        relayDeviceId: 'relay-device-1',
        chatId: sends[0]?.chatId,
        userMessageId: sends[0]?.userMessageId,
        worktreeId: 'slack-entry-1',
        delivery: 'accepted',
        sentAt: new Date(START),
        source: 'mention',
      }),
    ]);
    expect(statuses()).toEqual([
      {
        method: 'setStatus',
        token: BOT_TOKEN,
        args: { channel: CHANNEL, threadTs: MESSAGE_TS, status: 'processing' },
      },
    ]);
    expect(reactions()).toEqual([]);
    expect(replyJobs).toEqual([
      { schemaVersion: 1, teamId: TEAM, appId: APP, eventId: 'Ev0000000001' },
    ]);
    expect(outcomeOf()).toBe('dispatched');
    expect(releases).toBe(1);
    expect(ephemerals()).toEqual([]);
    expect(inThread()).toEqual([]);
    expect(connectionUses).toEqual([501]);
  });
});

describe('exactly once', () => {
  it('a crash after the send resends the same IDs and records once', async () => {
    failNext.insertMapping = 1;
    expect(await deliver()).toBe('nack');
    expect(find(rows[0] ?? rowFixture())?.claimToken).toBeNull();
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(mappings).toHaveLength(1);
    expect(mappings[0]?.delivery).toBeNull();
    expect(replyJobs).toHaveLength(1);
    expect(outcomeOf()).toBe('dispatched');
  });

  it('a crash after the mapping hands off without resending', async () => {
    publishStatus = () => 'failed';
    expect(await deliver()).toBe('nack');
    expect(mappings).toHaveLength(1);
    expect(replyJobs).toEqual([]);
    publishStatus = () => 'published';
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(resolverInputs).toHaveLength(1);
    expect(replyJobs).toHaveLength(1);
  });

  it('two concurrent copies send once; the waiter acks once the holder completes', async () => {
    const results = await Promise.all([deliver(), deliver()]);
    expect(results).toEqual(['ack', 'ack']);
    expect(sends).toHaveLength(1);
    expect(mappings).toHaveLength(1);
    expect(replyJobs).toHaveLength(1);
  });
});

describe('one reply per message', () => {
  it('a second event for the same message gets no mapping and no reply job', async () => {
    rows.push(rowFixture({ eventId: 'Ev0000000002' }));
    await deliver(rows[0]);
    expect(await deliver(rows[1])).toBe('ack');
    expect(mappings).toHaveLength(1);
    expect(replyJobs).toHaveLength(1);
    expect(outcomeOf(rows[1])).toBe('duplicate_message');
  });
});

describe('never lost', () => {
  const holdClaim = (): void => {
    const row = rows[0];
    if (!row) throw new Error('no row');
    row.claimedAt = clock;
    row.claimToken = '00000000-0000-4000-8000-999999999999';
  };

  it('a copy that meets a live claim takes over when it lapses', async () => {
    holdClaim();
    expect(await deliver()).toBe('ack');
    expect(clock - START).toBeGreaterThanOrEqual(SLACK_DISPATCH_CLAIM_LEASE_MS);
    expect(sends).toHaveLength(1);
  });

  it('a mapping insert that finds the claim gone nacks and publishes nothing', async () => {
    sendAnswer = async (message) => {
      const row = rows[0];
      if (row) row.claimToken = '00000000-0000-4000-8000-999999999999';
      return dedupingComputer()(message);
    };
    expect(await deliver()).toBe('nack');
    expect(mappings).toEqual([]);
    expect(replyJobs).toEqual([]);
  });
});

describe('the per-sender tab', () => {
  const tab = (overrides: Partial<Parameters<typeof slackTabChatId>[0]> = {}) =>
    slackTabChatId({
      teamId: TEAM,
      channelId: CHANNEL,
      threadTs: THREAD_TS,
      senderUserId: SENDER,
      ...overrides,
    });

  it('is a function of exactly team, channel, root thread and sender', () => {
    expect(tab()).toBe(tab());
    expect(tab({ senderUserId: OTHER_SENDER })).not.toBe(tab());
    expect(tab({ threadTs: MESSAGE_TS })).not.toBe(tab());
    expect(tab({ channelId: 'C0CHANNEL02' })).not.toBe(tab());
    expect(tab({ teamId: 'T0TESTBBBB' })).not.toBe(tab());
    expect(slackTabChatId.length).toBe(1);
  });
});

describe('the trust boundary', () => {
  it("resolves only the row's own sender, with its stored team passed through", async () => {
    rows = [
      rowFixture({ senderTeamId: 'T0TESTBBBB', enterpriseId: 'E0123ABCD' }),
    ];
    await deliver();
    expect(resolverInputs).toEqual([
      {
        appId: APP,
        installTeamId: TEAM,
        userTeamId: 'T0TESTBBBB',
        slackUserId: SENDER,
        enterpriseId: 'E0123ABCD',
      },
    ]);
  });

  it('never opens a session for a sender who is not linked', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await deliver();
    expect(opens).toEqual([]);
    expect(sends).toEqual([]);
  });
});

describe('send and open refusals', () => {
  const rejected =
    (reason?: string, outcome = 'rejected') =>
    async (
      message: SlackOrchestratorMessage,
    ): Promise<SlackOrchestratorSendReply> => ({
      commandId: message.commandId,
      revision: 1,
      outcome,
      ...(reason === undefined ? {} : { reason }),
    });

  it('an unknown refusal logs its class and fingerprint, never its prose', async () => {
    sendAnswer = rejected(UNKNOWN_REFUSAL);
    await deliver();
    const logged = logs.find(
      (entry) => entry.message === 'slack_dispatch.send_rejected',
    );
    expect(logged?.meta).toMatchObject({
      refusal: 'other',
      reasonLength: UNKNOWN_REFUSAL.length,
      reasonHash: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
  });
});

describe('offline', () => {
  it('posts one ephemeral status naming the computer, across retries, and nothing in the thread', async () => {
    resolveAnswer = () => linked({ online: false });
    slackAnswers.set('postEphemeral', [{ ok: false, error: 'request_failed' }]);
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBe('offline:post_unknown');
    expect(ephemerals()).toHaveLength(1);
    const text = String(ephemerals()[0]?.args.text);
    expect(text).toContain(`${COMPUTER} is offline`);
    expect(text).toContain(
      `<${ORIGIN}/slack/connect?change=1|switch to another computer>`,
    );
    expect(ephemerals()[0]?.args.user).toBe(SENDER);
    expect(inThread()).toEqual([]);
    expect(sends).toEqual([]);
    expect(connectionUses).toEqual([]);
  });
});

describe('greeting', () => {
  beforeEach(() => {
    rows = [
      rowFixture({ textEnc: null, keyVersion: null, dispatchAttempts: 1 }),
    ];
  });

  it('a retry reads back first and does not post when the greeting is there', async () => {
    readBack = async () => 'found';
    await deliver(undefined, { attempt: 2 });
    expect(inThread()).toEqual([]);
    expect(outcomeOf()).toBe('greeting');
    const read = posts.find((post) => post.method === 'read');
    expect(read?.args.oldest).toBe(MESSAGE_TS);
  });
});

describe('posting rules', () => {
  it('a missing bot token posts nothing and completes on every posting path', async () => {
    botTokenAnswer = async () => null;
    for (const [answer, row] of [
      [{ ok: false, reason: 'not_linked' } as const, rowFixture()],
      [linked({ online: false }), rowFixture({ eventId: 'Ev0000000002' })],
      [
        linked(),
        rowFixture({
          eventId: 'Ev0000000003',
          textEnc: null,
          keyVersion: null,
        }),
      ],
    ] as const) {
      rows.push(row);
      resolveAnswer = () => answer;
      expect(await deliver(row)).toBe('ack');
      expect(outcomeOf(row)).toBe('refused:not_installed');
    }
    expect(posts).toEqual([]);
    expect(sends).toEqual([]);
  });
});

describe('giving up', () => {
  it('a failed reply publish nacks even on the final attempt', async () => {
    publishStatus = () => 'failed';
    expect(
      await deliver(undefined, { attempt: SLACK_DISPATCH_MAX_ATTEMPTS }),
    ).toBe('nack');
    expect(mappings).toHaveLength(1);
    expect(outcomeOf()).toBeNull();
  });
});

describe('thread follow-ups', () => {
  const REPLY_TS = '1732450100.000200';
  const conversation: SlackConversationKey = {
    teamId: TEAM,
    appId: APP,
    channelId: CHANNEL,
    threadTs: THREAD_TS,
    senderUserId: SENDER,
  };
  const followUp = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'message',
      messageTs: REPLY_TS,
      threadTs: THREAD_TS,
      textEnc: `enc:${TEXT}`,
      ...overrides,
    });
  const stopMention = (text: string, overrides: Partial<Row> = {}): Row =>
    rowFixture({
      threadTs: THREAD_TS,
      textEnc: `enc:<@${BOT}> ${text}`,
      ...overrides,
    });

  it('a follow-up that became ineligible under the claim never resolves, sends or reacts', async () => {
    rows = [followUp()];
    eligibleAnswer = async () => false;
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBe('follow_up_ineligible');
    expect(resolverInputs).toEqual([]);
    expect(opens).toEqual([]);
    expect(posts).toEqual([]);
    expect(replyJobs).toEqual([]);
  });

  const busy = async (
    message: SlackOrchestratorMessage,
  ): Promise<SlackOrchestratorSendReply> => ({
    commandId: message.commandId,
    revision: 0,
    outcome: 'rejected',
    reason:
      'This chat is running a turn. Send your message again when it finishes.',
  });

  it('replies while the Bot works are told once that it is busy, a mention always is, and none that the computer failed', async () => {
    const replies = [1, 2, 3].map((index) =>
      followUp({
        eventId: `Ev000000020${index}`,
        messageTs: `173245010${index}.000200`,
      }),
    );
    const mention = stopMention('are you there?', {
      eventId: 'Ev0000000204',
      messageTs: '1732450104.000200',
    });
    const afterwards = followUp({
      eventId: 'Ev0000000205',
      messageTs: '1732450105.000200',
    });
    rows = [...replies, mention, afterwards];
    sendAnswer = busy;
    for (const row of [...replies, mention])
      expect(await deliver(row)).toBe('ack');
    expect([...replies, mention].map((row) => outcomeOf(row))).toEqual([
      'refused:bot_busy',
      'refused:bot_busy:suppressed',
      'refused:bot_busy:suppressed',
      'refused:bot_busy',
    ]);
    expect(ephemerals()).toHaveLength(2);
    for (const { args } of ephemerals()) {
      expect(args.user).toBe(SENDER);
      expect(args.text).toMatch(/still working on an earlier request/);
      expect(args.text).not.toMatch(/computer|Open /);
    }
    expect(inThread()).toEqual([]);
    expect(mappings).toEqual([]);
    expect(
      logs.filter(({ message }) => message === 'slack_dispatch.send_rejected'),
    ).toEqual(
      Array.from({ length: 4 }, () =>
        expect.objectContaining({
          meta: expect.objectContaining({ refusal: 'bot_busy' }),
        }),
      ),
    );
    expect(logs.map(({ message }) => message)).not.toContain(
      'slack_dispatch.possible_orphan_turn',
    );

    clock += 60_000;
    sendAnswer = dedupingComputer();
    expect(await deliver(afterwards)).toBe('ack');
    expect(outcomeOf(afterwards)).toBe('dispatched');
    expect(mappings).toHaveLength(1);
    expect(ephemerals()).toHaveLength(2);

    sendAnswer = busy;
    const later = async (eventId: string, wait: number): Promise<unknown> => {
      clock += wait;
      const row = followUp({
        eventId,
        messageTs: `${eventId.slice(-10)}.000200`,
        eventTime: new Date(clock),
      });
      rows.push(row);
      await deliver(row);
      return outcomeOf(row);
    };
    expect(await later('Ev0000000206', 60_000)).toBe('refused:bot_busy');
    expect(await later('Ev0000000207', 60_000)).toBe(
      'refused:bot_busy:suppressed',
    );
    expect(await later('Ev0000000208', BUSY_NOTICE_WINDOW_MS)).toBe(
      'refused:bot_busy',
    );
    expect(ephemerals()).toHaveLength(4);
  });

  it('a busy notice Slack will not take ends as unposted, never as an unreachable computer', async () => {
    rows = [followUp()];
    sendAnswer = busy;
    slackAnswers.set('postEphemeral', [{ ok: false, error: 'internal_error' }]);
    expect(
      await deliver(undefined, { attempt: SLACK_DISPATCH_MAX_ATTEMPTS }),
    ).toBe('ack');
    expect(outcomeOf()).toBe('refused:bot_busy:post_failed');
    expect(ephemerals()).toHaveLength(1);
  });

  it('"stop", "Stop." and "STOP!" stop the conversation with a 👍, never resolving or sending', async () => {
    for (const [index, text] of ['stop', 'Stop.', 'STOP!'].entries()) {
      const row = stopMention(text, { eventId: `Ev000000010${index}` });
      rows = [row];
      posts = [];
      stopWrites = [];
      expect(await deliver(row)).toBe('ack');
      expect(outcomeOf(row)).toBe('stopped');
      expect(stopWrites).toEqual([
        {
          key: conversation,
          beforeMessageTs: MESSAGE_TS,
          now: new Date(START),
        },
      ]);
      expect(posts).toEqual([
        {
          method: 'addReaction',
          token: BOT_TOKEN,
          args: { channel: CHANNEL, timestamp: MESSAGE_TS, name: 'thumbsup' },
        },
      ]);
    }
    expect(resolverInputs).toEqual([]);
    expect(opens).toEqual([]);
    expect(mappings).toEqual([]);
    expect(replyJobs).toEqual([]);
  });
});

describe('replies in a thread an agent started', () => {
  const REPLY_TS = '1732450100.000200';
  const POSTED = 'sentinel the nightly build failed';
  const post = (
    overrides: Partial<SlackAgentThreadPost> = {},
  ): SlackAgentThreadPost => ({
    userId: 7,
    keyHash: 'key',
    botId: null,
    sourceProjectId: 'sentinel-project',
    sourceWorktreeId: 'sentinel-task',
    sourceChatId: 'sentinel-chat',
    textEnc: `enc:${POSTED}`,
    keyVersion: 'v1',
    ...overrides,
  });
  const reply = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'message',
      messageTs: REPLY_TS,
      threadTs: THREAD_TS,
      textEnc: `enc:${TEXT}`,
      ...overrides,
    });
  const fromTeammate = (): Row =>
    reply({
      eventType: 'ambient',
      senderUserId: OTHER_SENDER,
      owner: { userId: SENDER, teamId: TEAM },
    });
  const inThreadOf = {
    teamId: TEAM,
    channelId: CHANNEL,
    threadTs: THREAD_TS,
  };
  const teammateTab = slackTabChatId({ ...inThreadOf, senderUserId: SENDER });

  it.each<[string, Partial<SlackAgentThreadPost>, string]>([
    [
      'a Bot',
      { botId: 'bot_sentinel', sourceProjectId: 'bot--sentinel' },
      'bot_sentinel',
    ],
    ['a worktree chat', {}, 'app_advisor'],
    ['a Cowork chat', { sourceProjectId: 'cowork-sentinel' }, 'app_advisor'],
  ])(
    'the owner gets the post and its chat, a teammate only the agent that answers (%s)',
    async (_starter, overrides, botId) => {
      agentPost = post(overrides);
      rows = [reply()];
      expect(await deliver()).toBe('ack');
      const chatId = slackAgentThreadChatId({
        ...inThreadOf,
        ownerUserId: SENDER,
        sourceChatId: agentPost.sourceChatId,
      });
      expect(chatId).not.toBe(teammateTab);
      expect(sends).toEqual([
        expect.objectContaining({
          chatId,
          thread: {
            botId,
            source: {
              projectId: agentPost.sourceProjectId,
              worktreeId: 'sentinel-task',
              chatId: 'sentinel-chat',
              message: POSTED,
            },
          },
        }),
      ]);
      expect(mappings).toEqual([expect.objectContaining({ chatId })]);

      sends = [];
      mappings = [];
      rows = [fromTeammate()];
      expect(await deliver()).toBe('ack');
      expect(sends).toEqual([
        expect.objectContaining({
          chatId: teammateTab,
          turn: 'ambient',
          thread: { botId },
        }),
      ]);
      const sent = JSON.stringify(sends);
      for (const secret of [
        POSTED,
        agentPost.sourceProjectId,
        'sentinel-task',
        'sentinel-chat',
      ])
        expect(sent).not.toContain(secret);
    },
  );

  it.each([
    ['a chat of its own, after the post is gone', 'sentinel-owner-chat', false],
    [
      "the thread's own chat, when an agent posts there later",
      teammateTab,
      true,
    ],
  ])(
    "the owner's later replies stay in the chat their first one started (%s)",
    async (_where, chatId, posted) => {
      agentPost = posted ? post() : null;
      ownerChat = chatId;
      rows = [reply()];
      expect(await deliver()).toBe('ack');
      expect(sends).toEqual([expect.objectContaining({ chatId })]);
      expect(sends[0]).not.toHaveProperty('thread');

      sends = [];
      rows = [
        {
          ...fromTeammate(),
          eventId: 'Ev0000000002',
          messageTs: '1732450200.000200',
        },
      ];
      expect(await deliver()).toBe('ack');
      expect(sends).toEqual([
        expect.objectContaining({ chatId: teammateTab, turn: 'ambient' }),
      ]);
      expect(sends[0]).not.toHaveProperty('thread');
    },
  );

  it('a computer too old for agent threads still gets the reply, as an ordinary follow-up', async () => {
    agentPost = post();
    takesAgentThreads = false;
    rows = [reply()];
    expect(await deliver()).toBe('ack');
    expect(sends).toEqual([expect.objectContaining({ chatId: teammateTab })]);
    expect(sends[0]).not.toHaveProperty('thread');
  });

  it('an offline computer gets the owner one private note per thread, and a teammate none', async () => {
    agentPost = post();
    resolveAnswer = () => linked({ online: false });
    rows = [
      fromTeammate(),
      reply({ eventId: 'Ev0000000002' }),
      reply({ eventId: 'Ev0000000003', messageTs: '1732450200.000200' }),
    ];
    for (const row of [...rows]) expect(await deliver(row)).toBe('ack');
    expect(ephemerals().map(({ args }) => args.user)).toEqual([SENDER]);
    expect(inThread()).toEqual([]);
    expect(sends).toEqual([]);
  });

  it('the offline note is posted by a later reply when Slack refused the first', async () => {
    agentPost = post();
    resolveAnswer = () => linked({ online: false });
    slackAnswers.set('postEphemeral', [
      { ok: false, error: 'user_not_in_channel' },
    ]);
    rows = [
      reply(),
      reply({ eventId: 'Ev0000000002', messageTs: '1732450200.000200' }),
    ];
    for (const row of [...rows]) await deliver(row);
    expect(ephemerals()).toHaveLength(2);
    expect(offlineNotedAt).not.toBeNull();
  });
});

describe('ambient messages (CAN-9801)', () => {
  const OWNER = 'U0OWNER001';
  const OWNER_TEAM = 'T0OWNTEAM1';
  const REPLY_TS = '1732450100.000200';
  const ambient = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'ambient',
      messageTs: REPLY_TS,
      threadTs: THREAD_TS,
      owner: { userId: OWNER, teamId: OWNER_TEAM },
      textEnc: `enc:${TEXT}`,
      ...overrides,
    });
  const deliverAmbient = (): Promise<'ack' | 'nack'> => deliver();

  afterEach(() => {
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [OWNER, OWNER_TEAM, REPLY_TS]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it("resolves the owner, never the sender, and sends to the owner's tab as an ambient turn", async () => {
    rows = [ambient()];
    expect(await deliverAmbient()).toBe('ack');
    expect(resolverInputs).toEqual([
      expect.objectContaining({ slackUserId: OWNER, userTeamId: OWNER_TEAM }),
    ]);
    expect(ambientReads).toEqual([
      {
        teamId: TEAM,
        appId: APP,
        channelId: CHANNEL,
        threadTs: THREAD_TS,
        eventId: 'Ev0000000001',
        messageTs: REPLY_TS,
        senderUserId: SENDER,
      },
    ]);
    const ownerTab = slackTabChatId({
      teamId: TEAM,
      channelId: CHANNEL,
      threadTs: THREAD_TS,
      senderUserId: OWNER,
    });
    expect(sends).toEqual([
      expect.objectContaining({
        chatId: ownerTab,
        text: slackAmbientText(TEXT),
        turn: 'ambient',
      }),
    ]);
    expect(sends[0]?.userMessageId).toBe(
      `ambient-${slackUserMessageId({ teamId: TEAM, channelId: CHANNEL, messageTs: REPLY_TS })}`,
    );
    expect(sends[0]?.userMessageId).toMatch(ID_PATTERN);
    expect(SLACK_AMBIENT_NOTE).toContain(SLACK_NO_REPLY_MARKER);
    expect(mappings).toEqual([
      expect.objectContaining({ source: 'ambient', chatId: ownerTab }),
    ]);
    expect(posts).toEqual([]);
    expect(replyJobs).toHaveLength(1);
    expect(outcomeOf()).toBe('dispatched');
  });

  it('an ambient message that lost its claim, was stopped or answered never resolves or sends', async () => {
    rows = [ambient()];
    ambientAnswer = async () => false;
    expect(await deliverAmbient()).toBe('ack');
    expect(outcomeOf()).toBe('ambient_ineligible');
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("tells the sender nothing about the owner's computer: offline, refused, stale, outdated or given up", async () => {
    const cases: [string, () => void][] = [
      ['offline', () => (resolveAnswer = () => linked({ online: false }))],
      [
        'refused:not_linked',
        () => (resolveAnswer = () => ({ ok: false, reason: 'not_linked' })),
      ],
      [
        'stale',
        () => {
          clock = START + SLACK_DISPATCH_STALE_AFTER_MS + 1;
        },
      ],
      [
        'refused:desktop_gate_off',
        () =>
          (sendAnswer = async (message) => ({
            commandId: message.commandId,
            revision: 1,
            outcome: 'rejected',
            reason: GATE_OFF,
          })),
      ],
      [
        'refused:desktop_outdated',
        () =>
          (sendAnswer = async (message) => ({
            commandId: message.commandId,
            revision: 1,
            outcome: 'rejected',
            reason: ROUTING_UPDATE,
          })),
      ],
      [
        'refused:ambient_unavailable',
        () =>
          (sendAnswer = async (message) => ({
            commandId: message.commandId,
            revision: 1,
            outcome: 'rejected',
            reason: AMBIENT_UNAVAILABLE,
          })),
      ],
    ];
    for (const [outcome, arrange] of cases) {
      clock = START;
      rows = [ambient()];
      resolveAnswer = () => linked();
      sendAnswer = dedupingComputer();
      arrange();
      expect(await deliverAmbient()).toBe('ack');
      expect([outcome, outcomeOf()]).toEqual([outcome, outcome]);
    }
    clock = START;
    rows = [ambient()];
    sendAnswer = async () => {
      throw new Error('relay down');
    };
    expect(
      await handleSlackDispatchJob(
        { ...jobFor(rows[0] ?? ambient()), eventType: 'ambient' },
        { deliveryAttempt: 5, signal: new AbortController().signal },
        deps(),
      ),
    ).toBe('ack');
    expect(outcomeOf()).toBe('failed');
    expect(posts).toEqual([]);
    expect(notices.size).toBe(0);
  });

  it('a guest, a bot or a sender whose lookup fails never reaches the owner, silently', async () => {
    const answers: SlackApiResult[] = [
      {
        ok: true,
        body: { user: { is_restricted: true, is_ultra_restricted: false } },
      },
      {
        ok: true,
        body: { user: { is_restricted: false, is_ultra_restricted: true } },
      },
      {
        ok: true,
        body: {
          user: {
            is_restricted: false,
            is_ultra_restricted: false,
            is_bot: true,
          },
        },
      },
      { ok: true, body: { user: {} } },
      { ok: false, error: 'user_not_found' },
    ];
    for (const answer of answers) {
      rows = [ambient()];
      userInfoAnswer = () => answer;
      expect(await deliverAmbient()).toBe('ack');
      expect(outcomeOf()).toBe('ambient_ineligible');
    }
    expect(userInfoReads.every((user) => user === SENDER)).toBe(true);
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('an install without users:read drops every ambient message without a lookup, and says so in the log', async () => {
    botTokenAnswer = async () => ({
      botToken: BOT_TOKEN,
      botUserId: BOT,
      scopes: ['chat:write'],
    });
    rows = [ambient()];
    expect(await deliverAmbient()).toBe('ack');
    expect(outcomeOf()).toBe('ambient_ineligible');
    expect(userInfoReads).toEqual([]);
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
    expect(
      logs.filter(
        (entry) => entry.message === 'slack.ambient.users_read_missing',
      ),
    ).toEqual([
      {
        level: 'warn',
        message: 'slack.ambient.users_read_missing',
        meta: undefined,
      },
    ]);
  });
});

describe('tagged messages (CAN-9802)', () => {
  const DANA = 'U0DANA0001';
  const REPLY_TS = '1732450200.000300';
  const QUESTION = `<@${AARON}> is staging down?`;
  const tagged = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'tagged',
      owner: { userId: AARON, teamId: TEAM },
      ownerCandidates: [AARON],
      textEnc: `enc:${QUESTION}`,
      ...overrides,
    });
  const deliverTagged = (attempt = 1): Promise<'ack' | 'nack'> =>
    deliver(undefined, { attempt });
  const page = (members: string[], next = ''): SlackApiResult => ({
    ok: true,
    body: { members, response_metadata: { next_cursor: next } },
  });
  const ref = { teamId: TEAM, appId: APP, channelId: CHANNEL };

  beforeEach(() => {
    readsMembers();
  });

  afterEach(() => {
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [AARON, BEA, DANA, MESSAGE_TS]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it("the same post in a private channel Aaron isn't in reaches nobody, silently", async () => {
    rows = [tagged()];
    memberPages = [page([DANA, BEA])];
    expect(await deliverTagged()).toBe('ack');
    expect(outcomeOf()).toBe('ambient_ineligible');
    expect(resolverInputs).toEqual([]);
    expect(opens).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('goes to the first tagged linked person who is a member, rewriting the owner under the claim', async () => {
    rows = [
      tagged({
        owner: { userId: BEA, teamId: TEAM },
        ownerCandidates: [BEA, AARON],
        textEnc: `enc:<@${BEA}> <@${AARON}> is staging down?`,
      }),
    ];
    memberLists.set(CHANNEL, { fresh: true, members: new Set([AARON]) });
    expect(await deliverTagged()).toBe('ack');
    expect(memberReads).toEqual([{ ref, userIds: [BEA, AARON] }]);
    expect(memberCalls).toEqual([]);
    expect(ownerWrites).toEqual([
      {
        eventId: 'Ev0000000001',
        token: '00000000-0000-4000-8000-000000000001',
        userId: AARON,
      },
    ]);
    expect(rows[0]?.owner).toEqual({ userId: AARON, teamId: TEAM });
    expect(resolverInputs).toEqual([
      expect.objectContaining({ slackUserId: AARON }),
    ]);
    expect(sends.map((sent) => sent.chatId)).toEqual([tabOf(AARON)]);
  });

  it('a fill that fails, runs past its page cap or its deadline finds nobody (fail closed)', async () => {
    const cases: [string, () => void][] = [
      [
        'slack_error',
        () => (memberPages = [{ ok: false, error: 'channel_not_found' }]),
      ],
      [
        'too_slow',
        () => {
          memberCallMs = 15_000;
          memberPages = Array.from({ length: 5 }, () => page([], 'more'));
        },
      ],
      ['malformed', () => (memberPages = [{ ok: true, body: {} }])],
      [
        'too_large',
        () =>
          (memberPages = Array.from({ length: SLACK_MEMBER_MAX_PAGES }, () =>
            page([AARON], 'more'),
          )),
      ],
    ];
    for (const [failure, arrange] of cases) {
      memberLists = new Map();
      memberCalls = [];
      memberCallMs = 0;
      clock = START;
      logs.length = 0;
      rows = [tagged()];
      arrange();
      expect(await deliverTagged()).toBe('ack');
      expect([failure, outcomeOf()]).toEqual([failure, 'ambient_ineligible']);
      expect(
        logs.filter(
          (line) => line.message === 'slack.tagged.members_unavailable',
        ),
      ).toEqual([
        {
          level: 'warn',
          message: 'slack.tagged.members_unavailable',
          meta: { teamId: TEAM, appId: APP, eventId: 'Ev0000000001', failure },
        },
      ]);
    }
    expect(fillCommits).toEqual([]);
    expect(fillFailures).toHaveLength(4);
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('a fill a leave or newer fill overtook, or one another worker runs, retries the message without cooling the channel', async () => {
    rows = [tagged()];
    memberPages = [page([AARON])];
    commitAnswer = () => 'changed';
    expect(await deliverTagged()).toBe('nack');
    fillBusy = true;
    expect(await deliverTagged(2)).toBe('nack');
    expect(memberCalls).toHaveLength(1);
    fillBusy = false;
    commitAnswer = () => 'committed';
    memberPages = [page([AARON])];
    expect(await deliverTagged(3)).toBe('ack');
    expect(outcomeOf()).toBe('dispatched');
    expect(fillFailures).toEqual([]);
    expect(
      logs
        .filter((line) => line.message === 'slack.tagged.members_unavailable')
        .map((line) => (line.meta as { failure?: unknown }).failure),
    ).toEqual(['changed', 'busy']);
  });

  it('an install without channels:read and groups:read reaches nobody, with no Slack call', async () => {
    botTokenAnswer = async () => ({
      botToken: BOT_TOKEN,
      botUserId: BOT,
      scopes: ['users:read', 'channels:read'],
    });
    rows = [tagged()];
    expect(await deliverTagged()).toBe('ack');
    expect(outcomeOf()).toBe('ambient_ineligible');
    expect(memberReads).toEqual([]);
    expect(memberCalls).toEqual([]);
    expect(sends).toEqual([]);
    expect(
      logs.filter(
        (line) => line.message === 'slack.tagged.membership_scopes_missing',
      ),
    ).toHaveLength(1);
  });

  it('a send that already started keeps the owner written before it, with no member read', async () => {
    rows = [
      tagged({
        owner: { userId: AARON, teamId: TEAM },
        ownerCandidates: [BEA, AARON],
        dispatchSendStartedAt: new Date(START),
      }),
    ];
    expect(await deliverTagged()).toBe('ack');
    expect(memberReads).toEqual([]);
    expect(ownerWrites).toEqual([]);
    expect(sends.map((sent) => sent.chatId)).toEqual([tabOf(AARON)]);
  });

  it('an owner rewrite that finds the claim gone sends nothing and retries', async () => {
    rows = [
      tagged({
        owner: { userId: BEA, teamId: TEAM },
        ownerCandidates: [BEA, AARON],
      }),
    ];
    memberLists.set(CHANNEL, { fresh: true, members: new Set([AARON]) });
    ownerLost = true;
    expect(await deliverTagged()).toBe('nack');
    expect(ownerWrites).toEqual([]);
    expect(rows[0]?.owner).toEqual({ userId: BEA, teamId: TEAM });
    expect(sends).toEqual([]);
  });
});

describe('direct messages (CAN-8124)', () => {
  const REPLY_TS = '1732450100.000200';
  const dm = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'direct_message',
      channelId: DM_CHANNEL,
      textEnc: `enc:${TEXT}`,
      ...overrides,
    });
  const deliverDm = (): Promise<'ack' | 'nack'> => deliver();

  beforeEach(() => {
    rows = [dm()];
  });

  it('is sent with the note, recorded as a DM, and titles its session', async () => {
    expect(await deliverDm()).toBe('ack');
    expect(sends.map((send) => send.text)).toEqual([
      slackDirectMessageText(TEXT),
    ]);
    expect(SLACK_DIRECT_MESSAGE_NOTE).toContain(SLACK_NO_REPLY_MARKER);
    expect(eligibilityReads).toEqual([]);
    expect(mappings).toEqual([
      expect.objectContaining({
        source: 'direct_message',
        channelId: DM_CHANNEL,
        threadTs: MESSAGE_TS,
        chatId: slackTabChatId({
          teamId: TEAM,
          channelId: DM_CHANNEL,
          threadTs: MESSAGE_TS,
          senderUserId: SENDER,
        }),
      }),
    ]);
    expect(statuses()).toEqual([
      {
        method: 'setStatus',
        token: BOT_TOKEN,
        args: {
          channel: DM_CHANNEL,
          threadTs: MESSAGE_TS,
          status: 'processing',
          title: TEXT,
        },
      },
    ]);
    expect(reactions()).toEqual([]);
    expect(replyJobs).toHaveLength(1);
    expect(outcomeOf()).toBe('dispatched');
  });
});

describe('topic posts (CAN-9803)', () => {
  const DEE = 'U0DEE00001';
  const EVE = 'U0EVE00001';
  const FAY = 'U0FAY00001';
  const QUESTION = 'anyone know why #12544 is red on main?';
  const topicRow = (overrides: Partial<Row> = {}): Row =>
    rowFixture({
      eventType: 'topic',
      owner: { userId: AARON, teamId: TEAM },
      ownerCandidates: [AARON],
      ownerCandidateWeights: [1.6],
      textEnc: `enc:${QUESTION}`,
      ...overrides,
    });
  const deliverTopic = (): Promise<'ack' | 'nack'> => deliver();
  const computers = (offline: readonly string[] = []): void => {
    resolveAnswer = (input) => ({
      ...linked({ online: !offline.includes(input.slackUserId) }),
      desktop: {
        remoteId: `remote-${input.slackUserId}`,
        relayDeviceId: `relay-${input.slackUserId}`,
        name: COMPUTER,
        online: !offline.includes(input.slackUserId),
      },
    });
  };
  const scores = (byPerson: Record<string, number | null>): void => {
    relevanceAnswer = async (relayDeviceId) =>
      byPerson[relayDeviceId.replace(/^relay-/, '')] ?? null;
  };
  let windowEnds: (() => void)[] = [];
  const triageLogs = (): unknown[] =>
    logs
      .filter((line) => line.message === 'slack.topic.triage')
      .map((line) => line.meta);

  beforeEach(() => {
    readsMembers();
    windowEnds = [];
    sleepImpl = (_ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
        windowEnds.push(resolve);
      });
    computers();
  });

  afterEach(() => {
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [
      AARON,
      BEA,
      DEE,
      EVE,
      FAY,
      QUESTION,
      '#12544',
      MESSAGE_TS,
    ]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it('a post matching five people reaches at most three computers and gets at most one reply', async () => {
    rows = [
      topicRow({
        ownerCandidates: [AARON, BEA, DEE, EVE, FAY],
        ownerCandidateWeights: [1.6, 1.3, 1, 1, 1],
      }),
    ];
    memberLists.set(CHANNEL, {
      fresh: true,
      members: new Set([AARON, BEA, DEE, EVE, FAY]),
    });
    computers([AARON]);
    scores({ [BEA]: 72, [DEE]: 91, [EVE]: 64, [FAY]: 99 });
    expect(await deliverTopic()).toBe('ack');
    expect(relevanceAsks.map((ask) => ask.relayDeviceId).sort()).toEqual([
      `relay-${BEA}`,
      `relay-${DEE}`,
      `relay-${EVE}`,
    ]);
    expect(ownerWrites).toEqual([expect.objectContaining({ userId: DEE })]);
    expect(sends.map((sent) => sent.chatId)).toEqual([tabOf(DEE)]);
    expect(triageLogs()).toEqual([
      expect.objectContaining({
        candidates: 5,
        contacted: 3,
        answered: 3,
        granted: true,
      }),
    ]);
  });

  it('a retry after the competition keeps its winner and asks nobody again', async () => {
    rows = [
      topicRow({
        ownerCandidates: [AARON, BEA],
        ownerCandidateWeights: [1.6, 1],
      }),
    ];
    memberLists.set(CHANNEL, { fresh: true, members: new Set([AARON, BEA]) });
    scores({ [AARON]: 70, [BEA]: 90 });
    const online = resolveAnswer;
    let resolvesLeft = 2;
    resolveAnswer = (input) => {
      if (resolvesLeft-- > 0) return online(input);
      throw new Error('resolver unavailable');
    };
    expect(await deliverTopic()).toBe('nack');
    expect(relevanceAsks).toHaveLength(2);
    expect(sends).toEqual([]);
    resolveAnswer = online;
    scores({ [AARON]: 95, [BEA]: 10 });
    expect(await deliverTopic()).toBe('ack');
    expect(relevanceAsks).toHaveLength(2);
    expect(sends.map((sent) => sent.chatId)).toEqual([tabOf(BEA)]);
    expect(triageLogs()).toHaveLength(1);
  });

  it('only members of the channel are asked; nobody a member reaches nobody', async () => {
    rows = [
      topicRow({
        ownerCandidates: [AARON, BEA],
        ownerCandidateWeights: [1.6, 1],
      }),
    ];
    memberLists.set(CHANNEL, { fresh: true, members: new Set([BEA]) });
    scores({ [AARON]: 100, [BEA]: 70 });
    await deliverTopic();
    expect(relevanceAsks.map((ask) => ask.relayDeviceId)).toEqual([
      `relay-${BEA}`,
    ]);
    expect(sends.map((sent) => sent.chatId)).toEqual([tabOf(BEA)]);
    memberLists.set(CHANNEL, { fresh: true, members: new Set<string>() });
    rows = [topicRow({ eventId: 'Ev0000000002' })];
    relevanceAsks = [];
    await deliverTopic();
    expect(relevanceAsks).toEqual([]);
    expect(outcomeOf()).toBe('ambient_ineligible');
  });
});
