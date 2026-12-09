/**
 * Golden: the Slack mention dispatch consumer (CAN-7607).
 *
 * Drives `handleSlackDispatchJob` over in-memory event, mapping and notice
 * stores with a fake clock, a scripted resolver, a scripted computer session,
 * a recording Slack API and a recording reply publisher. Pins exactly-once
 * dispatch across redeliveries, concurrent copies and crashes; one reply per
 * Slack message; that no copy acks an event it hasn't settled; the trust
 * boundary (only the row's sender is resolved, and the tab is derived from the
 * workspace, channel, root thread and sender alone); every refusal's notice
 * and the once-per-day limit; the desktop refusal contract strings; offline,
 * stale, greeting and give-up paths; the posting rules; and that no log line
 * carries text, tokens, Slack user or channel IDs, refusal prose or names.
 * Thread follow-ups: the row's event type decides, a follow-up re-checks its
 * eligibility under the claim, is sent framed and recorded as a follow-up,
 * and its stale and refused exits are silent; a mention that is "stop"
 * closes the conversation with a 👍 and never resolves or sends.
 * A delivered send stamps the Slack connection's last use.
 * Direct messages and the agent view (CAN-8124): a DM is sent with the DM
 * note, recorded as a DM, never eligibility-checked or stopped, and its
 * notices, statuses and greeting are unprefixed thread messages posted at
 * most once per event and never suppressed; a mention or DM gets the
 * "thinking" status on its first handoff (titled only at a DM's root) and 👀
 * only when that call fails, a follow-up keeps 👀, and a resend sets neither.
 * Context notes: a mention that replies inside a thread is sent with the
 * thread-reply note, a message with files with the attachment note after any
 * follow-up or DM note, and a message with files and no text is sent instead
 * of greeted; a root mention without files is sent as it is.
 *
 * What it does not prove: the Prisma adapters' SQL (claim against the
 * database clock, guarded mapping insert, notice reservation); the memory
 * stores stand in for them.
 */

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
  classifySlackSendRefusal,
  handleSlackDispatchJob,
  prepareSlackMentionText,
  slackDispatchOutcomes,
  SLACK_DISPATCH_CLAIM_LEASE_MS,
  SLACK_DISPATCH_MAX_ATTEMPTS,
  SLACK_DISPATCH_SEND_TIMEOUT_MS,
  SLACK_DISPATCH_SILENT_AFTER_MS,
  SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS,
  SLACK_DISPATCH_STALE_AFTER_MS,
  SLACK_DISPATCH_WORK_TIMEOUT_MS,
  type SlackDispatchDeps,
} from '@/lib/slack/dispatch';
import {
  gaveUpStatusText,
  SLACK_GREETINGS,
  staleStatusText,
  threadRefusedStatusText,
} from '@/lib/slack/dispatch-copy';
import {
  SLACK_DIRECT_MESSAGE_NOTE,
  slackDirectMessageText,
} from '@/lib/slack/direct-message-copy';
import {
  slackDispatchCommandId,
  slackTabChatId,
  slackUserMessageId,
} from '@/lib/slack/dispatch-ids';
import type { SlackDispatchJob } from '@/lib/slack/dispatch-publisher';
import {
  SLACK_THREAD_REPLY_NOTE,
  slackAttachmentNote,
} from '@/lib/slack/context-copy';
import {
  SLACK_FOLLOW_UP_NOTE,
  slackFollowUpText,
} from '@/lib/slack/follow-up-copy';
import type {
  SlackConversationKey,
  SlackFollowUpMessage,
} from '@/lib/slack/follow-up-store';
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

// Made-up fixtures; never real Slack ids or secrets.
const TEAM = 'T0TESTAAAA';
const APP = 'A0TESTAPP1';
const CHANNEL = 'C0CHANNEL01';
const DM_CHANNEL = 'D0DMCHAN001';
const SENDER = 'U0SENDER01';
const OTHER_SENDER = 'U0SENDER02';
/** CAN-9800: the greeting speaks for the linked owner's agent. */
const LINE = "Aaron's agent";
const OWNER_IMAGE =
  'https://storage.googleapis.com/public-bucket/avatars/7.png';
let attribution: SlackAttributionResolver;
let ownerImageReads: number[];
const BOT = 'U0BOTUSER1';
const BOT_TOKEN = 'xoxb-sentinel-bot-token-0000';
const TEXT = 'sentinel please deploy the branch';
const COMPUTER = 'Sentinel Laptop Name';
const MESSAGE_TS = '1732450000.000100';
const THREAD_TS = '1732449000.000100';
const PRODUCT = 'Sentinel Product';
const ORIGIN = 'https://app.example.test';
const REMOTE_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CONNECTION_ID = '5c4b3a29-1807-4f6e-9d5c-4b3a29180716';
const START = Date.UTC(2026, 10, 24, 12, 0, 0);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

// The five refusal strings the desktop sends, written out: the contract.
const GATE_OFF =
  "This computer isn't listening for Slack mentions. Turn it on in Settings → Integrations on this computer.";
const GATE_UNAVAILABLE =
  "This computer isn't listening for Slack mentions yet.";
const THREAD_REMOVED =
  "This Slack thread's chat was removed from this computer.";
const THREAD_JUST_CLOSED =
  "This Slack thread's chat just closed. Send the message again.";
const THREAD_TOO_LONG =
  "This Slack thread's chat is too long to check for a repeated message.";
const UNKNOWN_REFUSAL = 'sentinel unknown refusal prose';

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
let failNext: Partial<Record<'insertMapping' | 'complete', number>>;
/** Runs inside a waiter's sleep, to model the other copy's progress. */
let onSleep: (() => void) | null = null;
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
let stopAnswer: () => Promise<void>;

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
  complete: async (key, token, outcome, now) => {
    if ((failNext.complete ?? 0) > 0) {
      failNext.complete = (failNext.complete ?? 0) - 1;
      throw new Error('database down');
    }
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

const noticeKeyOf = (key: {
  teamId: string;
  appId: string;
  slackUserId: string;
}): string => [key.teamId, key.appId, key.slackUserId].join('/');

const noticeStore: SlackSetupNoticeStore = {
  reserve: async (key, reason, now) => {
    const previous = notices.get(noticeKeyOf(key)) ?? null;
    if (
      previous !== null &&
      previous.sentAt.getTime() > now.getTime() - 24 * 60 * 60_000
    ) {
      return { reserved: false };
    }
    notices.set(noticeKeyOf(key), { sentAt: now, reason });
    return {
      reserved: true,
      previous:
        previous === null
          ? null
          : { sentAt: previous.sentAt, reason: previous.reason },
    };
  },
  revert: async (key, sentAt, previous) => {
    const current = notices.get(noticeKeyOf(key));
    if (current?.sentAt.getTime() !== sentAt.getTime()) return;
    if (previous === null) notices.delete(noticeKeyOf(key));
    else notices.set(noticeKeyOf(key), previous);
  },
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

/** A computer that dedupes on the message, as the desktop does. */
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
const deps = (): SlackDispatchDeps => ({
  events: eventStore,
  dispatches: dispatchStore,
  notices: noticeStore,
  followUps: {
    isEligible: async (key, message) => {
      eligibilityReads.push({ key, message });
      return eligibleAnswer();
    },
    stopConversation: async (key, beforeMessageTs, now) => {
      stopWrites.push({ key, beforeMessageTs, now });
      return stopAnswer();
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
        send: async (message) => {
          sends.push(message);
          return sendAnswer(message);
        },
        turnStatus: () => Promise.reject(new Error('unused')),
        readReply: () => Promise.reject(new Error('unused')),
        readFollowing: () => Promise.reject(new Error('unused')),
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
    if (signal.aborted) return;
    clock += ms;
    onSleep?.();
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
const outcomeOf = (row: SlackEventKey = rows[0] ?? rowFixture()) =>
  find(row)?.outcome ?? null;

beforeEach(() => {
  ownerImageReads = [];
  attribution = createSlackAttributionResolver({
    userInfo: async () => ({
      ok: true,
      body: { user: { profile: { display_name: 'Aaron' } } },
    }),
    ownerImage: async (userId) => {
      ownerImageReads.push(userId);
      return OWNER_IMAGE;
    },
    now: () => new Date(clock),
    logger: { warn: () => undefined },
  });
  connectionUses = [];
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
    scopes: [],
  });
  failNext = {};
  onSleep = null;
  eligibilityReads = [];
  eligibleAnswer = async () => true;
  stopWrites = [];
  stopAnswer = async () => undefined;
  logs.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
  // Data rules: nothing sensitive ever reaches a log line.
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
    // CAN-8124: the "thinking" status replaces 👀 for a mention, untitled.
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
    // External agents shows when Slack last reached the computer.
    expect(connectionUses).toEqual([501]);
  });

  it('acks a malformed job, a missing row and a settled row without work', async () => {
    expect(
      await handleSlackDispatchJob(
        null,
        { deliveryAttempt: 1, signal: new AbortController().signal },
        deps(),
      ),
    ).toBe('ack');
    expect(await deliver(rowFixture({ eventId: 'Ev0000MISSING' }))).toBe('ack');
    rows = [rowFixture({ abandonedAt: new Date(START) })];
    expect(await deliver()).toBe('ack');
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
  });
});

describe('exactly once', () => {
  it('a redelivered job after completion is a no-op', async () => {
    await deliver();
    expect(await deliver()).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(replyJobs).toHaveLength(1);
    expect(statuses()).toHaveLength(1);
    expect(reactions()).toHaveLength(0);
  });

  it('a crash after the send resends the same IDs and records once', async () => {
    failNext.insertMapping = 1;
    expect(await deliver()).toBe('nack');
    // The nack released the claim, so the next delivery claims at once.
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

  it('a crash after the publish republishes the same triple', async () => {
    failNext.complete = 1;
    expect(await deliver()).toBe('nack');
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(mappings).toHaveLength(1);
    expect(replyJobs).toHaveLength(2);
    expect(new Set(replyJobs.map((job) => keyOf(job))).size).toBe(1);
    expect(reactions().length).toBeLessThanOrEqual(2);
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

  it('holds when the two events dispatch concurrently', async () => {
    rows.push(rowFixture({ eventId: 'Ev0000000002' }));
    await Promise.all([deliver(rows[0]), deliver(rows[1])]);
    expect(mappings).toHaveLength(1);
    expect(replyJobs).toHaveLength(1);
    expect([outcomeOf(rows[0]), outcomeOf(rows[1])].sort()).toEqual([
      'dispatched',
      'duplicate_message',
    ]);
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

  it('a waiter acks when the holder completes, and never acks otherwise', async () => {
    holdClaim();
    onSleep = () => {
      const row = rows[0];
      if (row && clock - START > 10_000) row.dispatchCompletedAt = new Date();
    };
    expect(await deliver()).toBe('ack');
    expect(sends).toEqual([]);
  });

  it('a waiter whose holder renews past the wait nacks, even on its final delivery', async () => {
    holdClaim();
    onSleep = () => {
      const row = rows[0];
      if (row) row.claimedAt = clock;
    };
    expect(
      await deliver(undefined, { attempt: SLACK_DISPATCH_MAX_ATTEMPTS }),
    ).toBe('nack');
    expect(sends).toEqual([]);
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

describe('timeouts and shutdown', () => {
  it('a send that outlives the send timeout is an unknown outcome; its release still runs once', async () => {
    jest.useFakeTimers();
    let settle: (() => void) | undefined;
    sendAnswer = (message) =>
      new Promise((resolve) => {
        settle = () => void dedupingComputer()(message).then(resolve);
      });
    const result = deliver();
    await jest.advanceTimersByTimeAsync(SLACK_DISPATCH_SEND_TIMEOUT_MS + 1);
    expect(await result).toBe('nack');
    expect(find(rows[0] ?? rowFixture())?.claimToken).toBeNull();
    expect(releases).toBe(0);
    settle?.();
    await jest.advanceTimersByTimeAsync(1);
    expect(releases).toBe(1);
    // The late reply never records anything.
    expect(mappings).toEqual([]);
    jest.useRealTimers();
    sendAnswer = dedupingComputer();
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(mappings).toHaveLength(1);
  });

  it('work that hangs past the work timeout nacks; its next guarded write fails', async () => {
    jest.useFakeTimers();
    let resume: (() => void) | undefined;
    resolveAnswer = () => linked();
    const hanging = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const base = deps();
    const result = handleSlackDispatchJob(
      jobFor(rowFixture()),
      { deliveryAttempt: 1, signal: new AbortController().signal },
      {
        ...base,
        resolve: async (input) => {
          await hanging;
          return base.resolve(input);
        },
      },
    );
    await jest.advanceTimersByTimeAsync(SLACK_DISPATCH_WORK_TIMEOUT_MS + 1);
    expect(await result).toBe('nack');
    expect(find(rows[0] ?? rowFixture())?.claimToken).toBeNull();
    resume?.();
    await jest.advanceTimersByTimeAsync(SLACK_DISPATCH_SEND_TIMEOUT_MS + 1);
    expect(sends).toEqual([]);
    expect(mappings).toEqual([]);
    expect(outcomeOf()).toBeNull();
  });

  it('on abort a waiter and an in-flight handler both nack without acking', async () => {
    const controller = new AbortController();
    const row = rows[0];
    if (!row) throw new Error('no row');
    row.claimedAt = clock;
    row.claimToken = '00000000-0000-4000-8000-999999999999';
    onSleep = () => controller.abort();
    expect(await deliver(undefined, { signal: controller.signal })).toBe(
      'nack',
    );

    row.claimedAt = null;
    row.claimToken = null;
    const inFlight = new AbortController();
    sendAnswer = async (message) => {
      inFlight.abort();
      return dedupingComputer()(message);
    };
    expect(await deliver(undefined, { signal: inFlight.signal })).toBe('nack');
    expect(row.claimToken).toBeNull();
    expect(row.dispatchCompletedAt).toBeNull();
    expect(releases).toBe(1);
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

  it('reuses the tab for a repeat mention in the thread, and ignores every other field', async () => {
    rows = [
      rowFixture({ threadTs: THREAD_TS, messageTs: '1732450000.000100' }),
      rowFixture({
        eventId: 'Ev0000000002',
        threadTs: THREAD_TS,
        messageTs: '1732450100.000100',
        textEnc: `enc:<@${BOT}> something else`,
      }),
      rowFixture({
        eventId: 'Ev0000000003',
        threadTs: THREAD_TS,
        messageTs: '1732450200.000100',
        senderUserId: OTHER_SENDER,
      }),
    ];
    for (const row of rows) await deliver(row);
    expect(sends[0]?.chatId).toBe(sends[1]?.chatId);
    expect(sends[0]?.userMessageId).not.toBe(sends[1]?.userMessageId);
    expect(sends[2]?.chatId).not.toBe(sends[0]?.chatId);
    expect(sends[0]?.chatId).toBe(tab());
  });

  it('derives IDs the computer accepts', () => {
    for (const id of [
      tab(),
      slackUserMessageId({
        teamId: TEAM,
        channelId: CHANNEL,
        messageTs: MESSAGE_TS,
      }),
      slackDispatchCommandId({ teamId: TEAM, appId: APP, eventId: 'Ev1' }),
    ]) {
      expect(id).toMatch(ID_PATTERN);
      expect(id).toHaveLength(36);
    }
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

  it('falls back to the install team for a row recorded without one', async () => {
    await deliver();
    expect(resolverInputs[0]?.userTeamId).toBe(TEAM);
  });

  it('never opens a session for a sender who is not linked', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await deliver();
    expect(opens).toEqual([]);
    expect(sends).toEqual([]);
  });
});

describe('resolver refusals', () => {
  const cases: [SlackMentionTarget, string, RegExp | null][] = [
    [
      { ok: false, reason: 'not_linked' },
      'refused:not_linked',
      /connect Slack to/,
    ],
    [
      { ok: false, reason: 'team_mismatch' },
      'refused:team_mismatch',
      /connect Slack to/,
    ],
    [
      { ok: false, reason: 'connection_revoked' },
      'refused:connection_revoked',
      /was disconnected/,
    ],
    [
      { ok: false, reason: 'connection_expired' },
      'refused:connection_expired',
      /was disconnected/,
    ],
    [
      { ok: false, reason: 'connection_invalid' },
      'refused:connection_invalid',
      /was disconnected/,
    ],
    [
      { ok: false, reason: 'desktop_unpaired' },
      'refused:desktop_unpaired',
      /was disconnected/,
    ],
    [
      {
        ok: false,
        reason: 'connection_paused',
        connectionExternalId: CONNECTION_ID,
      },
      'refused:connection_paused',
      /account\/integrations\|Resume Slack> in Settings → Connections/,
    ],
    [
      { ok: false, reason: 'not_enabled' },
      'refused:not_enabled',
      /aren't available for your account yet/,
    ],
    [
      { ok: false, reason: 'client_disabled' },
      'refused:client_disabled',
      /aren't available for your account yet/,
    ],
    [
      { ok: false, reason: 'slack_unavailable' },
      'refused:slack_unavailable',
      null,
    ],
    [{ ok: false, reason: 'not_installed' }, 'refused:not_installed', null],
    [
      { ok: false, reason: 'account_inactive' },
      'refused:account_inactive',
      null,
    ],
  ];

  it.each(cases)(
    '%j completes as %s with its notice once a day',
    async (answer, outcome, copy) => {
      resolveAnswer = () => answer;
      expect(await deliver()).toBe('ack');
      expect(outcomeOf()).toBe(outcome);
      expect(opens).toEqual([]);
      expect(replyJobs).toEqual([]);
      if (copy === null) {
        expect(posts).toEqual([]);
        return;
      }
      expect(ephemerals()).toHaveLength(1);
      expect(String(ephemerals()[0]?.args.text)).toMatch(copy);
      expect(ephemerals()[0]?.args.user).toBe(SENDER);
      // A second mention inside 24 hours sends nothing.
      rows.push(
        rowFixture({ eventId: 'Ev0000000002', messageTs: '1732450100.000100' }),
      );
      clock += 60_000;
      if (rows[1]) rows[1].eventTime = new Date(clock);
      await deliver(rows[1]);
      expect(ephemerals()).toHaveLength(1);
      expect(outcomeOf(rows[1])).toBe(`${outcome}:suppressed`);
    },
  );
});

describe('the refusal contract', () => {
  it('maps each desktop refusal string to its class, and anything else to other', () => {
    expect(classifySlackSendRefusal(GATE_OFF)).toBe('gate_off');
    expect(classifySlackSendRefusal(GATE_UNAVAILABLE)).toBe('gate_unavailable');
    expect(classifySlackSendRefusal(THREAD_REMOVED)).toBe('thread_removed');
    expect(classifySlackSendRefusal(THREAD_JUST_CLOSED)).toBe(
      'thread_just_closed',
    );
    expect(classifySlackSendRefusal(THREAD_TOO_LONG)).toBe('thread_too_long');
    expect(classifySlackSendRefusal(UNKNOWN_REFUSAL)).toBe('other');
    expect(classifySlackSendRefusal(undefined)).toBe('other');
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

  it.each([
    [
      GATE_OFF,
      'refused:desktop_gate_off',
      /Settings → Connections and select Turn on next to your Slack workspace/,
    ],
    [
      GATE_UNAVAILABLE,
      'refused:desktop_gate_unavailable',
      /aren't available for your account yet/,
    ],
    [THREAD_TOO_LONG, 'send_rejected', /Couldn't pick up this thread/],
    [THREAD_REMOVED, 'send_rejected', /Couldn't pick up this thread/],
    [UNKNOWN_REFUSAL, 'send_rejected', /couldn't start this request/],
  ])(
    'a rejected send (%s) completes as %s with one notice',
    async (reason, outcome, copy) => {
      sendAnswer = rejected(reason);
      expect(await deliver()).toBe('ack');
      expect(outcomeOf()).toBe(outcome);
      expect(ephemerals()).toHaveLength(1);
      expect(String(ephemerals()[0]?.args.text)).toMatch(copy);
      expect(mappings).toEqual([]);
      expect(releases).toBe(1);
    },
  );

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

  it('a not_found send tells the sender the thread could not be picked up', async () => {
    sendAnswer = rejected(undefined, 'not_found');
    await deliver();
    expect(outcomeOf()).toBe('send_rejected');
    expect(ephemerals()[0]?.args.text).toBe(threadRefusedStatusText('thread'));
  });

  it.each([
    ['conflict', undefined],
    ['rejected', THREAD_JUST_CLOSED],
  ])(
    'a %s send is transient and retried with the same IDs',
    async (outcome, reason) => {
      sendAnswer = rejected(reason, outcome);
      expect(await deliver()).toBe('nack');
      sendAnswer = dedupingComputer();
      expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
      expect(sends[1]).toEqual(sends[0]);
      expect(outcomeOf()).toBe('dispatched');
    },
  );

  it.each<[SlackSessionRefusal, string, RegExp | null]>([
    [
      'host_unsupported',
      'refused:desktop_outdated',
      /needs the latest version/,
    ],
    ['remote_not_paired', 'refused:desktop_unpaired', /was disconnected/],
    ['personal_account_required', 'failed', /Couldn't reach your computer/],
    ['entitlement_denied', 'failed', /Couldn't reach your computer/],
    ['device_relay_not_configured', 'failed', /Couldn't reach your computer/],
  ])('an open refused with %s completes as %s', async (code, outcome, copy) => {
    openAnswer = async () => code;
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBe(outcome);
    expect(ephemerals()).toHaveLength(1);
    expect(String(ephemerals()[0]?.args.text)).toMatch(copy ?? /./);
    expect(sends).toEqual([]);
  });

  it.each<SlackSessionRefusal>(['hosted_capacity', 'entitlement_unavailable'])(
    'an open refused with %s is transient',
    async (code) => {
      openAnswer = async () => code;
      expect(await deliver()).toBe('nack');
      expect(posts).toEqual([]);
    },
  );

  it('an unreachable computer is transient until attempt 3, then reads as needing an update', async () => {
    openAnswer = async () => 'host_unreachable';
    expect(await deliver()).toBe('nack');
    expect(await deliver(undefined, { attempt: 2 })).toBe('nack');
    expect(posts).toEqual([]);
    expect(await deliver(undefined, { attempt: 3 })).toBe('ack');
    expect(outcomeOf()).toBe('refused:desktop_outdated');
    expect(String(ephemerals()[0]?.args.text)).toMatch(
      /needs the latest version/,
    );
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
    // Only a delivered send counts as a use of the Slack connection.
    expect(connectionUses).toEqual([]);
  });

  it('a retry after a stamped status does not post again', async () => {
    resolveAnswer = () => linked({ online: false });
    const row = rows[0];
    if (!row) throw new Error('no row');
    row.statusPostedAt = new Date(START);
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(ephemerals()).toEqual([]);
    expect(outcomeOf()).toBe('offline');
  });

  it('shows "Your computer" for an unnamed computer, and escapes a name', async () => {
    resolveAnswer = () => linked({ online: false, name: 'Computer' });
    await deliver();
    expect(String(ephemerals()[0]?.args.text)).toMatch(
      /^Your computer is offline/,
    );
    rows = [rowFixture({ eventId: 'Ev0000000002' })];
    resolveAnswer = () => linked({ online: false, name: 'A<b>&c\u0007' });
    await deliver();
    expect(String(ephemerals()[1]?.args.text)).toMatch(
      /^A&lt;b&gt;&amp;c is offline/,
    );
  });
});

describe('stale', () => {
  const age = (ms: number) => {
    clock = START + ms;
  };

  it('a resolved sender gets the one missed message; nothing is sent', async () => {
    age(SLACK_DISPATCH_STALE_AFTER_MS + 1);
    await deliver();
    expect(outcomeOf()).toBe('stale');
    expect(ephemerals().map((post) => post.args.text)).toEqual([
      staleStatusText('thread'),
    ]);
    expect(sends).toEqual([]);
  });

  it('a refused sender gets nothing, and so does a mention past an hour', async () => {
    age(SLACK_DISPATCH_STALE_AFTER_MS + 1);
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await deliver();
    expect(posts).toEqual([]);
    rows = [rowFixture({ eventId: 'Ev0000000002' })];
    resolveAnswer = () => linked();
    age(SLACK_DISPATCH_SILENT_AFTER_MS + 1);
    await deliver();
    expect(posts).toEqual([]);
    expect(outcomeOf()).toBe('stale');
  });

  it('a mention whose send already started is sent again, not treated as stale', async () => {
    rows = [rowFixture({ dispatchSendStartedAt: new Date(START) })];
    age(SLACK_DISPATCH_STALE_AFTER_MS * 3);
    await deliver();
    expect(sends).toHaveLength(1);
    expect(outcomeOf()).toBe('dispatched');
  });
});

describe('text', () => {
  it('removes the bot mention in both forms, keeps other mentions and decodes entities once', () => {
    expect(
      prepareSlackMentionText(
        `<@${BOT}> ask <@U0OTHER001> about &amp;lt;x&amp;gt; &lt;b&gt; <@${BOT}|bot>`,
        BOT,
      ),
    ).toBe('ask <@U0OTHER001> about &lt;x&gt; <b>');
  });

  it('a bare mention gets one in-thread greeting, only for linked senders', async () => {
    rows = [rowFixture({ textEnc: `enc:<@${BOT}|bot>  ` })];
    await deliver();
    expect(outcomeOf()).toBe('greeting');
    expect(inThread()).toHaveLength(1);
    const greeting = inThread()[0]?.args;
    expect(greeting?.threadTs).toBe(MESSAGE_TS);
    // CAN-9800: the greeting starts with the owner's line, picture first.
    expect(String(greeting?.text)).toMatch(new RegExp(`^${LINE}\n\n👋`));
    expect(
      SLACK_GREETINGS.some((line) => String(greeting?.text).endsWith(line)),
    ).toBe(true);
    expect(greeting?.blocks).toEqual([
      {
        type: 'context',
        elements: [
          {
            type: 'image',
            image_url: OWNER_IMAGE,
            alt_text: 'Profile picture',
          },
          { type: 'mrkdwn', text: LINE, verbatim: true },
        ],
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: String(greeting?.text).slice(LINE.length + 2),
          verbatim: true,
        },
      },
    ]);
    expect(ownerImageReads).toEqual([7]);
    expect(sends).toEqual([]);
    // The first claim posts without reading back.
    expect(posts.filter((post) => post.method === 'read')).toEqual([]);

    rows = [
      rowFixture({ eventId: 'Ev0000000002', textEnc: null, keyVersion: null }),
    ];
    resolveAnswer = () => ({ ok: false, reason: 'account_inactive' });
    await deliver();
    expect(inThread()).toHaveLength(1);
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
    // CAN-7749: the read starts at the mention, which the greeting follows,
    // so one Tier 1 page covers it.
    const read = posts.find((post) => post.method === 'read');
    expect(read?.args.oldest).toBe(MESSAGE_TS);
  });

  it('a retry posts the same line when the read finds nothing', async () => {
    slackAnswers.set('postMessage', [{ ok: false, error: 'request_failed' }]);
    rows = [rowFixture({ textEnc: null, keyVersion: null })];
    expect(await deliver()).toBe('nack');
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(posts.filter((post) => post.method === 'read')).toHaveLength(1);
    expect(inThread()).toHaveLength(2);
    expect(inThread()[1]?.args.text).toBe(inThread()[0]?.args.text);
    expect(inThread()[1]?.args.metadata).toEqual({
      event_type: 'canopy_slack_dispatch',
      event_payload: { key: `${TEAM}/${APP}/Ev0000000001:greeting` },
    });
  });

  it('a failed read is transient; a permanent read error posts nothing', async () => {
    readBack = async () => ({ error: 'request_failed' });
    expect(await deliver(undefined, { attempt: 2 })).toBe('nack');
    expect(inThread()).toEqual([]);
    readBack = async () => ({ error: 'channel_not_found' });
    expect(await deliver(undefined, { attempt: 3 })).toBe('ack');
    expect(inThread()).toEqual([]);
    expect(outcomeOf()).toBe('greeting:post_failed');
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

  it('a short 429 is retried once in the handler; a long one is transient', async () => {
    resolveAnswer = () => linked({ online: false });
    slackAnswers.set('postEphemeral', [
      { ok: false, error: 'ratelimited', retryAfterMs: 1_000 },
    ]);
    expect(await deliver()).toBe('ack');
    expect(ephemerals()).toHaveLength(2);
    expect(outcomeOf()).toBe('offline');

    rows = [rowFixture({ eventId: 'Ev0000000002' })];
    slackAnswers.set('postEphemeral', [
      { ok: false, error: 'ratelimited', retryAfterMs: 30_000 },
    ]);
    expect(await deliver()).toBe('nack');
    // A definite failure reverts the stamp, so the retry posts.
    expect(rows[0]?.statusPostedAt).toBeNull();
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(outcomeOf()).toBe('offline');
  });

  it('a definite notice failure reverts the reservation; an unknown delivery keeps it', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    slackAnswers.set('postEphemeral', [{ ok: false, error: 'internal_error' }]);
    expect(await deliver()).toBe('nack');
    expect(notices.size).toBe(0);
    slackAnswers.set('postEphemeral', [{ ok: false, error: 'request_failed' }]);
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(outcomeOf()).toBe('refused:not_linked:post_unknown');
    expect(notices.size).toBe(1);
    rows.push(rowFixture({ eventId: 'Ev0000000002' }));
    await deliver(rows[1]);
    expect(ephemerals()).toHaveLength(2);
    expect(outcomeOf(rows[1])).toBe('refused:not_linked:suppressed');
  });

  it('a permanent refusal completes with post_failed', async () => {
    resolveAnswer = () => linked({ online: false });
    slackAnswers.set('postEphemeral', [{ ok: false, error: 'not_in_channel' }]);
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBe('offline:post_failed');
  });
});

describe('ephemeral placement', () => {
  it('sends thread_ts for a mention inside a thread and omits it at the top level', async () => {
    resolveAnswer = () => linked({ online: false });
    await deliver();
    expect(ephemerals()[0]?.args).not.toHaveProperty('threadTs');
    rows = [rowFixture({ eventId: 'Ev0000000002', threadTs: THREAD_TS })];
    await deliver();
    expect(ephemerals()[1]?.args.threadTs).toBe(THREAD_TS);
  });
});

describe('giving up', () => {
  it('on the final attempt a transient failure posts the status once, completes and acks', async () => {
    openAnswer = async () => 'hosted_capacity';
    expect(
      await deliver(undefined, { attempt: SLACK_DISPATCH_MAX_ATTEMPTS }),
    ).toBe('ack');
    expect(outcomeOf()).toBe('failed');
    expect(ephemerals().map((post) => post.args.text)).toEqual([
      gaveUpStatusText('thread'),
    ]);
    expect(
      logs.some((entry) => entry.message === 'slack_dispatch.giving_up'),
    ).toBe(true);
  });

  it('reaches the final attempt through the attempts column when delivery always reads 1', async () => {
    openAnswer = async () => 'hosted_capacity';
    for (let attempt = 1; attempt < SLACK_DISPATCH_MAX_ATTEMPTS; attempt += 1) {
      expect(await deliver()).toBe('nack');
    }
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBe('failed');
    expect(ephemerals()).toHaveLength(1);
  });

  it('a failed reply publish nacks even on the final attempt', async () => {
    publishStatus = () => 'failed';
    expect(
      await deliver(undefined, { attempt: SLACK_DISPATCH_MAX_ATTEMPTS }),
    ).toBe('nack');
    expect(mappings).toHaveLength(1);
    expect(outcomeOf()).toBeNull();
  });
});

describe('orphan signal', () => {
  it('a terminal outcome other than dispatched after a started send logs a possible orphan turn', async () => {
    rows = [rowFixture({ dispatchSendStartedAt: new Date(START) })];
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await deliver();
    expect(
      logs.some(
        (entry) => entry.message === 'slack_dispatch.possible_orphan_turn',
      ),
    ).toBe(true);
  });
});

describe('no silent dead ends', () => {
  it('every terminal outcome for a resolved sender is seen exactly once, across retries', async () => {
    const scenarios: (() => void)[] = [
      () => undefined,
      () => {
        resolveAnswer = () => linked({ online: false });
      },
      () => {
        sendAnswer = async (message) => ({
          commandId: message.commandId,
          revision: 1,
          outcome: 'rejected',
          reason: THREAD_REMOVED,
        });
      },
      () => {
        rows = [rowFixture({ textEnc: null, keyVersion: null })];
      },
      () => {
        openAnswer = async () => 'host_unsupported';
      },
    ];
    for (const setup of scenarios) {
      rows = [rowFixture()];
      // Each scenario is its own event: a mapping left from the previous one
      // would turn it into a resend.
      mappings = [];
      posts = [];
      notices = new Map();
      resolveAnswer = () => linked();
      openAnswer = async () => null;
      sendAnswer = dedupingComputer();
      setup();
      await deliver();
      await deliver(undefined, { attempt: 2 });
      expect(posts.filter((post) => post.method !== 'read')).toHaveLength(1);
    }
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

  it('a follow-up is sent framed by the note built from the marker, and recorded as a follow-up', async () => {
    rows = [followUp()];
    expect(await deliver()).toBe('ack');
    expect(SLACK_FOLLOW_UP_NOTE).toContain(SLACK_NO_REPLY_MARKER);
    expect(sends.map((send) => send.text)).toEqual([
      `${SLACK_FOLLOW_UP_NOTE}\n\n${TEXT}`,
    ]);
    expect(sends[0]?.text).toBe(slackFollowUpText(TEXT));
    expect(eligibilityReads).toEqual([
      {
        key: conversation,
        message: { messageTs: REPLY_TS, eventTime: new Date(START) },
      },
    ]);
    expect(mappings).toEqual([
      expect.objectContaining({
        source: 'follow_up',
        threadTs: THREAD_TS,
        messageTs: REPLY_TS,
        chatId: slackTabChatId(conversation),
      }),
    ]);
    expect(reactions().map((post) => post.args.name)).toEqual(['eyes']);
    // CAN-8124: a follow-up keeps the quiet 👀 and never sets the status.
    expect(statuses()).toEqual([]);
    expect(outcomeOf()).toBe('dispatched');
  });

  it("a top-level mention's row is a mention whose thread is its own ts", async () => {
    await deliver();
    expect(mappings).toEqual([
      expect.objectContaining({
        source: 'mention',
        threadTs: MESSAGE_TS,
        messageTs: MESSAGE_TS,
      }),
    ]);
    expect(eligibilityReads).toEqual([]);
  });

  it('a bare "stop" in a follow-up is framed and sent, not the command', async () => {
    rows = [followUp({ textEnc: 'enc:stop' })];
    await deliver();
    expect(stopWrites).toEqual([]);
    expect(sends.map((send) => send.text)).toEqual([slackFollowUpText('stop')]);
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

  it('a follow-up whose send already started is resent without the re-check', async () => {
    rows = [followUp({ dispatchSendStartedAt: new Date(START) })];
    eligibleAnswer = async () => false;
    await deliver();
    expect(eligibilityReads).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(outcomeOf()).toBe('dispatched');
  });

  it('a re-check that throws retries and never sends', async () => {
    rows = [followUp()];
    eligibleAnswer = async () => {
      throw new Error('database down');
    };
    expect(await deliver()).toBe('nack');
    expect(outcomeOf()).toBeNull();
    expect(resolverInputs).toEqual([]);
    expect(sends).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('a stale follow-up and a refused one post nothing; an offline computer still gets the status', async () => {
    rows = [followUp()];
    clock = START + SLACK_DISPATCH_STALE_AFTER_MS + 1;
    await deliver();
    expect(outcomeOf()).toBe('stale');
    expect(posts).toEqual([]);

    clock = START;
    rows = [followUp()];
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await deliver();
    expect(outcomeOf()).toBe('refused:not_linked');
    expect(posts).toEqual([]);
    expect(notices.size).toBe(0);

    rows = [followUp()];
    resolveAnswer = () => linked({ online: false });
    await deliver();
    expect(outcomeOf()).toBe('offline');
    expect(ephemerals()).toHaveLength(1);
    expect(reactions()).toEqual([]);
  });

  it('a follow-up that is empty after preparing completes with no greeting', async () => {
    rows = [followUp({ textEnc: `enc:<@${BOT}>` })];
    await deliver();
    expect(outcomeOf()).toBe('follow_up_ineligible');
    expect(posts).toEqual([]);
    expect(sends).toEqual([]);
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

  it('"stop it" is an ordinary mention', async () => {
    rows = [stopMention('stop it')];
    await deliver();
    expect(stopWrites).toEqual([]);
    // A reply inside the thread, so it carries the thread-reply note.
    expect(sends.map((send) => send.text)).toEqual([
      `${SLACK_THREAD_REPLY_NOTE}\n\nstop it`,
    ]);
  });

  it('a redelivered stop is quiet on already_reacted; a failed stop write retries before the 👍', async () => {
    rows = [stopMention('stop')];
    slackAnswers.set('addReaction', [{ ok: false, error: 'already_reacted' }]);
    await deliver();
    expect(outcomeOf()).toBe('stopped');
    expect(logs.filter((line) => line.level === 'warn')).toEqual([]);

    rows = [stopMention('stop', { eventId: 'Ev0000000002' })];
    posts = [];
    stopAnswer = async () => {
      throw new Error('database down');
    };
    expect(await deliver()).toBe('nack');
    expect(outcomeOf()).toBeNull();
    expect(posts).toEqual([]);
  });

  it('a stop without a bot token falls through to the existing outcome', async () => {
    rows = [stopMention('stop')];
    botTokenAnswer = async () => null;
    await deliver();
    expect(stopWrites).toEqual([]);
    expect(outcomeOf()).toBe('refused:not_installed');
  });

  it("acks a row of an unknown type; a disagreeing job attribute runs as the row's type", async () => {
    rows = [rowFixture({ eventType: 'reaction_added' })];
    expect(await deliver()).toBe('ack');
    expect(outcomeOf()).toBeNull();
    expect(resolverInputs).toEqual([]);

    rows = [followUp()];
    const result = await handleSlackDispatchJob(
      { ...jobFor(rows[0] ?? followUp()), eventType: 'app_mention' },
      { deliveryAttempt: 1, signal: new AbortController().signal },
      deps(),
    );
    expect(result).toBe('ack');
    expect(sends.map((send) => send.text)).toEqual([slackFollowUpText(TEXT)]);
    expect(logs.map((line) => line.message)).toContain(
      'slack_dispatch.event_type_mismatch',
    );
  });
});

describe('the agent-session status (CAN-8124)', () => {
  const statusLogs = () =>
    logs.filter((entry) => entry.message === 'slack_dispatch.status_failed');

  it.each([
    ['feature_disabled', 'info'],
    ['ratelimited', 'warn'],
    ['request_failed', 'warn'],
  ])(
    'a mention whose status call fails with %s falls back to 👀 once',
    async (error, level) => {
      slackAnswers.set('setStatus', [{ ok: false, error }]);
      expect(await deliver()).toBe('ack');
      expect(statuses()).toHaveLength(1);
      expect(reactions()).toEqual([
        {
          method: 'addReaction',
          token: BOT_TOKEN,
          args: { channel: CHANNEL, timestamp: MESSAGE_TS, name: 'eyes' },
        },
      ]);
      expect(statusLogs()).toEqual([
        {
          level,
          message: 'slack_dispatch.status_failed',
          meta: expect.objectContaining({ slackError: error }),
        },
      ]);
      expect(replyJobs).toHaveLength(1);
      expect(outcomeOf()).toBe('dispatched');
    },
  );

  it('a resend sets neither the status nor 👀', async () => {
    let publishes = 0;
    publishStatus = () => {
      publishes += 1;
      return publishes === 1 ? 'failed' : 'published';
    };
    expect(await deliver()).toBe('nack');
    expect(await deliver(undefined, { attempt: 2 })).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(statuses()).toHaveLength(1);
    expect(reactions()).toEqual([]);
    expect(replyJobs).toHaveLength(1);
  });

  it('a run stopped after its mapping insert sets neither the status nor 👀', async () => {
    jest.useFakeTimers();
    let resume: (() => void) | undefined;
    const hanging = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const base = deps();
    const result = handleSlackDispatchJob(
      jobFor(rowFixture()),
      { deliveryAttempt: 1, signal: new AbortController().signal },
      {
        ...base,
        dispatches: {
          ...base.dispatches,
          insertMapping: async (key, claimToken, insert) => {
            const inserted = await base.dispatches.insertMapping(
              key,
              claimToken,
              insert,
            );
            await hanging;
            return inserted;
          },
        },
      },
    );
    await jest.advanceTimersByTimeAsync(SLACK_DISPATCH_WORK_TIMEOUT_MS + 1);
    expect(await result).toBe('nack');
    resume?.();
    await jest.advanceTimersByTimeAsync(SLACK_DISPATCH_SEND_TIMEOUT_MS + 1);
    expect(mappings).toHaveLength(1);
    expect(statuses()).toEqual([]);
    expect(reactions()).toEqual([]);
    expect(replyJobs).toEqual([]);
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
  const dmJob = (row: Row): SlackDispatchJob => ({
    ...jobFor(row),
    eventType: 'direct_message',
  });
  const deliverDm = (
    row: Row = rows[0] ?? dm(),
    attempt = 1,
  ): Promise<'ack' | 'nack'> =>
    handleSlackDispatchJob(
      dmJob(row),
      { deliveryAttempt: attempt, signal: new AbortController().signal },
      deps(),
    );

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

  it('"stop" is ordinary text in a DM', async () => {
    rows = [dm({ textEnc: 'enc:stop' })];
    expect(await deliverDm()).toBe('ack');
    expect(stopWrites).toEqual([]);
    expect(sends.map((send) => send.text)).toEqual([
      slackDirectMessageText('stop'),
    ]);
    expect(outcomeOf()).toBe('dispatched');
  });

  it('a DM thread reply keeps its root, and its status has no title', async () => {
    rows = [dm({ messageTs: REPLY_TS, threadTs: MESSAGE_TS })];
    expect(await deliverDm()).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(mappings[0]?.threadTs).toBe(MESSAGE_TS);
    expect(statuses().map((post) => post.args)).toEqual([
      { channel: DM_CHANNEL, threadTs: MESSAGE_TS, status: 'processing' },
    ]);
  });

  it('a root DM whose title reduces to nothing sends no title', async () => {
    rows = [dm({ textEnc: 'enc:<@U0SOMEONE9>' })];
    expect(await deliverDm()).toBe('ack');
    expect(statuses().map((post) => post.args)).toEqual([
      { channel: DM_CHANNEL, threadTs: MESSAGE_TS, status: 'processing' },
    ]);
  });

  it('falls back to 👀 when the agent view is unavailable', async () => {
    slackAnswers.set('setStatus', [{ ok: false, error: 'feature_disabled' }]);
    expect(await deliverDm()).toBe('ack');
    expect(reactions().map((post) => post.args)).toEqual([
      { channel: DM_CHANNEL, timestamp: MESSAGE_TS, name: 'eyes' },
    ]);
  });

  it('a setup notice is an unprefixed thread message, never suppressed', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    expect(await deliverDm()).toBe('ack');
    expect(outcomeOf()).toBe('refused:not_linked');
    expect(ephemerals()).toEqual([]);
    expect(inThread()).toHaveLength(1);
    const notice = inThread()[0]?.args;
    expect(notice).toEqual({
      channel: DM_CHANNEL,
      threadTs: MESSAGE_TS,
      text: expect.stringContaining('Then message me again.'),
    });
    expect(String(notice?.text)).not.toContain('<@');
    // A second DM a minute later still hears why.
    clock += 60_000;
    rows.push(dm({ eventId: 'Ev0000000002', messageTs: REPLY_TS }));
    const second = rows[1];
    if (!second) throw new Error('no row');
    expect(await deliverDm(second)).toBe('ack');
    expect(inThread()).toHaveLength(2);
    expect(outcomeOf(second)).toBe('refused:not_linked');
  });

  it('a notice is posted at most once per event across a retry', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    const row = rows[0];
    if (!row) throw new Error('no row');
    row.statusPostedAt = new Date(START);
    expect(await deliverDm(row, 2)).toBe('ack');
    expect(inThread()).toEqual([]);
    expect(outcomeOf()).toBe('refused:not_linked');
  });

  it('offline, stale, refused and gave-up statuses use the DM wording in the thread', async () => {
    resolveAnswer = () => linked({ online: false });
    await deliverDm();
    expect(String(inThread()[0]?.args.text)).toContain('then message me again');

    rows = [dm({ eventId: 'Ev0000000002' })];
    resolveAnswer = () => linked();
    clock = START + SLACK_DISPATCH_STALE_AFTER_MS + 1;
    await deliverDm();
    expect(inThread()[1]?.args.text).toBe(staleStatusText('dm'));

    clock = START;
    rows = [dm({ eventId: 'Ev0000000003' })];
    sendAnswer = async (message) => ({
      commandId: message.commandId,
      revision: 1,
      outcome: 'rejected',
      reason: THREAD_REMOVED,
    });
    await deliverDm();
    expect(inThread()[2]?.args.text).toBe(threadRefusedStatusText('dm'));

    rows = [dm({ eventId: 'Ev0000000004' })];
    sendAnswer = dedupingComputer();
    openAnswer = async () => 'hosted_capacity';
    expect(await deliverDm(rows[0] ?? dm(), SLACK_DISPATCH_MAX_ATTEMPTS)).toBe(
      'ack',
    );
    expect(inThread()[3]?.args.text).toBe(gaveUpStatusText('dm'));

    expect(ephemerals()).toEqual([]);
    for (const post of inThread()) {
      expect(post.args.channel).toBe(DM_CHANNEL);
      expect(post.args.threadTs).toBe(MESSAGE_TS);
      expect(String(post.args.text)).not.toContain('<@');
    }
  });

  it('an empty DM gets the unprefixed greeting once across a retry', async () => {
    rows = [dm({ textEnc: null, keyVersion: null })];
    slackAnswers.set('postMessage', [{ ok: false, error: 'request_failed' }]);
    expect(await deliverDm()).toBe('nack');
    readBack = async () => 'found';
    expect(await deliverDm(rows[0] ?? dm(), 2)).toBe('ack');
    expect(inThread()).toHaveLength(1);
    const text = String(inThread()[0]?.args.text);
    expect(text.startsWith(`${LINE}\n\n`)).toBe(true);
    expect(SLACK_GREETINGS).toContain(text.slice(LINE.length + 2));
    expect(inThread()[0]?.args.threadTs).toBe(MESSAGE_TS);
    expect(outcomeOf()).toBe('greeting');
    expect(sends).toEqual([]);
  });
});

describe('context notes', () => {
  const deliverRow = (row: Row): Promise<'ack' | 'nack'> =>
    handleSlackDispatchJob(
      { ...jobFor(row), eventType: row.eventType },
      { deliveryAttempt: 1, signal: new AbortController().signal },
      deps(),
    );

  it('a root mention without files is sent as it is', async () => {
    expect(await deliver()).toBe('ack');
    expect(sends.map((send) => send.text)).toEqual([TEXT]);
  });

  it('a mention inside a thread gets the thread-reply note; with files, the attachment note too', async () => {
    rows = [rowFixture({ threadTs: THREAD_TS })];
    expect(await deliver()).toBe('ack');
    rows = [
      rowFixture({
        eventId: 'Ev0000000002',
        threadTs: THREAD_TS,
        fileCount: 2,
      }),
    ];
    expect(await deliver()).toBe('ack');
    expect(SLACK_THREAD_REPLY_NOTE).toContain('slack_thread.read');
    expect(slackAttachmentNote(2, true)).toContain('slack_thread.open_file');
    expect(sends.map((send) => send.text)).toEqual([
      `${SLACK_THREAD_REPLY_NOTE}\n\n${TEXT}`,
      `${SLACK_THREAD_REPLY_NOTE}\n\n${slackAttachmentNote(2, true)}\n\n${TEXT}`,
    ]);
  });

  it('a follow-up or a DM with a file keeps its own note first and gets no thread-reply note', async () => {
    const followUp = rowFixture({
      eventType: 'message',
      messageTs: '1732450100.000200',
      threadTs: THREAD_TS,
      textEnc: `enc:${TEXT}`,
      fileCount: 1,
    });
    const dm = rowFixture({
      eventId: 'Ev0000000002',
      eventType: 'direct_message',
      channelId: DM_CHANNEL,
      messageTs: '1732450100.000200',
      threadTs: THREAD_TS,
      textEnc: `enc:${TEXT}`,
      fileCount: 1,
    });
    rows = [followUp, dm];
    expect(await deliverRow(followUp)).toBe('ack');
    expect(await deliverRow(dm)).toBe('ack');
    const withFile = `${slackAttachmentNote(1, true)}\n\n${TEXT}`;
    expect(sends.map((send) => send.text)).toEqual([
      slackFollowUpText(withFile),
      slackDirectMessageText(withFile),
    ]);
  });

  it('a bare mention or a DM with only a file is sent, not greeted', async () => {
    const mention = rowFixture({ textEnc: `enc:<@${BOT}>`, fileCount: 1 });
    const dm = rowFixture({
      eventId: 'Ev0000000002',
      eventType: 'direct_message',
      channelId: DM_CHANNEL,
      textEnc: null,
      keyVersion: null,
      fileCount: 1,
    });
    rows = [mention, dm];
    expect(await deliverRow(mention)).toBe('ack');
    expect(await deliverRow(dm)).toBe('ack');
    expect(rows.map((row) => outcomeOf(row))).toEqual([
      'dispatched',
      'dispatched',
    ]);
    expect(slackAttachmentNote(1, false)).toContain('They sent no text');
    expect(sends.map((send) => send.text)).toEqual([
      slackAttachmentNote(1, false),
      slackDirectMessageText(slackAttachmentNote(1, false)),
    ]);
    expect(inThread()).toEqual([]);
  });
});

describe('constants and outcomes', () => {
  it('keeps the timing relations', () => {
    expect(
      SLACK_DISPATCH_SEND_TIMEOUT_MS + 4 * SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS,
    ).toBeLessThan(SLACK_DISPATCH_WORK_TIMEOUT_MS);
    expect(SLACK_DISPATCH_WORK_TIMEOUT_MS).toBeLessThan(
      SLACK_DISPATCH_CLAIM_LEASE_MS,
    );
    // The subscription's `maxExtensionTime` (180 seconds, slack-worker.ts).
    expect(
      SLACK_DISPATCH_CLAIM_LEASE_MS + 1_000 + SLACK_DISPATCH_WORK_TIMEOUT_MS,
    ).toBeLessThan(180_000);
  });

  it('every outcome fits dispatch_outcome', () => {
    expect(slackDispatchOutcomes()).toEqual(
      expect.arrayContaining(['follow_up_ineligible', 'stopped']),
    );
    for (const outcome of slackDispatchOutcomes()) {
      expect(outcome.length).toBeLessThanOrEqual(48);
    }
  });
});
