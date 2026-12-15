/**
 * Golden: the shared messaging channel core (CAN-9003).
 *
 * Carries messages end to end through the core with a throwaway test
 * adapter: the generic webhook endpoint, the dispatch worker and the reply
 * worker that `createChannelWorkers` builds, over in-memory implementations
 * of the channel-table store ports, a scripted resolver and a scripted
 * Orchestrator session. The adapter only verifies and parses its webhook,
 * words the copy and records its calls; every decision is the core's.
 *
 * Pins: an unverified request touches nothing; a message is recorded once
 * per event key with its text only as ciphertext and announced with an
 * IDs-only job; it reaches only its sender's linked computer, once, under
 * the derived tab and message IDs, across redelivered webhooks and jobs;
 * the answer is posted once under its post key and the working signal is
 * set and then cleared; an unlinked sender hears one setup notice a day and
 * nothing reaches any computer; a sleeping computer gets the offline status
 * and no session; a reply whose turn armed a watcher is an acknowledgment
 * followed by exactly one result; every visible post (a reply, a result, the
 * greeting) names its linked owner's Orchestrator as its author, and a
 * private notice names none (CAN-9800); and no log line carries the text or
 * the sender's id. An ambient message (CAN-9801) on stores that can't hold it
 * to its claim, stop and limits is acked unsent, and the core asks a channel
 * to settle whose agent a message goes to (CAN-9802) only for an ambient one.
 * Topic posts (CAN-9803): the matching rule weighs an id 1.0, a name 0.6 and
 * a phrase 0.3 and ranks candidates by their sum; the relevance competition
 * asks at most three reachable computers in rank order, skipping offline
 * ones, gives the reply to the highest score of at least 60 (ties to the
 * higher match sum, then the first answer), ignores answers after its window,
 * and gives it to nobody when no score reaches the cutoff.
 *
 * What it does not prove: the Prisma stores' SQL over the channel tables,
 * or Slack's binding (the Slack goldens pin that).
 */

import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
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
  type ChannelWorkers,
} from '@/lib/messaging-channels/core/channel-workers';
import type {
  ChannelAdapter,
  ChannelCallResult,
  ChannelPostAuthor,
  ChannelReplyTarget,
} from '@/lib/messaging-channels/core/contract';
import {
  channelCommandId,
  channelPostKey,
  channelTabChatId,
  channelUserMessageId,
  type ChannelEventKey,
} from '@/lib/messaging-channels/core/ids';
import {
  CHANNEL_EVENT_FILE_COUNT_MAX,
  receiveChannelWebhook,
  receiveTrustedChannelEvent,
  type ChannelDispatchJobBody,
  type ChannelEventRecord,
  type ChannelReplyJobBody,
} from '@/lib/messaging-channels/core/ingress';
import type { ChannelLinkTarget } from '@/lib/messaging-channels/core/link-evaluation';
import type {
  ChannelOrchestratorMessage,
  ChannelTurnStatus,
} from '@/lib/messaging-channels/core/orchestrator-session';
import type {
  ChannelDispatchInsert,
  ChannelReplyFinalKind,
  ChannelReplyResultKind,
} from '@/lib/messaging-channels/core/ports';
import {
  pickRelevanceWinner,
  runRelevanceCompetition,
  type RelevanceAsk,
} from '@/lib/messaging-channels/core/relevance';
import {
  prepareInterestTerms,
  preparePost,
  rankInterestCandidates,
} from '@/lib/messaging-channels/core/interest-match';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const SECRET = 'test-adapter-secret';
const REALM = 'bot-1';
const CHAT = 'chat-42';
const SENDER = 'person-7';
const TEXT = 'please summarize the open pull requests';
const START = Date.parse('2026-12-03T12:00:00Z');
const DISPATCH_TOOL = 'DispatchAction';

// ---------------------------------------------------------------------------
// The throwaway test adapter
// ---------------------------------------------------------------------------

interface AdapterCall {
  readonly call: string;
  readonly target: ChannelReplyTarget;
  readonly text?: string;
  readonly key?: string;
  /** Whose agent a visible post speaks for (CAN-9800). */
  readonly author?: ChannelPostAuthor;
}

let calls: AdapterCall[] = [];

const ok = (ref: string | null = null): ChannelCallResult => ({
  ok: true,
  ref,
});

function sign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

const testAdapter: ChannelAdapter<string> = {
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
      const body: unknown = JSON.parse(rawBody);
      if (typeof body !== 'object' || body === null) {
        return { kind: 'ignored', reason: 'malformed' };
      }
      const field = (name: string): string =>
        String(Reflect.get(body, name) ?? '');
      if (field('type') === 'challenge') {
        return { kind: 'challenge', body: field('challenge') };
      }
      return {
        kind: 'message',
        message: {
          eventKey: field('eventKey'),
          address: {
            // A misbehaving adapter could name another channel.
            channel: field('channel') === 'slack' ? 'slack' : 'test',
            realm: REALM,
            conversationId: CHAT,
            threadId: field('messageId'),
            senderId: field('sender'),
          },
          messageId: field('messageId'),
          kind: field('kind') === 'mention' ? 'mention' : 'direct_message',
          text: field('text'),
          fileCount: 0,
          sentAt: new Date(clock),
          ...(field('senderRealm') === ''
            ? {}
            : { senderRealm: field('senderRealm') }),
        },
      };
    },
  },
  prepareText: (raw) => raw.replace(/^@bot\s*/, '').trim(),
  copy: {
    stale: () => 'missed',
    offline: (name) => `${name} is offline`,
    threadRefused: () => 'refused',
    desktopRefused: () => 'desktop refused',
    gaveUp: () => 'gave up',
    greeting: () => 'hello',
    setupNotice: (notice) => `notice:${notice.kind}`,
    compose: (prepared) => prepared,
    sessionTitle: () => null,
    replyBodyMax: 2_000,
    statusLineMax: 200,
    render: (markdown, budget) => ({
      body: markdown.slice(0, budget),
      truncated: markdown.length > budget,
    }),
    truncationNote: () => '(cut)',
    handoffNote: (title) => `task:${title ?? ''}`,
    handoffTitle: (title) => title,
    mentionPrefix: () => '',
    approval: () => 'waiting for approval',
    status: (_target, _surface, kind) => `status:${kind}`,
    statusLine: (raw) => raw,
    cardText: (base, line) => (line === undefined ? base : `${base}\n${line}`),
    cardBase: (text) => text,
    trackingLine: (kind) => `tracking:${kind}`,
    trackingExpiredPost: () => 'tracking expired',
    trackingTurnStopped: () => 'tracking turn stopped',
  },
  dispatch: {
    postPrivate: async (_token, target, text, ...rest: unknown[]) => {
      // A notice only the sender sees speaks for no agent.
      expect(rest.slice(1)).toEqual([]);
      calls.push({ call: 'postPrivate', target, text });
      return ok();
    },
    postKeyed: async (_token, target, text, key, author) => {
      calls.push({ call: 'postKeyed', target, text, key, author });
      return ok('posted');
    },
    findKeyed: async () => 'not_found',
    mark: async (_token, target, mark) => {
      calls.push({ call: `mark:${mark}`, target });
      return ok();
    },
    setWorking: async (_token, target) => {
      calls.push({ call: 'setWorking', target });
      return ok();
    },
    classifyFailure: () => 'transient',
    isWorkingUnavailable: () => false,
  },
  reply: {
    postKeyed: async (_token, target, text, key, author) => {
      calls.push({ call: 'reply.postKeyed', target, text, key, author });
      return ok(`ref-${calls.length}`);
    },
    findPosted: async () => ({ found: false }),
    editPosted: async (_token, target, _ref, text, author) => {
      calls.push({ call: 'editPosted', target, text, author });
      return ok();
    },
    clearPending: async (_token, target) => {
      calls.push({ call: 'clearPending', target });
      return ok();
    },
    endWorking: async (_token, target) => {
      calls.push({ call: 'endWorking', target });
      return ok();
    },
    isUnknownDelivery: () => false,
    isPermanent: () => false,
    isPermanentEdit: () => false,
    isWorkingUnavailable: () => false,
  },
};

// ---------------------------------------------------------------------------
// In-memory channel tables: the Prisma stores' semantics on a fake clock
// ---------------------------------------------------------------------------

type MemRow = ChannelTableRow;

interface EventState {
  readonly record: ChannelEventRecord;
  readonly native: MemRow;
  publishedAt: Date | null;
  claimToken: string | null;
  claimedAt: number | null;
  attempts: number;
  sendStartedAt: Date | null;
  statusPostedAt: Date | null;
  completedAt: Date | null;
  outcome: string | null;
}

interface MappingState {
  readonly key: ChannelEventKey;
  readonly native: MemRow;
  readonly insert: ChannelDispatchInsert;
  claimToken: string | null;
  claimedAt: number | null;
  attempts: number;
  finalKind: ChannelReplyFinalKind | null;
  finalReservedAt: Date | null;
  finalPostedAt: Date | null;
  approvalReservedAt: Date | null;
  approvalPostedAt: Date | null;
  pendingMarkedAt: Date | null;
  resultExpectedAt: Date | null;
  resultMessageId: string | null;
  resultKind: ChannelReplyResultKind | null;
  resultReservedAt: Date | null;
  resultPostedAt: Date | null;
  retryAt: Date | null;
  completedAt: Date | null;
  outcome: string | null;
}

let clock = START;
/** Ambient owner settlements the core asked for (CAN-9802). */
let settles: string[] = [];
let events: EventState[] = [];
let mappings: MappingState[] = [];
let notices = new Map<string, { sentAt: Date; reason: string }>();
let tokenSeq = 0;

const same = (a: ChannelEventKey, b: ChannelEventKey): boolean =>
  a.channel === b.channel && a.realm === b.realm && a.eventKey === b.eventKey;
const eventOf = (key: ChannelEventKey): EventState | undefined =>
  events.find((event) => same(event.record, key));
const mappingOf = (key: ChannelEventKey): MappingState | undefined =>
  mappings.find((mapping) => same(mapping.key, key));

function heldMapping(key: ChannelEventKey, token: string): MappingState | null {
  const mapping = mappingOf(key);
  return mapping !== undefined && mapping.claimToken === token ? mapping : null;
}

function guarded(
  key: ChannelEventKey,
  token: string,
  write: (mapping: MappingState) => boolean,
): Promise<'ok' | 'claim_lost'> {
  const mapping = heldMapping(key, token);
  return Promise.resolve(
    mapping !== null && write(mapping) ? 'ok' : 'claim_lost',
  );
}

const stores: ChannelTableStores<MemRow> = {
  events: {
    insert: async (record) => {
      if (eventOf(record) !== undefined) return 'duplicate';
      events.push({
        record,
        native: {
          id: BigInt(events.length + 1),
          channel: record.channel,
          realm: record.realm,
          eventKey: record.eventKey,
          eventTime: record.eventTime,
          conversationId: record.conversationId,
          threadId: record.threadId,
          messageId: record.messageId,
          senderId: record.senderId,
        },
        publishedAt: null,
        claimToken: null,
        claimedAt: null,
        attempts: 0,
        sendStartedAt: null,
        statusPostedAt: null,
        completedAt: null,
        outcome: null,
      });
      return 'inserted';
    },
    markPublished: async (key, at) => {
      const event = eventOf(key);
      if (event !== undefined) event.publishedAt ??= at;
    },
  },
  dispatchEvents: {
    load: async (key) => {
      const event = eventOf(key);
      if (event === undefined) return null;
      return {
        eventType: event.record.kind,
        eventTime: event.record.eventTime,
        target: {
          conversationId: event.record.conversationId,
          threadId: event.record.threadId,
          messageId: event.record.messageId,
          senderId: event.record.senderId,
        },
        textEnc: event.record.textEnc,
        keyVersion: event.record.keyVersion,
        fileCount: event.record.fileCount,
        abandonedAt: null,
        dispatchAttempts: event.attempts,
        dispatchSendStartedAt: event.sendStartedAt,
        statusPostedAt: event.statusPostedAt,
        dispatchCompletedAt: event.completedAt,
        native: event.native,
      };
    },
    claim: async (key, token, leaseMs) => {
      const event = eventOf(key);
      if (event === undefined || event.completedAt !== null) {
        return { ok: false, reason: 'completed' };
      }
      if (event.claimedAt !== null && clock - event.claimedAt < leaseMs) {
        return {
          ok: false,
          reason: 'held',
          remainingMs: event.claimedAt + leaseMs - clock,
        };
      }
      event.claimToken = token;
      event.claimedAt = clock;
      event.attempts += 1;
      return { ok: true, token, attempts: event.attempts };
    },
    release: async (key, token) => {
      const event = eventOf(key);
      if (event?.claimToken === token) {
        event.claimToken = null;
        event.claimedAt = null;
      }
    },
    markSendStarted: async (key, token, now) => {
      const event = eventOf(key);
      if (event?.claimToken !== token) return 'claim_lost';
      event.sendStartedAt ??= now;
      return 'ok';
    },
    reserveStatusPost: async (key, token, now) => {
      const event = eventOf(key);
      if (event?.claimToken !== token) return 'claim_lost';
      if (event.statusPostedAt !== null) return 'already_posted';
      event.statusPostedAt = now;
      return 'reserved';
    },
    clearStatusPost: async (key, token, stampedAt) => {
      const event = eventOf(key);
      if (event?.claimToken === token && event.statusPostedAt === stampedAt) {
        event.statusPostedAt = null;
      }
    },
    complete: async (key, token, outcome, now) => {
      const event = eventOf(key);
      if (event?.claimToken !== token || event.completedAt !== null) {
        return 'claim_lost';
      }
      event.completedAt = now;
      event.outcome = outcome;
      event.claimToken = null;
      event.claimedAt = null;
      return 'ok';
    },
  },
  dispatches: {
    hasMapping: async (key) => mappingOf(key) !== undefined,
    insertMapping: async (key, token, insert) => {
      const event = eventOf(key);
      if (event?.claimToken !== token) {
        return mappingOf(key) !== undefined ? 'recorded' : 'claim_lost';
      }
      if (mappingOf(key) !== undefined) return 'recorded';
      if (
        mappings.some((m) => m.insert.userMessageId === insert.userMessageId)
      ) {
        return 'duplicate_message';
      }
      mappings.push({
        key,
        native: event.native,
        insert,
        claimToken: null,
        claimedAt: null,
        attempts: 0,
        finalKind: null,
        finalReservedAt: null,
        finalPostedAt: null,
        approvalReservedAt: null,
        approvalPostedAt: null,
        pendingMarkedAt: null,
        resultExpectedAt: null,
        resultMessageId: null,
        resultKind: null,
        resultReservedAt: null,
        resultPostedAt: null,
        retryAt: null,
        completedAt: null,
        outcome: null,
      });
      return 'inserted';
    },
  },
  notices: {
    reserve: async (row, reason, now) => {
      const id = `${row.channel}/${row.realm}/${row.senderId}`;
      const previous = notices.get(id) ?? null;
      if (
        previous !== null &&
        now.getTime() - previous.sentAt.getTime() < 24 * 60 * 60_000
      ) {
        return { reserved: false };
      }
      notices.set(id, { sentAt: now, reason });
      return { reserved: true, previous };
    },
    revert: async (row, _sentAt, previous) => {
      const id = `${row.channel}/${row.realm}/${row.senderId}`;
      if (previous === null) notices.delete(id);
      else notices.set(id, previous);
    },
  },
  followUps: {
    isEligible: async () => false,
    stopConversation: async () => undefined,
    // CAN-9802: the core asks a channel whose agent an ambient message goes
    // to; these stores never hold one, so it is never asked.
    settleAmbientOwner: async (row) => {
      settles.push(row.eventKey);
      return { kind: 'owner', row };
    },
  },
  replies: {
    load: async (key) => {
      const m = mappingOf(key);
      if (m === undefined) return null;
      return {
        id: m.native.id,
        target: {
          conversationId: m.native.conversationId,
          threadId: m.native.threadId,
          messageId: m.native.messageId,
          senderId: m.native.senderId,
        },
        userId: m.insert.userId,
        linkId: m.insert.linkId,
        remoteId: m.insert.remoteId,
        relayDeviceId: m.insert.relayDeviceId,
        chatId: m.insert.chatId,
        userMessageId: m.insert.userMessageId,
        sentAt: m.insert.sentAt,
        source: m.insert.source,
        finalKind: m.finalKind,
        finalReservedAt: m.finalReservedAt,
        finalPostedAt: m.finalPostedAt,
        finalMessageRef: null,
        finalCardBase: null,
        approvalReservedAt: m.approvalReservedAt,
        pendingMarkedAt: m.pendingMarkedAt,
        resultExpectedAt: m.resultExpectedAt,
        resultMessageId: m.resultMessageId,
        resultKind: m.resultKind,
        resultReservedAt: m.resultReservedAt,
        resultPostedAt: m.resultPostedAt,
        platformRetryAt: m.retryAt,
        replyCompletedAt: m.completedAt,
        trackingState: null,
        trackingStartedAt: null,
        trackingCardEditedAt: null,
        trackingPostCount: 0,
        native: m.native,
      };
    },
    claim: async (key, token, leaseMs) => {
      const m = mappingOf(key);
      if (m === undefined || m.completedAt !== null) {
        return { ok: false, reason: 'completed' };
      }
      if (m.claimedAt !== null && clock - m.claimedAt < leaseMs) {
        return { ok: false, reason: 'held' };
      }
      m.claimToken = token;
      m.claimedAt = clock;
      m.attempts += 1;
      return { ok: true, attempts: m.attempts };
    },
    release: async (key, token) => {
      const m = heldMapping(key, token);
      if (m !== null) {
        m.claimToken = null;
        m.claimedAt = null;
      }
    },
    reserveFinal: async (key, token, kind, now) => {
      const m = heldMapping(key, token);
      if (m === null) return { result: 'claim_lost' };
      if (m.finalKind !== null) return { result: 'already' };
      m.finalKind = kind;
      m.finalReservedAt = now;
      return { result: 'reserved' };
    },
    restampFinal: (key, token, now) =>
      guarded(key, token, (m) => {
        m.finalReservedAt = now;
        return true;
      }),
    confirmFinal: (key, token, _ref, now) =>
      guarded(key, token, (m) => {
        m.finalPostedAt = now;
        return true;
      }),
    clearFinal: (key, token) =>
      guarded(key, token, (m) => {
        m.finalKind = null;
        m.finalReservedAt = null;
        return true;
      }),
    reserveApproval: async (key, token, now) => {
      const m = heldMapping(key, token);
      if (m === null) return 'claim_lost';
      if (m.approvalReservedAt !== null) return 'already';
      m.approvalReservedAt = now;
      return 'reserved';
    },
    confirmApproval: (key, token, now) =>
      guarded(key, token, (m) => {
        m.approvalPostedAt = now;
        return true;
      }),
    clearApproval: (key, token) =>
      guarded(key, token, (m) => {
        m.approvalReservedAt = null;
        return true;
      }),
    reservePendingMark: async (key, token, now) => {
      const m = heldMapping(key, token);
      if (m === null) return 'claim_lost';
      if (m.pendingMarkedAt !== null) return 'already';
      m.pendingMarkedAt = now;
      return 'reserved';
    },
    expectResult: (key, token, now) =>
      guarded(key, token, (m) => {
        m.resultExpectedAt = now;
        return true;
      }),
    claimResultMessage: async (key, token, messageId) => {
      const m = heldMapping(key, token);
      if (m === null) return 'claim_lost';
      if (
        mappings.some(
          (other) => other !== m && other.resultMessageId === messageId,
        )
      ) {
        return 'taken';
      }
      m.resultMessageId ??= messageId;
      return m.resultMessageId === messageId ? 'claimed' : 'taken';
    },
    reserveResult: async (key, token, kind, now) => {
      const m = heldMapping(key, token);
      if (m === null) return 'claim_lost';
      if (m.resultKind !== null) return 'already';
      m.resultKind = kind;
      m.resultReservedAt = now;
      return 'reserved';
    },
    restampResult: (key, token, now) =>
      guarded(key, token, (m) => {
        m.resultReservedAt = now;
        return true;
      }),
    confirmResult: (key, token, _ref, now) =>
      guarded(key, token, (m) => {
        m.resultPostedAt = now;
        return true;
      }),
    clearResult: (key, token) =>
      guarded(key, token, (m) => {
        m.resultKind = null;
        m.resultReservedAt = null;
        return true;
      }),
    setPlatformRetryAt: (key, token, at) =>
      guarded(key, token, (m) => {
        m.retryAt = at;
        return true;
      }),
    hasOtherWorkingHolder: async () => false,
    complete: (key, token, outcome, now) =>
      guarded(key, token, (m) => {
        if (m.completedAt !== null) return false;
        m.completedAt = now;
        m.outcome = outcome;
        m.claimToken = null;
        m.claimedAt = null;
        return true;
      }),
  },
};

// ---------------------------------------------------------------------------
// The resolver, the computer, the publishers and the logs
// ---------------------------------------------------------------------------

const REMOTE_ID = '11111111-1111-4111-8111-111111111111';
/** The author every visible post of `linked()`'s owner carries (CAN-9800). */
const OWNER_AUTHOR: ChannelPostAuthor = {
  userId: 42,
  agent: { kind: 'orchestrator' },
};

function linked(online = true): ChannelLinkTarget {
  return {
    ok: true,
    userId: 42,
    linkId: 9,
    connection: { id: 3, externalId: 'conn-ext' },
    desktop: {
      remoteId: REMOTE_ID,
      relayDeviceId: 'relay-1',
      name: 'Work laptop',
      online,
    },
  };
}

let resolveAnswer: () => ChannelLinkTarget = () => linked();
let resolved: MemRow[] = [];
let opens = 0;
let sends: ChannelOrchestratorMessage[] = [];
let turns = new Map<string, ChannelTurnStatus>();
let replies = new Map<string, RemoteControlChatMessage[]>();
let following = new Map<string, RemoteControlChatMessage[]>();
let dispatchJobs: ChannelDispatchJobBody[] = [];
/** When set, the computer refuses every send with this reason. */
let sendRejection: string | null = null;
let enabledAnswer: () => Promise<boolean> = async () => true;
let publishAnswer: () => Promise<PublishResult> = async () => ({
  status: 'published',
  eventId: 'p',
  messageId: 'p',
});
let replyJobs: ChannelReplyJobBody[] = [];
const logs: { level: string; message: string; meta?: unknown }[] = [];

function message(
  role: 'user' | 'assistant',
  text: string,
  overrides: Partial<RemoteControlChatMessage> = {},
): RemoteControlChatMessage {
  return {
    messageId: `m-${Math.random()}`,
    chatId: 'tab',
    role,
    status: 'complete',
    text,
    createdAtMs: START,
    ...overrides,
  };
}

const workers = (): ChannelWorkers =>
  createChannelWorkers(testAdapter, {
    stores,
    resolve: async (row) => {
      resolved.push(row);
      return resolveAnswer();
    },
    credential: async () => 'bot-token',
    isIngressEnabled: () => enabledAnswer(),
    openSession: async (input) => {
      opens += 1;
      if (!input.online) return { ok: false, code: 'host_offline' };
      return {
        ok: true,
        release: () => undefined,
        session: {
          send: async (sent) => {
            if (sendRejection !== null)
              return {
                commandId: sent.commandId,
                revision: 0,
                outcome: 'rejected',
                reason: sendRejection,
              };
            sends.push(sent);
            return {
              commandId: sent.commandId,
              revision: 1,
              outcome:
                sends.filter((s) => s.userMessageId === sent.userMessageId)
                  .length > 1
                  ? 'already_applied'
                  : 'applied',
              delivery: 'accepted',
              worktreeId: 'entry-1',
            };
          },
          turnStatus: async (target) =>
            turns.get(target.userMessageId) ?? { state: 'not_found' },
          readReply: async (target) =>
            replies.get(target.userMessageId) ?? null,
          readFollowing: async (target) =>
            following.get(target.userMessageId) ?? null,
          scoreRelevance: async () => null,
        },
      };
    },
    publishDispatch: (job) => {
      dispatchJobs.push(job);
      return publishAnswer();
    },
    publishReply: async (job) => {
      replyJobs.push(job);
      return { status: 'published', eventId: 'p', messageId: 'p' };
    },
    markConnectionUsed: async () => undefined,
    dispatchActionToolNames: new Set([DISPATCH_TOOL]),
    logger: {
      info: (msg, meta) => logs.push({ level: 'info', message: msg, meta }),
      warn: (msg, meta) => logs.push({ level: 'warn', message: msg, meta }),
      error: (msg, meta) => logs.push({ level: 'error', message: msg, meta }),
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    newToken: () => {
      tokenSeq += 1;
      return `00000000-0000-4000-8000-${String(tokenSeq).padStart(12, '0')}`;
    },
  });

function webhook(
  fields: Record<string, string>,
  signature?: string,
): Promise<{ status: number; body: string; outcome: string }> {
  const body = JSON.stringify(fields);
  const headers = new Headers({ 'x-test-signature': signature ?? sign(body) });
  return workers().receiveWebhook(headers, body);
}

const messageFields = (
  overrides: Record<string, string> = {},
): Record<string, string> => ({
  type: 'message',
  eventKey: 'update-1',
  messageId: 'msg-1',
  sender: SENDER,
  text: `@bot ${TEXT}`,
  ...overrides,
});

const context = (): { deliveryAttempt: number; signal: AbortSignal } => ({
  deliveryAttempt: 1,
  signal: new AbortController().signal,
});

const replyContext = (): {
  deliveryAttempt: number;
  signal: AbortSignal;
} => ({ deliveryAttempt: 1, signal: new AbortController().signal });

async function dispatchAll(): Promise<('ack' | 'nack')[]> {
  const jobs = dispatchJobs;
  dispatchJobs = [];
  const out: ('ack' | 'nack')[] = [];
  for (const job of jobs)
    out.push(await workers().handleDispatch(job, context()));
  return out;
}

const address = {
  channel: 'test' as const,
  realm: REALM,
  conversationId: CHAT,
  threadId: 'msg-1',
  senderId: SENDER,
};
const KEY: ChannelEventKey = {
  channel: 'test',
  realm: REALM,
  eventKey: 'update-1',
};
const USER_MESSAGE_ID = channelUserMessageId(address, 'msg-1');

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});

beforeEach(() => {
  clock = START;
  settles = [];
  events = [];
  mappings = [];
  notices = new Map();
  tokenSeq = 0;
  calls = [];
  resolveAnswer = () => linked();
  resolved = [];
  opens = 0;
  sends = [];
  turns = new Map();
  replies = new Map();
  following = new Map();
  dispatchJobs = [];
  sendRejection = null;
  replyJobs = [];
  enabledAnswer = async () => true;
  publishAnswer = async () => ({
    status: 'published',
    eventId: 'p',
    messageId: 'p',
  });
  logs.length = 0;
});

afterEach(() => {
  // Nothing the person wrote, and nobody's app id, reaches a log line.
  const recorded = inspect(logs, { depth: 8 });
  expect(recorded).not.toContain(TEXT);
  expect(recorded).not.toContain(SENDER);
});

describe('carrying a message end to end', () => {
  it('records once, sends once to the linked computer and posts the answer once', async () => {
    expect((await webhook(messageFields())).outcome).toBe('published');
    expect(events).toHaveLength(1);
    expect(events[0]?.record.textEnc).not.toBeNull();
    expect(events[0]?.record.textEnc).not.toContain(TEXT);
    expect(dispatchJobs).toEqual([
      {
        schemaVersion: 1,
        channel: 'test',
        realm: REALM,
        eventKey: 'update-1',
        eventType: 'direct_message',
      },
    ]);
    expect(JSON.stringify(dispatchJobs)).not.toContain(TEXT);

    expect(await dispatchAll()).toEqual(['ack']);
    expect(resolved.map((row) => row.senderId)).toEqual([SENDER]);
    expect(sends).toEqual([
      {
        commandId: channelCommandId(KEY),
        chatId: channelTabChatId(address),
        userMessageId: USER_MESSAGE_ID,
        text: TEXT,
      },
    ]);
    expect(events[0]?.outcome).toBe('dispatched');
    expect(calls.map((call) => call.call)).toEqual(['setWorking']);
    expect(replyJobs).toEqual([
      { schemaVersion: 1, channel: 'test', realm: REALM, eventKey: 'update-1' },
    ]);

    turns.set(USER_MESSAGE_ID, { state: 'completed', worktreeId: 'entry-1' });
    replies.set(USER_MESSAGE_ID, [
      message('assistant', 'thinking out loud'),
      message('assistant', 'Two pull requests are open.'),
    ]);
    const job = replyJobs[0];
    if (job === undefined) throw new Error('no reply job');
    expect(await workers().handleReply(job, replyContext())).toBe('ack');
    const posts = calls.filter((call) => call.call === 'reply.postKeyed');
    expect(posts).toEqual([
      {
        call: 'reply.postKeyed',
        target: {
          conversationId: CHAT,
          threadId: 'msg-1',
          messageId: 'msg-1',
          senderId: SENDER,
        },
        text: 'Two pull requests are open.',
        key: channelPostKey(KEY, 'final'),
        // CAN-9800: the post speaks for the linked owner's Orchestrator; the
        // adapter words the attribution line, never the model.
        author: OWNER_AUTHOR,
      },
    ]);
    expect(calls.map((call) => call.call)).toEqual([
      'setWorking',
      'reply.postKeyed',
      'clearPending',
      'endWorking',
    ]);
    expect(mappingOf(KEY)?.outcome).toBe('replied');
    // An owner is settled only for an ambient message (CAN-9802).
    expect(settles).toEqual([]);
  });

  it('a redelivered webhook, dispatch job or reply job sends and posts nothing more', async () => {
    await webhook(messageFields());
    expect((await webhook(messageFields())).outcome).toBe('duplicate');
    expect(events).toHaveLength(1);
    const [job] = dispatchJobs;
    if (job === undefined) throw new Error('no job');
    expect(dispatchJobs).toHaveLength(1);
    await dispatchAll();
    expect(await workers().handleDispatch(job, context())).toBe('ack');
    expect(sends).toHaveLength(1);
    expect(mappings).toHaveLength(1);

    turns.set(USER_MESSAGE_ID, { state: 'completed', worktreeId: 'entry-1' });
    replies.set(USER_MESSAGE_ID, [message('assistant', 'Done.')]);
    const [replyJob] = replyJobs;
    if (replyJob === undefined) throw new Error('no reply job');
    await workers().handleReply(replyJob, replyContext());
    expect(await workers().handleReply(replyJob, replyContext())).toBe('ack');
    expect(
      calls.filter((call) => call.call === 'reply.postKeyed'),
    ).toHaveLength(1);
  });

  it('a crash after the send resends the same IDs and records once', async () => {
    await webhook(messageFields());
    const [job] = dispatchJobs;
    if (job === undefined) throw new Error('no job');
    // The first attempt sent, then lost its claim before the mapping.
    const event = events[0];
    if (event === undefined) throw new Error('no event');
    event.sendStartedAt = new Date(clock);
    sends.push({
      commandId: channelCommandId(KEY),
      chatId: channelTabChatId(address),
      userMessageId: USER_MESSAGE_ID,
      text: TEXT,
    });
    expect(await workers().handleDispatch(job, context())).toBe('ack');
    expect(new Set(sends.map((sent) => sent.userMessageId))).toEqual(
      new Set([USER_MESSAGE_ID]),
    );
    expect(mappings).toHaveLength(1);
    expect(event.outcome).toBe('dispatched');
  });
});

describe('the ingress boundary', () => {
  it('an unverified request touches nothing', async () => {
    const response = await webhook(messageFields(), 'forged');
    expect(response.status).toBe(401);
    expect(events).toHaveLength(0);
    expect(dispatchJobs).toHaveLength(0);
  });

  it('echoes a challenge without recording anything', async () => {
    const response = await webhook({ type: 'challenge', challenge: 'c-1' });
    expect(response).toEqual({
      status: 200,
      body: 'c-1',
      outcome: 'challenge',
    });
    expect(events).toHaveLength(0);
  });

  it("drops a message an adapter parsed under another channel's key", async () => {
    const response = await webhook(messageFields({ channel: 'slack' }));
    expect(response).toEqual({
      status: 200,
      body: '',
      outcome: 'ignored:wrong_channel',
    });
    expect(events).toHaveLength(0);
  });

  it('answers a body the adapter cannot parse with 200 and touches nothing', async () => {
    const body = '{not json';
    const response = await workers().receiveWebhook(
      new Headers({ 'x-test-signature': sign(body) }),
      body,
    );
    expect(response.status).toBe(200);
    expect(response.outcome).toBe('ignored:malformed');
    expect(events).toHaveLength(0);
  });

  it('answers a failed enablement read with a retryable 500', async () => {
    enabledAnswer = async () => {
      throw new Error('flag store down');
    };
    const response = await webhook(messageFields());
    expect(response).toEqual({ status: 500, body: '', outcome: 'error' });
    expect(events).toHaveLength(0);
    expect(logs).toContainEqual({
      level: 'error',
      message: 'test_ingress.failed',
      meta: { ...KEY, errorName: 'Error' },
    });
  });

  it('leaves a message pending when the publisher throws synchronously', async () => {
    publishAnswer = () => {
      throw new Error('publisher misconfigured');
    };
    const response = await webhook(messageFields());
    expect(response.outcome).toBe('publish_deferred');
    expect(events).toHaveLength(1);
    expect(events[0]?.publishedAt).toBeNull();
  });

  it('drops a message whose sender realm is not a channel identifier', async () => {
    const response = await webhook(
      messageFields({ senderRealm: 'x'.repeat(129) }),
    );
    expect(response.outcome).toBe('ignored:malformed');
    expect(events).toHaveLength(0);
  });

  it("keeps the sender's own realm for the resolver", async () => {
    await webhook(messageFields({ senderRealm: 'other-team' }));
    expect(events[0]?.record.senderRealm).toBe('other-team');
    expect(events[0]?.record.enterpriseId).toBeNull();
  });

  it('drops a message whose ids carry separators or spaces', async () => {
    const response = await webhook(messageFields({ sender: 'a b' }));
    expect(response.outcome).toBe('ignored:malformed');
    expect(events).toHaveLength(0);
  });
});

describe('trusted worker ingress', () => {
  it('records a pre-verified event once and carries it like a webhook message', async () => {
    const event = {
      eventKey: 'gateway-1',
      address: { ...address, threadId: 'msg-9' },
      messageId: 'msg-9',
      kind: 'direct_message' as const,
      text: TEXT,
      fileCount: 0,
      sentAt: new Date(clock),
    };
    expect(await workers().receiveTrustedEvent(event)).toBe('published');
    expect(await workers().receiveTrustedEvent(event)).toBe('duplicate');
    expect(events).toHaveLength(1);
    expect(events[0]?.record.textEnc).not.toContain(TEXT);
    expect(await dispatchAll()).toEqual(['ack']);
    expect(sends.map((sent) => sent.text)).toEqual([TEXT]);
  });

  it('acks an ambient message unsent where the stores cannot hold one (CAN-9801)', async () => {
    const event = {
      eventKey: 'gateway-ambient-1',
      address: { ...address, threadId: 'msg-1' },
      messageId: 'msg-10',
      kind: 'ambient' as const,
      text: TEXT,
      fileCount: 0,
      sentAt: new Date(clock),
    };
    await workers().receiveTrustedEvent(event);
    await dispatchAll();
    // Fail closed: no computer is reached and nothing is posted, and the
    // channel is never asked whose agent it goes to (CAN-9802).
    expect(settles).toEqual([]);
    expect(opens).toBe(0);
    expect(sends).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect(replyJobs).toHaveLength(0);
  });

  it('answers a failed enablement read with a typed error the worker retries', async () => {
    enabledAnswer = async () => {
      throw new Error('flag store down');
    };
    const event = {
      eventKey: 'gateway-3',
      address: { ...address, threadId: 'msg-9' },
      messageId: 'msg-9',
      kind: 'direct_message' as const,
      text: TEXT,
      fileCount: 0,
      sentAt: new Date(clock),
    };
    expect(await workers().receiveTrustedEvent(event)).toBe('error');
    expect(events).toHaveLength(0);
    expect(logs).toContainEqual({
      level: 'error',
      message: 'test_ingress.failed',
      meta: { ...KEY, eventKey: 'gateway-3', errorName: 'Error' },
    });
  });

  it('drops an event with a bad file count, an invalid time or over-long text', async () => {
    const event = {
      eventKey: 'gateway-4',
      address: { ...address, threadId: 'msg-9' },
      messageId: 'msg-9',
      kind: 'direct_message' as const,
      text: TEXT,
      fileCount: 0,
      sentAt: new Date(clock),
    };
    for (const bad of [
      { ...event, fileCount: -1 },
      { ...event, fileCount: 1.5 },
      { ...event, sentAt: new Date(Number.NaN) },
      { ...event, text: 'x'.repeat(70_000) },
    ]) {
      expect(await workers().receiveTrustedEvent(bad)).toBe('malformed');
    }
    expect(events).toHaveLength(0);
    expect(dispatchJobs).toHaveLength(0);
  });

  it("refuses another channel's event and a malformed one", async () => {
    const event = {
      eventKey: 'gateway-2',
      address: { ...address, channel: 'slack' as const },
      messageId: 'msg-9',
      kind: 'direct_message' as const,
      text: TEXT,
      fileCount: 0,
      sentAt: new Date(clock),
    };
    expect(await workers().receiveTrustedEvent(event)).toBe('wrong_channel');
    expect(
      await workers().receiveTrustedEvent({
        ...event,
        address: { ...address, senderId: 'two words' },
      }),
    ).toBe('malformed');
    expect(events).toHaveLength(0);
    expect(dispatchJobs).toHaveLength(0);
  });
});

describe('refusals', () => {
  it('an unlinked sender hears one setup notice a day and nothing reaches a computer', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await webhook(messageFields({ kind: 'mention' }));
    await webhook(
      messageFields({
        kind: 'mention',
        eventKey: 'update-2',
        messageId: 'msg-2',
      }),
    );
    expect(await dispatchAll()).toEqual(['ack', 'ack']);
    expect(opens).toBe(0);
    expect(sends).toHaveLength(0);
    expect(
      calls.filter((call) => call.call === 'postPrivate').map((c) => c.text),
    ).toEqual(['notice:connect']);
    expect(events.map((event) => event.outcome)).toEqual([
      'refused:not_linked',
      'refused:not_linked:suppressed',
    ]);
    expect(replyJobs).toHaveLength(0);
  });

  it('in a one-on-one conversation the notice answers every message', async () => {
    resolveAnswer = () => ({ ok: false, reason: 'not_linked' });
    await webhook(messageFields());
    await webhook(messageFields({ eventKey: 'update-2', messageId: 'msg-2' }));
    await dispatchAll();
    expect(opens).toBe(0);
    expect(
      calls.filter((call) => call.call === 'postPrivate').map((c) => c.text),
    ).toEqual(['notice:connect', 'notice:connect']);
  });

  it('a sleeping computer gets the offline status and no session', async () => {
    resolveAnswer = () => linked(false);
    await webhook(messageFields());
    await dispatchAll();
    expect(opens).toBe(0);
    expect(calls.map((call) => [call.call, call.text])).toEqual([
      ['postPrivate', 'Work laptop is offline'],
    ]);
    expect(events[0]?.outcome).toBe('offline');
  });

  it("a bare message gets the greeting, speaking for the owner's agent", async () => {
    await webhook(messageFields({ text: '@bot' }));
    expect(await dispatchAll()).toEqual(['ack']);
    expect(sends).toHaveLength(0);
    expect(calls.map((call) => [call.call, call.text, call.author])).toEqual([
      ['postKeyed', 'hello', OWNER_AUTHOR],
    ]);
    expect(events[0]?.outcome).toBe('greeting');
  });
});

describe('a handed-off task', () => {
  it('posts the acknowledgment, then exactly one result from the watcher turn', async () => {
    await webhook(messageFields());
    await dispatchAll();
    const [job] = replyJobs;
    if (job === undefined) throw new Error('no reply job');
    turns.set(USER_MESSAGE_ID, { state: 'completed', worktreeId: 'entry-1' });
    replies.set(USER_MESSAGE_ID, [
      message('assistant', 'On it.', {
        parts: [
          {
            kind: 'tool_use',
            data: {
              toolUseId: 't1',
              toolName: DISPATCH_TOOL,
              input: JSON.stringify({
                action: {
                  type: 'projects.create_task',
                  title: 'Review the PRs',
                  watchers: [{}],
                },
              }),
              result: {
                output: JSON.stringify({
                  ok: true,
                  result: {
                    taskCreated: true,
                    input: {
                      watcherReceipts: [
                        { watcherId: 'w', disposition: 'created' },
                      ],
                    },
                  },
                }),
                isError: false,
              },
            },
          },
        ],
      }),
    ]);
    // The acknowledgment posts and the row stays open for the result.
    expect(await workers().handleReply(job, replyContext())).toBe('nack');
    expect(
      calls
        .filter((call) => call.call === 'reply.postKeyed')
        .map((c) => c.text),
    ).toEqual(['On it.\n\ntask:Review the PRs']);

    following.set(USER_MESSAGE_ID, [
      message('user', 'result prompt', {
        messageId: 'fired-1',
        watcherFired: { kind: 'Chat finished' },
      }),
    ]);
    turns.set('fired-1', { state: 'completed', worktreeId: 'entry-1' });
    replies.set('fired-1', [message('assistant', 'Both PRs look good.')]);
    clock += 60_000;
    expect(await workers().handleReply(job, replyContext())).toBe('ack');
    expect(await workers().handleReply(job, replyContext())).toBe('ack');
    expect(
      calls
        .filter((call) => call.call === 'reply.postKeyed')
        .map((c) => [c.text, c.key, c.author]),
    ).toEqual([
      [
        'On it.\n\ntask:Review the PRs',
        channelPostKey(KEY, 'final'),
        OWNER_AUTHOR,
      ],
      ['Both PRs look good.', channelPostKey(KEY, 'result'), OWNER_AUTHOR],
    ]);
    expect(mappingOf(KEY)?.outcome).toBe('result');
  });
});

describe("a computer's refusal of a channel's message", () => {
  const channels = ['slack', 'telegram', 'discord', 'webhook'] as const;

  it("reads every channel's gate refusal as its gate, not an unknown reason (CAN-9004)", () => {
    for (const channel of channels) {
      expect(
        classifyChannelSendRefusal(
          channel,
          HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[channel],
        ),
      ).toBe('gate_off');
      expect(
        classifyChannelSendRefusal(
          channel,
          HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[channel],
        ),
      ).toBe('gate_unavailable');
      expect(classifyChannelSendRefusal(channel, 'something else')).toBe(
        'other',
      );
      expect(classifyChannelSendRefusal(channel, undefined)).toBe('other');
    }
  });

  it("never treats another channel's gate refusal as this session's gate (CAN-9039)", async () => {
    const reasons = [
      HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS.slack,
      HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS.telegram,
    ];
    for (const [index, reason] of reasons.entries()) {
      sendRejection = reason;
      await webhook(
        messageFields({
          eventKey: `refused-${index}`,
          messageId: `msg-r${index}`,
        }),
      );
      await dispatchAll();
    }
    expect(events).toHaveLength(2);
    for (const event of events)
      expect(event.outcome).not.toMatch(/^refused:desktop_gate/);
  });

  it("never reads another channel's gate refusal as this channel's (CAN-9039)", () => {
    for (const channel of channels) {
      for (const other of channels) {
        if (other === channel) continue;
        expect(
          classifyChannelSendRefusal(
            channel,
            HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[other],
          ),
        ).toBe('other');
        expect(
          classifyChannelSendRefusal(
            channel,
            HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[other],
          ),
        ).toBe('other');
      }
    }
    // The test adapter has no gate texts of its own.
    expect(
      classifyChannelSendRefusal(
        'test',
        HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS.slack,
      ),
    ).toBe('other');
  });
});

describe('ingress hardening (CAN-9039)', () => {
  const event = {
    eventKey: 'gateway-9',
    address: { ...address, threadId: 'msg-9' },
    messageId: 'msg-9',
    kind: 'direct_message' as const,
    text: TEXT,
    fileCount: 0,
    sentAt: new Date(clock),
  };

  it("caps the file count at its column's 32-bit limit", async () => {
    expect(
      await workers().receiveTrustedEvent({
        ...event,
        fileCount: CHANNEL_EVENT_FILE_COUNT_MAX + 1,
      }),
    ).toBe('malformed');
    expect(events).toHaveLength(0);
    expect(
      await workers().receiveTrustedEvent({
        ...event,
        fileCount: CHANNEL_EVENT_FILE_COUNT_MAX,
      }),
    ).toBe('published');
    expect(events[0]?.record.fileCount).toBe(2_147_483_647);
  });

  it('drops a malformed event before reading enablement, so it is never retried', async () => {
    let reads = 0;
    enabledAnswer = async () => {
      reads += 1;
      throw new Error('flag store down');
    };
    expect(
      await workers().receiveTrustedEvent({ ...event, fileCount: -1 }),
    ).toBe('malformed');
    expect(await webhook(messageFields({ sender: 'two words' }))).toEqual({
      status: 200,
      body: '',
      outcome: 'ignored:malformed',
    });
    expect(reads).toBe(0);
    expect(logs.filter((line) => line.level === 'error')).toEqual([]);
  });

  it("logs a failed insert's error name and code, as Slack does", async () => {
    enabledAnswer = async () => {
      throw Object.assign(new Error('db unreachable at 10.0.0.5'), {
        code: 'P1001',
      });
    };
    expect(await workers().receiveTrustedEvent(event)).toBe('error');
    expect(logs).toContainEqual({
      level: 'error',
      message: 'test_ingress.failed',
      meta: {
        ...KEY,
        eventKey: 'gateway-9',
        errorName: 'Error',
        errorCode: 'P1001',
      },
    });
    expect(inspect(logs)).not.toContain('10.0.0.5');
  });

  it('reads an event whose fields cannot be read as malformed, never an escape', async () => {
    const unreadable = {
      ...event,
      get text(): string {
        throw new Error('adapter bug');
      },
    };
    await expect(workers().receiveTrustedEvent(unreadable)).resolves.toBe(
      'malformed',
    );
    expect(events).toHaveLength(0);
  });

  it('still names a failure that is not an Error', async () => {
    enabledAnswer = () => Promise.reject('flag store down');
    expect(await workers().receiveTrustedEvent(event)).toBe('error');
    expect(logs).toContainEqual({
      level: 'error',
      message: 'test_ingress.failed',
      meta: { ...KEY, eventKey: 'gateway-9', errorName: 'unknown' },
    });
  });

  it('answers with its outcome even when the failure hook throws', async () => {
    const deps = {
      store: {
        insert: (): Promise<'inserted'> => Promise.reject(new Error('no db')),
        markPublished: (): Promise<void> => Promise.resolve(),
      },
      publishDispatch: (): Promise<PublishResult> =>
        Promise.resolve({ status: 'published', eventId: 'p', messageId: 'p' }),
      isEnabled: (): Promise<boolean> => Promise.resolve(true),
      now: (): Date => new Date(clock),
      onStampFailed: (): void => undefined,
      onIngressFailed: (): void => {
        throw new Error('log sink down');
      },
    };
    await expect(receiveTrustedChannelEvent(event, deps)).resolves.toBe(
      'error',
    );
    const body = JSON.stringify(messageFields());
    await expect(
      receiveChannelWebhook(
        'test',
        {
          verify: () => ({ ok: true }),
          parse: () => ({ kind: 'message', message: event }),
        },
        new Headers(),
        body,
        deps,
      ),
    ).resolves.toEqual({ status: 500, body: '', outcome: 'error' });
  });
});

describe('topic posts: the matching rule and the relevance competition (CAN-9803)', () => {
  /** A clock the competition's window runs on; `sleep` resolves on `advance`. */
  function virtualTime(): {
    now: () => number;
    sleep: (ms: number, signal: AbortSignal) => Promise<void>;
    advance: (ms: number) => Promise<void>;
  } {
    let now = 0;
    const timers: { at: number; resolve: () => void }[] = [];
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    return {
      now: () => now,
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          const timer = { at: now + ms, resolve };
          timers.push(timer);
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      advance: async (ms) => {
        now += ms;
        for (const timer of timers.filter((entry) => entry.at <= now))
          timer.resolve();
        await flush();
      },
    };
  }

  const answers = (
    scores: Record<string, number | null>,
    asked: string[],
  ): ((person: string) => Promise<RelevanceAsk | null>) => {
    return async (person) => {
      if (!(person in scores)) return null;
      return async () => {
        asked.push(person);
        return scores[person] ?? null;
      };
    };
  };

  it('weighs an id 1.0, a name 0.6 and a phrase 0.3, and ranks candidates of at least 1.0 by their sum', () => {
    const post = preparePost(
      'Why is PR 12544 failing in canopy? See the deploy pipeline, so do I',
    );
    const ranked = rankInterestCandidates(
      post,
      [
        {
          person: 'phrases',
          terms: prepareInterestTerms([
            { text: 'deploy pipeline', kind: 'phrase' },
            { text: 'failing', kind: 'phrase' },
            { text: 'do', kind: 'phrase' },
          ]),
        },
        {
          person: 'name-and-phrase',
          terms: prepareInterestTerms([
            { text: 'canopy', kind: 'name' },
            { text: 'deploy pipeline', kind: 'phrase' },
          ]),
        },
        {
          person: 'pull-request',
          terms: prepareInterestTerms([
            { text: '#12544', kind: 'id' },
            { text: 'canopy', kind: 'name' },
          ]),
        },
        {
          person: 'unrelated',
          terms: prepareInterestTerms([{ text: 'billing', kind: 'name' }]),
        },
      ],
      10,
    );
    // Two phrases are 0.6 (a too-short term never matches); a name and a
    // phrase 0.9; the number and a name 1.6.
    expect(ranked).toEqual([{ person: 'pull-request', sum: 1.6 }]);
  });

  it('counts an id only when it looks like one: a pull request number or an issue identifier', () => {
    const post = preparePost(
      'the deploy for CAN-9803 and #12544 broke the build',
    );
    const ranked = rankInterestCandidates(
      post,
      [
        // An ordinary word marked as an id counts as a phrase: 0.3.
        {
          person: 'inflated',
          terms: prepareInterestTerms([
            { text: 'the build', kind: 'id' },
            { text: 'deploy', kind: 'id' },
          ]),
        },
        {
          person: 'issue',
          terms: prepareInterestTerms([{ text: 'CAN-9803', kind: 'id' }]),
        },
        {
          person: 'pull',
          terms: prepareInterestTerms([{ text: '#12544', kind: 'id' }]),
        },
      ],
      10,
    );
    expect(ranked.map((candidate) => candidate.person)).toEqual([
      'issue',
      'pull',
    ]);
  });

  it('asks at most three reachable computers in rank order, skipping offline ones, and the highest score wins', async () => {
    const time = virtualTime();
    const asked: string[] = [];
    const reached: string[] = [];
    const scores = answers(
      { second: 70, third: 90, fourth: 80, fifth: 95 },
      asked,
    );
    const outcome = runRelevanceCompetition(
      ['first', 'second', 'third', 'fourth', 'fifth'].map((person, rank) => ({
        person,
        sum: 3 - rank * 0.5,
      })),
      {
        reach: async (person) => {
          reached.push(person);
          // `first` is offline.
          return scores(person);
        },
        now: time.now,
        sleep: time.sleep,
      },
    );
    await time.advance(0);
    const settled = await outcome;
    // A post matching five people reaches at most three computers.
    expect(asked.sort()).toEqual(['fourth', 'second', 'third']);
    expect(settled).toMatchObject({
      winner: { person: 'third' },
      contacted: 3,
      answered: 3,
    });
  });

  it('asks in rank order as each resolve settles: a slow resolve holds its place but never holds back the others', async () => {
    const time = virtualTime();
    const asked: string[] = [];
    let resolveFirst: (ask: RelevanceAsk | null) => void = () => undefined;
    const scores = answers({ second: 70, third: 80, fourth: 99 }, asked);
    const outcome = runRelevanceCompetition(
      ['first', 'second', 'third', 'fourth'].map((person, rank) => ({
        person,
        sum: 2 - rank * 0.25,
      })),
      {
        reach: (person) =>
          person === 'first'
            ? new Promise<RelevanceAsk | null>((resolve) => {
                resolveFirst = resolve;
              })
            : scores(person),
        now: time.now,
        sleep: time.sleep,
        windowMs: 15_000,
      },
    );
    await time.advance(0);
    // The first is still resolving: it holds one of the three places, so the
    // second and third are asked at once and the fourth waits.
    expect(asked.sort()).toEqual(['second', 'third']);
    // It turns out unreachable: its place goes to the fourth.
    resolveFirst(null);
    await time.advance(0);
    expect(asked.sort()).toEqual(['fourth', 'second', 'third']);
    expect(await outcome).toMatchObject({
      winner: { person: 'fourth' },
      contacted: 3,
      answered: 3,
    });
  });

  it('a resolve that outlasts the window cancels nothing the others answered', async () => {
    const time = virtualTime();
    const outcome = runRelevanceCompetition(
      [
        { person: 'stuck', sum: 3 },
        { person: 'quick', sum: 1 },
      ],
      {
        reach: (person) =>
          person === 'stuck'
            ? new Promise<RelevanceAsk | null>(() => undefined)
            : Promise.resolve(async () => 75),
        now: time.now,
        sleep: time.sleep,
        windowMs: 15_000,
      },
    );
    await time.advance(0);
    await time.advance(15_000);
    expect(await outcome).toMatchObject({
      winner: { person: 'quick' },
      contacted: 1,
      answered: 1,
    });
  });

  it('settles as soon as the asked computers answer: a resolve below the first three holds nothing', async () => {
    const time = virtualTime();
    const outcome = runRelevanceCompetition(
      ['a', 'b', 'c', 'stuck'].map((person, rank) => ({
        person,
        sum: 2 - rank * 0.25,
      })),
      {
        reach: (person) =>
          person === 'stuck'
            ? new Promise<RelevanceAsk | null>(() => undefined)
            : Promise.resolve(async () => 70),
        now: time.now,
        sleep: time.sleep,
        windowMs: 15_000,
      },
    );
    await time.advance(0);
    // No time passes: the fourth can never be asked, so nothing waits on it.
    expect(await outcome).toMatchObject({
      winner: { person: 'a' },
      contacted: 3,
      answered: 3,
      latencyMs: 0,
    });
  });

  it('breaks a tie in scores by the higher match sum, then by the first answer', () => {
    expect(
      pickRelevanceWinner([
        { rank: 0, sum: 1, score: 80, arrival: 0 },
        { rank: 1, sum: 1.6, score: 80, arrival: 1 },
      ]),
    ).toMatchObject({ rank: 1 });
    expect(
      pickRelevanceWinner([
        { rank: 0, sum: 1, score: 80, arrival: 1 },
        { rank: 1, sum: 1, score: 80, arrival: 0 },
      ]),
    ).toMatchObject({ rank: 1 });
  });

  it('gives the reply to nobody when no score reaches 60, or nobody can score', async () => {
    const time = virtualTime();
    const below = runRelevanceCompetition(
      [
        { person: 'a', sum: 1 },
        { person: 'b', sum: 1 },
      ],
      {
        reach: answers({ a: 59, b: null }, []),
        now: time.now,
        sleep: time.sleep,
      },
    );
    await time.advance(0);
    expect(await below).toMatchObject({
      winner: null,
      contacted: 2,
      answered: 1,
    });
  });

  it('ignores an answer after the window, and a computer that refuses the call', async () => {
    const time = virtualTime();
    let late: (score: number) => void = () => undefined;
    const outcome = runRelevanceCompetition(
      [
        { person: 'slow', sum: 2 },
        { person: 'refuses', sum: 1.5 },
        { person: 'quick', sum: 1 },
      ],
      {
        reach: async (person) => {
          if (person === 'slow')
            return () =>
              new Promise<number>((resolve) => {
                late = resolve;
              });
          if (person === 'refuses')
            return () => Promise.reject(new Error('channel unavailable'));
          return async () => 65;
        },
        now: time.now,
        sleep: time.sleep,
        windowMs: 15_000,
      },
    );
    await time.advance(0);
    await time.advance(15_000);
    late(100);
    expect(await outcome).toMatchObject({
      winner: { person: 'quick' },
      contacted: 3,
      answered: 1,
      latencyMs: 15_000,
    });
  });
});
