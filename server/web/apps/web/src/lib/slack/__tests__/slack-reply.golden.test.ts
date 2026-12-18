/**
 * Golden: the Slack reply consumer (CAN-7608).
 *
 * Drives `handleSlackReplyJob` over an in-memory reply store with a fake
 * clock, a scripted resolver, a scripted computer session (turn states, a
 * closed tab) and a recording Slack API whose thread keeps what Slack
 * accepted. Pins at most one final post per event across redeliveries,
 * restarts and unknown Slack results (the reservation, its restamp and the
 * keyed read-back); one approval and one terminal status; the deadline, the
 * attempt backstop, the not-found grace and the silent expiry; that a changed
 * link or a gate that reads off never reads the computer or posts; that only
 * the final answer of a completed turn is posted, escaped, truncated and
 * mentioning the sender; the session release on every path; and that no log
 * line carries text, tokens, or Slack user or channel IDs. A thread
 * follow-up answered with exactly the no-reply marker posts nothing (or its
 * task handoff note alone), removes 👀 and never confirms the final slot; a
 * mention never honors the marker. CAN-9846: a follow-up gets 👀 only once its
 * running turn's status says it decided to reply, at most once across
 * redeliveries, never when the reply came first, and loses it when the reply
 * posts or the row completes any other way; a mention or ambient row never
 * gets it from the status. A reply whose turn armed a completion
 * watcher is an acknowledgment: 👀 stays, and the first watcher-fired turn
 * after it that no other row claimed posts its answer once in the result
 * slot, replay-safe like the final post, under the same consent check and
 * deadline. CAN-8124: no row ever gets ✅ (👀 is only removed); a DM row's
 * posts carry no mention and it never honors the marker; a mention or DM row
 * sets the thread's status back to `active` at its first release point
 * (completion, a confirmed approval or acknowledgment) unless another row of
 * the thread still holds it, and a failed status call never changes the
 * outcome.
 *
 * Work tracking (slack work tracking): a Codex handoff persisted as
 * `system` rows is detected; with the desktop's watcher facts and the waker,
 * the acknowledgment becomes a status card the worker edits as update turns
 * arrive oldest first, with at most 5 progress posts plus one final post,
 * mentions per the table (never in a DM), and every end (a `done` marker,
 * nothing pending, superseded, 72 hours, ✋); an older desktop or a worker
 * without the waker keeps the one-result path, and no path posts a raw
 * status marker.
 *
 * Ambient rows (CAN-9801): only a useful answer posts, through the ambient
 * reservation (its stop, one-post-in-a-row and limit answers keep the reply
 * silent), with the owner-mention token turned into a mention of the row's
 * owner; the marker, a turn with nothing to show, a failed, cancelled or
 * waiting turn and a row past its deadline post nothing at all; the row's
 * owner is resolved, never its sender; and no mark or status is touched.
 * CAN-9835: the memory reservation reads the thread's human messages through
 * the shared rule (`slackHumanAnsweredAfter` over `noteSlackThreadHuman`), so
 * the row's own sender's later messages never silence it, anyone else's do
 * (the owner's too), and several follow-ups still get one reply.
 *
 * Attribution (CAN-9800): every post and card edit starts with the owner's
 * "<display name>'s agent" context line, with their profile picture only
 * when it is an absolute https URL and the full Slack name when the display
 * name is blank; the plain text starts with the same words; a card edit
 * never doubles it; a failed lookup still posts, without the line; a refused
 * picture is dropped for the retry; a name can't broadcast, mention or link.
 *
 * What it does not prove: the Prisma store's SQL (the claim against the
 * database clock, the guarded writes); the memory store stands in for it.
 * Nor that Slack renders the blocks or fetches the picture: the Slack API is
 * a recording fake.
 */

import { inspect } from 'node:util';
import type { HostedSlackTurnStatus } from '@canopy/protocol/remote-control/channels';
import {
  parseHostedSlackTurnStatus,
  SLACK_NO_REPLY_MARKER,
  SLACK_OWNER_MENTION_TOKEN,
} from '@canopy/protocol/remote-control/channels';
import {
  botAvatarObjectKey,
  isOwnBotAvatarKey,
} from '@/lib/uploads/gcs-config';
import type {
  ChannelAmbientLimits,
  ChannelAmbientReservation,
} from '@/lib/messaging-channels/core/ports';
import type { SlackMentionInput } from '@/lib/slack/link/resolve';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { slackDispatchSourceOf } from '@/lib/slack/dispatch-store';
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
  slackReplyOutcomes,
  SLACK_REPLY_ATTEMPT_CUTOFF,
  SLACK_REPLY_CLAIM_LEASE_MS,
  SLACK_REPLY_DEADLINE_MS,
  SLACK_REPLY_EXPIRY_MS,
  SLACK_REPLY_NOT_FOUND_GRACE_MS,
  SLACK_REPLY_OPEN_TIMEOUT_MS,
  SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS,
  SLACK_REPLY_READBACK_AFTER_MS,
  SLACK_REPLY_READBACK_FLOOR_MS,
  SLACK_REPLY_SLACK_CALL_TIMEOUT_MS,
  SLACK_REPLY_WORK_TIMEOUT_MS,
  SLACK_TRACKING_CARD_EDIT_FLOOR_MS,
  type SlackReplyDeps,
} from '@/lib/slack/reply';
import {
  finalAnswerText,
  findArmedResultWatcher,
  formatSlackReplyBody,
  isSlackNoReplyAnswer,
  markdownToMrkdwn,
  SLACK_REPLY_BODY_MAX,
} from '@/lib/slack/reply-format';
import type { SlackReplyJob } from '@/lib/slack/reply-publisher';
import {
  createSlackRepliesNoteBinding,
  noteWindowSeconds,
  remainingSeconds,
  SLACK_REPLIES_BUDGET_WINDOW_MS,
  type SlackRepliesBudget,
} from '@/lib/slack/replies-budget';
import type {
  SlackDispatchUpdateRow,
  SlackReplyFinalKind,
  SlackReplyRow,
  SlackReplyStore,
} from '@/lib/slack/reply-store';
import {
  createSlackAttributionResolver,
  slackAttributionText,
  slackPostedBody,
  type SlackAttributionResolver,
} from '@/lib/slack/attribution';
import type {
  SlackApiResult,
  SlackKeyedMessageResult,
  SlackMessageBlock,
} from '@/lib/slack/web-api';

// The session opener's module graph loads the Prisma client; nothing here
// reaches it, the memory store stands in.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const START = Date.UTC(2026, 10, 24, 12, 0, 0);
const PRODUCT = 'Unstoppable Code';
const ORIGIN = 'https://unstoppable.example';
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
/** CAN-9800: the owner's Slack names and Unstoppable Code picture. */
const OWNER_USER_ID = 7;
const OWNER_DISPLAY_NAME = 'Aaron';
const OWNER_REAL_NAME = 'Aaron Quirk';
const OWNER_IMAGE =
  'https://storage.googleapis.com/public-bucket/avatars/42.png';
/** The owner's account id in object keys, and the public store's origin. */
const OWNER_EXTERNAL_ID = '0f8e3a52-7c1d-4b6e-9a2f-5d4c3b2a1908';
const PUBLIC_ORIGIN = 'https://storage.googleapis.com/public-bucket/';
/** A Bot picture's public URL under `externalId`'s profile pictures. */
const botImageUrl = (digit: string, externalId = OWNER_EXTERNAL_ID): string =>
  `${PUBLIC_ORIGIN}${botAvatarObjectKey(externalId, digit.repeat(64))}`;
/** The production check over the public store's keys, as composed. */
const ownerBotImages = async () => (url: string) =>
  url.startsWith(PUBLIC_ORIGIN) &&
  isOwnBotAvatarKey(url.slice(PUBLIC_ORIGIN.length), OWNER_EXTERNAL_ID);
/** The attribution line every post of the default owner starts with. */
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
/** What Slack holds in the thread: keyed bot messages, their `ts` and text. */
let thread: Array<{
  key: string;
  ts: string;
  user: string;
  text: string;
  blocks?: readonly SlackMessageBlock[];
}>;
/** CAN-9800: `users.info`'s answer and calls, and the owner's picture. */
let userInfoAnswer: () => SlackApiResult;
let userInfoCalls: Array<{ token: string; user: string }>;
let ownerImageAnswer: string | null;
let ownerImageReads: number[];
/** One resolver per test, so its cache outlives a delivery. */
let attribution: SlackAttributionResolver;
/** Work tracking: the row's updates, and other rows holding messages. */
let updates: Array<Mutable<SlackDispatchUpdateRow>>;
/** The userMessageId of a later tracked row in the tab, or null. */
let trackedBoundary: string | null;
/** Per-message update turns: their statuses and replies. */
let updateTurns: Map<
  string,
  {
    statuses: HostedSlackTurnStatus[];
    reply: readonly RemoteControlChatMessage[] | null;
  }
>;
let trackingEnabled: boolean;
/** How the next `postMessage` calls end; default: accepted. */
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
/** The tab after the Slack message, and the result turn's status and reply. */
let following: readonly RemoteControlChatMessage[] | null;
let resultStatuses: HostedSlackTurnStatus[];
let resultReplyMessages: readonly RemoteControlChatMessage[] | null;
/** Watcher messages another row of the tab already claimed. */
let takenResults: Set<string>;
let followingReads: number;
let botTokenAnswer: () => Promise<{
  botToken: string;
  botUserId: string;
  scopes: string[];
} | null>;
let onReserveFinal: (() => void) | null;
/** CAN-8124: the agent-session status calls, apart from `posts`. */
let statusCalls: Array<Record<string, unknown>>;
let statusAnswers: SlackApiResult[];
/** Other rows of the same thread, for the status holder check. */
let otherRows: Array<Mutable<SlackReplyRow>>;
let holderFails: boolean;
/** CAN-9801: the ambient gate's answer, and the limits each call passed. */
let ambientGate: ChannelAmbientReservation;
let ambientCalls: ChannelAmbientLimits[];
/** CAN-9835: the thread's human messages, as the ingress notes them. */
let threadHumans: SlackThreadHumans;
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

function assistant(
  text: string,
  overrides: Partial<RemoteControlChatMessage> = {},
): RemoteControlChatMessage {
  return {
    messageId: `m-${Math.random()}`,
    chatId: 'slack-chat-1',
    role: 'assistant',
    status: 'complete',
    text,
    createdAtMs: START,
    ...overrides,
  };
}

const held = (token: string): boolean => row !== null && claimToken === token;

/** The memory store: the Prisma store's semantics on the fake clock. */
const store: SlackReplyStore = {
  load: async () =>
    row === null
      ? null
      : {
          ...row,
          finalKind: row.finalKind,
        },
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
    if (row === null || !held(token)) return { result: 'claim_lost' };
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
    if (row === null || !held(token)) return 'claim_lost';
    if (row.finalKind !== null) return 'already';
    if (slackHumanAnsweredAfter(threadHumans, row)) return 'superseded';
    if (ambientGate !== 'reserved') return ambientGate;
    row.finalKind = 'reply';
    row.finalReservedAt = now;
    return 'reserved';
  },
  restampFinal: async (_key, token, now) => {
    if (row === null || !held(token) || row.finalKind === null)
      return 'claim_lost';
    row.finalReservedAt = now;
    return 'ok';
  },
  confirmFinal: async (_key, token, ts, now, cardBase) => {
    if (row === null || !held(token) || row.finalKind === null)
      return 'claim_lost';
    row.finalPostedAt = now;
    row.finalMessageTs = ts;
    row.finalCardBase = cardBase ?? null;
    return 'ok';
  },
  clearFinal: async (_key, token, reservedAt) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.finalReservedAt?.getTime() !== reservedAt.getTime())
      return 'claim_lost';
    row.finalKind = null;
    row.finalReservedAt = null;
    return 'ok';
  },
  reserveApproval: async (_key, token, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.approvalReservedAt !== null) return 'already';
    row.approvalReservedAt = now;
    return 'reserved';
  },
  confirmApproval: async (_key, token, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.approvalPostedAt = now;
    return 'ok';
  },
  reservePendingMark: async (_key, token, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.pendingMarkedAt !== null) return 'already';
    row.pendingMarkedAt = now;
    return 'reserved';
  },
  clearApproval: async (_key, token) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.approvalReservedAt = null;
    return 'ok';
  },
  expectResult: async (_key, token, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.resultExpectedAt = now;
    return 'ok';
  },
  claimResultMessage: async (_key, token, messageId) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.resultMessageId !== null)
      return row.resultMessageId === messageId ? 'claimed' : 'taken';
    if (takenResults.has(messageId)) return 'taken';
    row.resultMessageId = messageId;
    return 'claimed';
  },
  reserveResult: async (_key, token, kind, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.resultKind !== null) return 'already';
    row.resultKind = kind;
    row.resultReservedAt = now;
    return 'reserved';
  },
  restampResult: async (_key, token, now) => {
    if (row === null || !held(token) || row.resultReservedAt === null)
      return 'claim_lost';
    row.resultReservedAt = now;
    return 'ok';
  },
  confirmResult: async (_key, token, ts, now) => {
    if (row === null || !held(token) || row.resultReservedAt === null)
      return 'claim_lost';
    row.resultPostedAt = now;
    row.resultMessageTs = ts;
    return 'ok';
  },
  clearResult: async (_key, token, reservedAt) => {
    if (row === null || !held(token)) return 'claim_lost';
    if (row.resultReservedAt?.getTime() !== reservedAt.getTime())
      return 'claim_lost';
    row.resultKind = null;
    row.resultReservedAt = null;
    return 'ok';
  },
  setSlackRetryAt: async (_key, token, at) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.slackRetryAt = at;
    return 'ok';
  },
  // The Prisma query's semantics over `row` and `otherRows`.
  hasOtherStatusHolder: async (key, thread, sentAfter) => {
    if (holderFails) throw new Error('database down');
    const candidates = row === null ? otherRows : [row, ...otherRows];
    return candidates.some(
      (other) =>
        other.teamId === key.teamId &&
        other.appId === key.appId &&
        other.channelId === thread.channelId &&
        other.threadTs === thread.threadTs &&
        other.eventId !== key.eventId &&
        (other.source === 'mention' || other.source === 'direct_message') &&
        other.replyCompletedAt === null &&
        other.approvalPostedAt === null &&
        other.sentAt.getTime() > sentAfter.getTime() &&
        !(
          other.finalKind === 'reply' &&
          other.finalPostedAt !== null &&
          (other.resultExpectedAt !== null || other.trackingState !== null)
        ),
    );
  },
  complete: async (_key, token, outcome, now, trackingEnd) => {
    if (row === null || !held(token) || row.replyCompletedAt !== null) {
      return 'claim_lost';
    }
    row.replyCompletedAt = now;
    row.replyOutcome = outcome;
    row.finalCardBase = null;
    if (row.trackingState !== null) {
      row.trackingState =
        trackingEnd ??
        (row.trackingState === 'active' ? 'stopped' : row.trackingState);
    }
    claimToken = null;
    claimedAt = null;
    return 'ok';
  },
  startTracking: async (_key, token, now) => {
    if (row === null || !held(token) || row.trackingState !== null)
      return 'claim_lost';
    row.trackingState = 'active';
    row.trackingStartedAt = now;
    row.trackingCheckedAt = now;
    return 'ok';
  },
  park: async (_key, token) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.trackingCheckedAt = new Date(clock);
    claimToken = null;
    claimedAt = null;
    return 'ok';
  },
  claimUpdate: async (_key, token, _row, messageId) => {
    if (row === null || !held(token)) return { result: 'claim_lost' };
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
    if (row === null || !held(token)) return 'claim_lost';
    const update = updates.find((candidate) => candidate.id === updateId);
    if (!anyState && row.trackingState !== 'active') return 'stopped';
    if (update === undefined || update.reservedAt !== null) return 'already';
    update.reservedAt = now;
    return 'reserved';
  },
  restampUpdate: async (_key, token, updateId, now) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    update.reservedAt = now;
    return 'ok';
  },
  confirmUpdate: async (_key, token, updateId, ts, now) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    if (update.postedAt === null) {
      update.postedAt = now;
      update.messageTs = ts;
      row.trackingPostCount += 1;
    }
    return 'ok';
  },
  clearUpdate: async (_key, token, updateId, reservedAt) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    if (
      update.postedAt === null &&
      update.reservedAt?.getTime() === reservedAt.getTime()
    )
      update.reservedAt = null;
    return 'ok';
  },
  setUpdateKind: async (_key, token, updateId, kind, statusKind) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    update.kind = kind;
    update.statusKind = statusKind;
    return 'ok';
  },
  markCardEdited: async (_key, token, updateId, now) => {
    if (row === null || !held(token)) return 'claim_lost';
    row.trackingCardEditedAt = now;
    const update = updates.find((candidate) => candidate.id === updateId);
    if (update !== undefined) update.cardEditedAt = now;
    return 'ok';
  },
  bumpUpdateAttempts: async (_key, token, updateId) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    update.attempts += 1;
    return update.attempts;
  },
  finishUpdate: async (_key, token, updateId, kind, now) => {
    const update = updates.find((candidate) => candidate.id === updateId);
    if (row === null || !held(token) || update === undefined)
      return 'claim_lost';
    update.kind ??= kind;
    update.completedAt ??= now;
    return 'ok';
  },
  loadUpdates: async () => updates.map((update) => ({ ...update })),
  nextTrackedBoundary: async () => trackedBoundary,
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
          ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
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
      if (match === undefined) return { found: false };
      // A plain post comes back with its text as sent and Slack's own block.
      if (match.blocks === undefined || match.blocks.length === 0) {
        return {
          found: true,
          ts: match.ts,
          text: match.text,
          blocks: [{ type: 'rich_text', block_id: 'b0', elements: [] }],
        };
      }
      // CAN-10211: as the live card showed, Slack returns a block message's
      // `text` fallback with its line breaks as spaces, and each block with
      // a `block_id`. Only the blocks keep what was posted.
      return {
        found: true,
        ts: match.ts,
        text: match.text.replace(/\n/g, ' '),
        blocks: match.blocks.map((block, index) => ({
          ...block,
          block_id: `b${index}`,
        })),
      };
    },
    updateMessage: async (_token, message) => {
      posts.push({ method: 'updateMessage', args: { ...message } });
      const match = thread.find((entry) => entry.ts === message.ts);
      if (match === undefined) return { ok: false, error: 'message_not_found' };
      match.text = message.text;
      // `chat.update` keeps the old blocks unless it sends new ones.
      if (message.blocks !== undefined) match.blocks = message.blocks;
      return { ok: true, body: { ts: message.ts } };
    },
    setAgentSessionStatus: async (_token, target) => {
      statusCalls.push({ ...target });
      return statusAnswers.shift() ?? { ok: true, body: {} };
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
  copy: { product: PRODUCT, origin: ORIGIN },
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
          return turn.statuses.length > 1
            ? (turn.statuses.shift() ?? { state: 'running' })
            : (turn.statuses[0] ?? { state: 'running' });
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
      readFollowing: async () => {
        followingReads += 1;
        return following;
      },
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

const finalPosts = () =>
  posts.filter(
    (post) =>
      post.method === 'postMessage' && metadataKey(post.args) === FINAL_KEY,
  );
const resultPosts = () =>
  posts.filter(
    (post) =>
      post.method === 'postMessage' && metadataKey(post.args) === RESULT_KEY,
  );
const approvalPosts = () =>
  posts.filter(
    (post) =>
      post.method === 'postMessage' && metadataKey(post.args) === APPROVAL_KEY,
  );
const reads = () => posts.filter((post) => post.method === 'read');
const rawTextOf = (post: Post | undefined): string =>
  typeof post?.args.text === 'string' ? post.args.text : '';
/**
 * The post's body: what follows the attribution line. CAN-9800: every post
 * of the default owner starts with the line, so a post without it fails.
 */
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
  followingReads = 0;
  botTokenAnswer = async () => ({
    botToken: BOT_TOKEN,
    botUserId: BOT,
    scopes: [],
  });
  onReserveFinal = null;
  statusCalls = [];
  statusAnswers = [];
  otherRows = [];
  holderFails = false;
  ambientGate = 'reserved';
  ambientCalls = [];
  threadHumans = SLACK_NO_THREAD_HUMANS;
  resolveInputs = [];
  updates = [];
  trackedBoundary = null;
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
  ownerImageAnswer = OWNER_IMAGE;
  ownerImageReads = [];
  attribution = createSlackAttributionResolver({
    userInfo: async (token, user) => {
      userInfoCalls.push({ token, user });
      return userInfoAnswer();
    },
    ownerImage: async (userId) => {
      ownerImageReads.push(userId);
      return ownerImageAnswer;
    },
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
  // Hygiene: the session is released exactly as often as it was opened OK.
  expect(releases).toBeLessThanOrEqual(opens);
  // Data rules: no text, tokens, or Slack user or channel IDs in a log line.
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

describe('the reply', () => {
  it("posts the final answer once, without the sender's mention, then removes 👀 and releases the status", async () => {
    completed(assistant(`Here is **${SECRET_TEXT}**.`));
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(textOf(finalPosts()[0])).toBe(`Here is *${SECRET_TEXT}*.`);
    expect(finalPosts()[0]?.args.threadTs).toBe('1700000000.000100');
    expect(outcome()).toBe('replied');
    expect(row?.finalMessageTs).not.toBeNull();
    // CAN-8124: no ✅; the reply is the signal.
    const swaps = posts.filter((post) => post.method.endsWith('Reaction'));
    expect(swaps.map((post) => [post.method, post.args.name])).toEqual([
      ['removeReaction', 'eyes'],
    ]);
    expect(swaps[0]?.args.timestamp).toBe('1700000000.000200');
    expect(statusCalls).toEqual([
      { channel: CHANNEL, threadTs: '1700000000.000100', status: 'active' },
    ]);
    expect(releases).toBe(1);
    // A completed row acks every later copy with no Slack call.
    posts = [];
    statusCalls = [];
    expect(await deliver()).toBe('ack');
    expect(posts).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("turns an owner token a later turn copied from an ambient turn into the sender's mention, never posting it literally (CAN-9801)", async () => {
    completed(assistant(`Done, as ${SLACK_OWNER_MENTION_TOKEN} asked.`));
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(`Done, as <@${SENDER}> asked.`);
  });

  it('reads the answer from a tab the desktop auto-closed', async () => {
    statuses = [
      { state: 'running' },
      { state: 'completed', worktreeId: 'e', closed: true },
    ];
    replyMessages = [assistant('done')];
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(`done`);
  });

  it('posts only the final answer: narration, empty and cancelled messages are left out', async () => {
    completed(
      assistant('Let me check the narration first.'),
      assistant('   '),
      assistant('The answer.'),
      assistant('narration that was cancelled', { status: 'cancelled' }),
      assistant(''),
    );
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(`The answer.`);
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
        `The Orchestrator stopped before it replied. Check ${PRODUCT} on your computer.`,
      );
      expect(posts.some((post) => post.method === 'addReaction')).toBe(false);
    }
  });

  it('posts turn_stopped for a completed turn with nothing to show', async () => {
    completed(assistant(''));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('turn_stopped');
  });
});

describe('the task handoff', () => {
  const taskCall = (
    result: unknown,
    input: unknown = {
      action: {
        type: 'projects.create_task',
        title: 'Fix <the> bug',
        projectId: 'p',
      },
    },
  ): RemoteControlChatMessage =>
    assistant('', {
      parts: [
        {
          kind: 'tool_use',
          data: {
            toolUseId: 't1',
            toolName: DISPATCH_TOOL,
            input: JSON.stringify(input),
            result,
          },
        },
      ],
    });
  const ok = {
    output: JSON.stringify({
      ok: true,
      result: {
        address: { projectId: 'p', taskId: 't', chatId: 'c' },
        taskCreated: true,
      },
    }),
    isError: false,
  };

  it('appends the note to the answer', async () => {
    completed(taskCall(ok), assistant('Started it.'));
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(
      `Started it.\n\nStarted a task in ${PRODUCT} on your computer: *Fix &lt;the&gt; bug*`,
    );
  });

  it('posts the note alone when there is no answer', async () => {
    completed(taskCall(ok));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
    expect(textOf(finalPosts()[0])).toContain('Started a task');
  });

  it('adds nothing for a failed, truncated or foreign call', async () => {
    for (const message of [
      taskCall({ ...ok, isError: true }),
      taskCall({ output: '{"ok":true,"result":{"taskCreated":false}}' }),
      taskCall(ok, '{"action":{"type":"projects.create_ta'),
      taskCall(ok, { action: { type: 'projects.create_task_chat' } }),
    ]) {
      row = rowFixture();
      posts = [];
      completed(message, assistant('Answer.'));
      expect(await deliver()).toBe('ack');
      expect(textOf(finalPosts()[0])).toBe(`Answer.`);
    }
  });

  it('posts the note alone for a follow-up answered with the marker, also on redelivery', async () => {
    if (row !== null) row.source = 'follow_up';
    completed(taskCall(ok), assistant(SLACK_NO_REPLY_MARKER));
    postAnswers = ['unknown_accepted'];
    expect(await deliver()).toBe('nack');
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(reads()).toHaveLength(1);
    expect(textOf(finalPosts()[0])).not.toContain(SLACK_NO_REPLY_MARKER);
    expect(textOf(finalPosts()[0])).toContain('Started a task');
    expect(outcome()).toBe('replied');
  });

  it('reads an unpaired tool_result by its toolUseId', async () => {
    completed(
      taskCall(undefined),
      assistant('', {
        parts: [{ kind: 'tool_result', data: { toolUseId: 't1', ...ok } }],
      }),
      assistant('Done.'),
    );
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toContain('*Fix &lt;the&gt; bug*');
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

  it('a redelivery before the completion write ends the same way', async () => {
    if (row !== null) row.source = 'follow_up';
    completed(assistant(SLACK_NO_REPLY_MARKER));
    expect(await deliver()).toBe('ack');
    if (row !== null) {
      row.replyCompletedAt = null;
      row.replyOutcome = null;
    }
    posts = [];
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(posts.filter((post) => post.method === 'postMessage')).toEqual([]);
    expect(outcome()).toBe('no_reply_needed');
  });

  it('a mention answered with the marker posts it as text', async () => {
    completed(assistant(SLACK_NO_REPLY_MARKER));
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBe('replied');
  });

  it('a follow-up with an ordinary answer, or the marker inside one, posts and extends the window', async () => {
    for (const answer of [
      'Yes, that is the branch.',
      `Sure. ${SLACK_NO_REPLY_MARKER}`,
    ]) {
      row = rowFixture();
      row.source = 'follow_up';
      posts = [];
      completed(assistant(answer));
      expect(await deliver()).toBe('ack');
      expect(finalPosts()).toHaveLength(1);
      expect(reactionCalls()).toEqual([['removeReaction', 'eyes']]);
      // A follow-up row never touches the status.
      expect(statusCalls).toEqual([]);
      expect(outcome()).toBe('replied');
      expect(row?.finalPostedAt).not.toBeNull();
    }
  });

  it("adds 👀 once when a follow-up's running turn decides to reply, never again on redelivery, and removes it when the reply posts (CAN-9846)", async () => {
    if (row !== null) row.source = 'follow_up';
    // Undecided at first: no 👀 while the turn may still stay silent.
    statuses = [{ state: 'running' }, { state: 'running', replying: true }];
    expect(await deliver()).toBe('nack');
    expect(reactionCalls()).toEqual([['addReaction', 'eyes']]);
    expect(row?.pendingMarkedAt).not.toBeNull();
    // A redelivery still reading `replying` adds nothing.
    statuses = [{ state: 'running', replying: true }];
    expect(await deliver({ attempt: 2 })).toBe('nack');
    expect(reactionCalls()).toEqual([['addReaction', 'eyes']]);
    completed(assistant('Here is the dark variant.'));
    expect(await deliver({ attempt: 3 })).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(reactionCalls()).toEqual([
      ['addReaction', 'eyes'],
      ['removeReaction', 'eyes'],
    ]);
    // A follow-up row never touches the status.
    expect(statusCalls).toEqual([]);
    expect(outcome()).toBe('replied');
  });

  it('never adds 👀 when the reply comes before the status says so, or once a reply is reserved (CAN-9846)', async () => {
    if (row !== null) row.source = 'follow_up';
    statuses = [
      {
        state: 'completed',
        worktreeId: 'slack-entry',
        closed: true,
        replying: true,
      },
    ];
    replyMessages = [assistant('Quick answer.')];
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(reactionCalls()).toEqual([['removeReaction', 'eyes']]);
    expect(row?.pendingMarkedAt).toBeNull();

    // A reply reserved by an earlier copy: the reply is already the signal.
    row = rowFixture();
    row.source = 'follow_up';
    posts = [];
    reserveAs('reply', clock - SLACK_REPLY_READBACK_FLOOR_MS);
    readAnswers = [{ found: false }];
    statuses = [{ state: 'running', replying: true }];
    expect(await deliver()).toBe('nack');
    expect(reactionCalls()).toEqual([]);
    expect(row?.pendingMarkedAt).toBeNull();
  });

  it("removes a decided follow-up's 👀 when its turn fails or runs out of time (CAN-9846)", async () => {
    for (const end of ['failed', 'deadline'] as const) {
      row = rowFixture();
      row.source = 'follow_up';
      posts = [];
      statuses = [{ state: 'running', replying: true }];
      expect(await deliver()).toBe('nack');
      expect(reactionCalls()).toEqual([['addReaction', 'eyes']]);
      if (end === 'failed') {
        statuses = [{ state: 'failed', worktreeId: 'slack-entry' }];
        expect(await deliver({ attempt: 2 })).toBe('ack');
        expect(outcome()).toBe('turn_stopped');
      } else {
        expect(await deliver({ attempt: SLACK_REPLY_ATTEMPT_CUTOFF })).toBe(
          'ack',
        );
        expect(outcome()).toBe('deadline');
      }
      expect(reactionCalls()).toEqual([
        ['addReaction', 'eyes'],
        ['removeReaction', 'eyes'],
      ]);
    }
  });

  it('never adds 👀 from the status for a mention or an ambient row (CAN-9846)', async () => {
    for (const source of ['mention', 'ambient'] as const) {
      row = rowFixture();
      row.source = source;
      posts = [];
      statuses = [{ state: 'running', replying: true }];
      expect(await deliver()).toBe('nack');
      expect(reactionCalls()).toEqual([]);
      expect(row?.pendingMarkedAt).toBeNull();
    }
  });

  it('matches only the whole marker, and reads an unknown source as a mention', () => {
    expect(isSlackNoReplyAnswer(SLACK_NO_REPLY_MARKER)).toBe(true);
    expect(isSlackNoReplyAnswer(` \`${SLACK_NO_REPLY_MARKER}\` `)).toBe(true);
    expect(isSlackNoReplyAnswer(`\`\`${SLACK_NO_REPLY_MARKER}\`\``)).toBe(
      false,
    );
    expect(isSlackNoReplyAnswer(`${SLACK_NO_REPLY_MARKER}.`)).toBe(false);
    expect(slackDispatchSourceOf('follow_up')).toBe('follow_up');
    expect(slackDispatchSourceOf('mention')).toBe('mention');
    expect(slackDispatchSourceOf('reaction')).toBe('mention');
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
    // A token the answer echoes again never pings the owner twice.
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

  it("never lets the poster's own follow-ups silence it, while anyone else's reply, the owner's too, does; several follow-ups still get one reply (CAN-9835)", async () => {
    const OTHER = 'U0OTHER01';
    const ROOT = rowFixture().messageTs;
    const after = (n: number): string => `1700000000.00030${n}`;
    // "@owner is staging down?" (the row's message, noted when its thread
    // opened), then the thread's replies in arrival order.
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
      // A redelivery, or the poster writing again, never adds a second post.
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

  it('posts nothing for the marker, an empty turn, or a turn that failed, stopped or waits on the owner', async () => {
    const cases: [() => void, string][] = [
      [() => completed(assistant(SLACK_NO_REPLY_MARKER)), 'no_reply_needed'],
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

  it('a row past its deadline ends without a deadline status', async () => {
    clock = START + SLACK_REPLY_DEADLINE_MS + 1;
    expect(await deliver()).toBe('ack');
    nothingTouched();
    expect(outcome()).toBe('expired');
  });
});

describe('results after an acknowledgment', () => {
  const watchedTask = (
    receipt: Record<string, unknown> = {
      address: { projectId: 'p', taskId: 't', chatId: 'c' },
      taskCreated: true,
      chatCreated: true,
      input: {
        disposition: 'started',
        messageId: 'm',
        watcherReceipts: [{ watcherId: 'w', disposition: 'created' }],
      },
    },
    action: Record<string, unknown> = {
      type: 'projects.create_task',
      title: 'Improve the settings container',
      projectId: 'p',
      initialMessage: 'Go',
      watchers: [{}],
    },
    isError = false,
  ): RemoteControlChatMessage =>
    assistant('', {
      parts: [
        {
          kind: 'tool_use',
          data: {
            toolUseId: 't1',
            toolName: DISPATCH_TOOL,
            input: JSON.stringify({ action }),
            result: {
              output: JSON.stringify({ ok: true, result: receipt }),
              isError,
            },
          },
        },
      ],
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
  const reactionCalls = () =>
    posts
      .filter((post) => post.method.endsWith('Reaction'))
      .map((post) => [post.method, post.args.name]);
  /** A row whose acknowledgment Slack already confirmed. */
  const acknowledged = (): void => {
    if (row === null) throw new Error('no row');
    row.finalKind = 'reply';
    row.finalReservedAt = new Date(START);
    row.finalPostedAt = new Date(START);
    row.resultExpectedAt = new Date(START);
    statuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
  };

  it('releases the status once the acknowledgment is confirmed, not on result polls', async () => {
    completed(watchedTask(), assistant('On it.'));
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(1);
    expect(statusCalls).toEqual([
      { channel: CHANNEL, threadTs: '1700000000.000100', status: 'active' },
    ]);
    clock += 90_000;
    expect(await deliver({ attempt: 2 })).toBe('nack');
    clock += 10_000;
    expect(await deliver({ attempt: 3 })).toBe('nack');
    expect(statusCalls).toHaveLength(1);
  });

  it('releases the status when a confirmed acknowledgment is read back', async () => {
    completed(watchedTask(), assistant('On it.'));
    postAnswers = ['unknown_accepted'];
    expect(await deliver()).toBe('nack');
    expect(statusCalls).toEqual([]);
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    if (row !== null) row.resultExpectedAt = new Date(START);
    expect(await deliver({ attempt: 2 })).toBe('nack');
    expect(row?.finalPostedAt).not.toBeNull();
    expect(statusCalls).toHaveLength(1);
  });

  it('posts the acknowledgment, keeps 👀, then posts the watcher turn result once and removes 👀', async () => {
    completed(
      watchedTask(),
      assistant(`On it: ${SECRET_TEXT}. I'll post the result here.`),
    );
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(1);
    expect(textOf(finalPosts()[0])).toContain("I'll post the result here.");
    expect(textOf(finalPosts()[0])).toContain(
      'Started a task in Unstoppable Code on your computer: *Improve the settings container*',
    );
    expect(row?.resultExpectedAt).not.toBeNull();
    expect(row?.replyCompletedAt).toBeNull();
    expect(reactionCalls()).toEqual([]);

    // No watcher turn yet: one attempt polls the tab through its wait
    // window, nothing posts, and the row stays open.
    clock += 90_000;
    const readsBefore = followingReads;
    expect(await deliver({ attempt: 2 })).toBe('nack');
    expect(resultPosts()).toEqual([]);
    expect(followingReads - readsBefore).toBeGreaterThan(1);
    expect(opens).toBe(2);

    // The person's own message is skipped; the watcher's turn answers.
    following = [
      assistant('ack'),
      prompt('thanks-1'),
      assistant('You are welcome.'),
      fired('w-1'),
    ];
    resultStatuses = [
      { state: 'running', worktreeId: 'slack-entry' },
      { state: 'completed', worktreeId: 'slack-entry' },
    ];
    resultReplyMessages = [assistant('Done: the container is tidier.')];
    clock += 90_000;
    expect(await deliver({ attempt: 3 })).toBe('ack');
    expect(row?.resultMessageId).toBe('w-1');
    expect(resultPosts()).toHaveLength(1);
    expect(textOf(resultPosts()[0])).toBe(`Done: the container is tidier.`);
    expect(resultPosts()[0]?.args.threadTs).toBe('1700000000.000100');
    expect(row?.resultMessageTs).not.toBeNull();
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBe('result');
    expect(reactionCalls()).toEqual([['removeReaction', 'eyes']]);
    posts = [];
    expect(await deliver({ attempt: 4 })).toBe('ack');
    expect(posts).toEqual([]);
  });

  it('finishes at the reply when no watcher was armed or its call failed', async () => {
    for (const message of [
      watchedTask({ taskCreated: true, input: { watcherReceipts: [] } }),
      watchedTask(undefined, undefined, true),
      watchedTask({ taskCreated: true }),
    ]) {
      row = rowFixture();
      posts = [];
      completed(message, assistant('Started it.'));
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('replied');
      expect(row?.resultExpectedAt).toBeNull();
    }
  });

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

  it('posts turn_stopped once for a result turn that failed', async () => {
    acknowledged();
    following = [fired('w-1')];
    resultStatuses = [{ state: 'failed', worktreeId: 'slack-entry' }];
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('result_turn_stopped');
    expect(textOf(resultPosts()[0])).toContain('stopped before it replied');
    expect(reactionCalls()).toEqual([]);
  });

  it('posts the deadline status in the result slot when no result came within 2 h', async () => {
    acknowledged();
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('result_deadline');
    expect(textOf(resultPosts()[0])).toBe(
      `Still running. Check ${PRODUCT} on your computer for the reply.`,
    );
    expect(opens).toBe(0);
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

  it('re-posts once a result send Slack never got', async () => {
    acknowledged();
    following = [fired('w-1')];
    resultStatuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    resultReplyMessages = [assistant('Done.')];
    postAnswers = ['unknown_dropped'];
    expect(await deliver()).toBe('nack');
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(resultPosts()).toHaveLength(2);
    expect(thread.filter((message) => message.key === RESULT_KEY)).toHaveLength(
      1,
    );
  });

  it('finishes a confirmed status with its own kind after a crash: no ✅', async () => {
    acknowledged();
    if (row === null) throw new Error('no row');
    row.resultKind = 'deadline';
    row.resultReservedAt = new Date(START);
    row.resultPostedAt = new Date(START);
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('result_deadline');
    expect(posts).toEqual([]);
    expect(opens).toBe(0);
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

  it('re-posts a carried status with the same text and key', async () => {
    acknowledged();
    if (row === null) throw new Error('no row');
    row.resultKind = 'turn_stopped';
    row.resultReservedAt = new Date(START + 60_000);
    clock = START + 60_000 + SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('result_turn_stopped');
    expect(textOf(resultPosts()[0])).toContain('stopped before it replied');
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

  it('detects a watcher only from a successful project or bot send receipt that created it', () => {
    const tools = new Set([DISPATCH_TOOL]);
    const send = (disposition: string): RemoteControlChatMessage =>
      watchedTask(
        { watcherReceipts: [{ watcherId: 'w', disposition }] },
        { type: 'projects.send_message', text: 'Go' },
      );
    expect(findArmedResultWatcher([send('created')], tools)).toBe(true);
    // An earlier send already holds a deduplicated watcher's result.
    expect(findArmedResultWatcher([send('deduplicated')], tools)).toBe(false);
    expect(findArmedResultWatcher([watchedTask()], tools)).toBe(true);
    expect(findArmedResultWatcher([watchedTask()], new Set(['Other']))).toBe(
      false,
    );
    expect(
      findArmedResultWatcher(
        [
          watchedTask(undefined, {
            type: 'pipeline.run',
            watchers: [{}],
          }),
        ],
        tools,
      ),
    ).toBe(false);
  });
});

describe('work tracking', () => {
  const CODEX_DISPATCH_TOOL = 'uc_app_advisor_dispatch_action';
  const receipt = {
    address: { projectId: 'p', taskId: 't', chatId: 'c' },
    taskCreated: true,
    chatCreated: true,
    watcherReceipts: [{ watcherId: 'w', disposition: 'created' }],
  };
  const action = {
    type: 'projects.create_task',
    title: 'Fix the upgrade gate',
    projectId: 'p',
    initialMessage: 'Go',
    watchers: [{}],
  };
  /** Codex persists its tool calls as `system` rows. */
  const codexHandoff = (): RemoteControlChatMessage[] => [
    {
      messageId: 'sys-1',
      chatId: 'slack-chat-1',
      role: 'system',
      status: 'complete',
      text: '',
      createdAtMs: START,
      parts: [
        {
          kind: 'tool_use',
          data: {
            toolUseId: 'call-1',
            toolName: CODEX_DISPATCH_TOOL,
            input: JSON.stringify({ action }),
          },
        },
        {
          kind: 'tool_result',
          data: {
            toolUseId: 'call-1',
            toolName: CODEX_DISPATCH_TOOL,
            output: JSON.stringify({ ok: true, result: receipt }),
            isError: false,
          },
        },
      ],
    },
  ];
  const fired = (messageId: string): RemoteControlChatMessage => ({
    messageId,
    chatId: 'slack-chat-1',
    role: 'user',
    status: 'complete',
    text: 'prompt',
    createdAtMs: START,
    watcherFired: { kind: 'Chat finished' },
  });
  const armedStatus = (pending = true): HostedSlackTurnStatus => ({
    state: 'completed',
    worktreeId: 'slack-entry',
    watchers: { armedThisTurn: true, pending },
  });
  const updateTurn = (
    messageId: string,
    text: string,
    pending: boolean | undefined = true,
    state: 'completed' | 'failed' = 'completed',
  ): void => {
    updateTurns.set(messageId, {
      statuses: [
        {
          state,
          worktreeId: 'slack-entry',
          ...(pending === undefined
            ? {}
            : { watchers: { armedThisTurn: false, pending } }),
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

  /** A delivered acknowledgment that started tracking. */
  async function trackedCard(): Promise<void> {
    trackingEnabled = true;
    statuses = [armedStatus()];
    replyMessages = [...codexHandoff(), assistant('On it. Updates here.')];
    expect(await deliver()).toBe('ack');
    expect(row?.trackingState).toBe('active');
  }

  it('reads a Codex handoff from system rows: armed, with the task note', async () => {
    completed(...codexHandoff(), assistant('On it.'));
    if (row === null) throw new Error('no row');
    expect(
      findArmedResultWatcher(codexHandoff(), new Set([CODEX_DISPATCH_TOOL])),
    ).toBe(true);
    const codexDeps = {
      ...deps(),
      dispatchActionToolNames: new Set([CODEX_DISPATCH_TOOL]),
    };
    expect(
      await handleSlackReplyJob(
        JOB,
        { deliveryAttempt: 1, signal: new AbortController().signal },
        codexDeps,
      ),
    ).toBe('nack');
    // Before the fix this completed `replied` and the result was never posted.
    expect(row.replyCompletedAt).toBeNull();
    expect(row.resultExpectedAt).not.toBeNull();
    expect(textOf(finalPosts()[0])).toContain('*Fix the upgrade gate*');
  });

  it("CAN-9800: the card and its edits keep the owner's line, never doubled", async () => {
    await trackedCard();
    following = [assistant('ack'), fired('w-1'), fired('w-2')];
    updateTurn('w-1', '[[status]] PR opened');
    updateTurn('w-2', '[[status]] CI is green');
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    clock += SLACK_TRACKING_CARD_EDIT_FLOOR_MS;
    expect(await deliver({ attempt: 3 })).toBe('ack');
    const cardEdits = edits();
    expect(cardEdits.length).toBeGreaterThan(0);
    for (const edit of cardEdits) {
      const text = rawTextOf(edit);
      expect(text.startsWith(`${LINE}\n\nOn it. Updates here.`)).toBe(true);
      expect(text.split(LINE)).toHaveLength(2);
      const blocks = blocksOf(edit);
      if (!Array.isArray(blocks)) throw new Error('an edit without blocks');
      expect(blocks[0]).toEqual({
        type: 'context',
        elements: [
          {
            type: 'image',
            image_url: OWNER_IMAGE,
            alt_text: 'Profile picture',
          },
          { type: 'mrkdwn', text: LINE, verbatim: true },
        ],
      });
      expect(JSON.stringify(blocks.slice(1))).not.toContain(LINE);
    }
    expect(card()?.text).toContain('*Status:* CI is green');
    expect(card()?.text.split(LINE)).toHaveLength(2);
  });

  /**
   * A tracked card with `ack` as its base, then three status edits through
   * the read-back: the row has no stored base (CAN-10212), as a card posted
   * before it has, so each edit rebuilds the card from what Slack returns.
   */
  async function editThreeTimes(ack: string): Promise<string> {
    trackingEnabled = true;
    statuses = [armedStatus()];
    replyMessages = [...codexHandoff(), assistant(ack)];
    expect(await deliver()).toBe('ack');
    expect(row?.trackingState).toBe('active');
    if (row === null) throw new Error('no row');
    row.finalCardBase = null;
    const base = textOf(finalPosts()[0]);
    const fires: RemoteControlChatMessage[] = [];
    for (const step of [1, 2, 3]) {
      fires.push(fired(`w-${step}`));
      following = [assistant('ack'), ...fires];
      updateTurn(`w-${step}`, `[[status]] Step ${step}`);
      clock += SLACK_TRACKING_CARD_EDIT_FLOOR_MS + 60_000;
      expect(await deliver({ attempt: step + 1 })).toBe('ack');
    }
    expect(edits()).toHaveLength(3);
    expect(posts.filter((post) => post.method === 'read')).toHaveLength(3);
    return base;
  }

  it('CAN-10211: three edits keep one line, the base as posted and only the latest status', async () => {
    const base = await editThreeTimes('On it.\n\nUpdates here.');
    expect(base).toBe('On it.\n\nUpdates here.');
    const body = `${base}\n\n*Status:* Step 3`;
    expect(card()?.text).toBe(`${LINE}\n\n${body}`);
    expect(card()?.blocks).toEqual([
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
      { type: 'section', text: { type: 'mrkdwn', text: body, verbatim: true } },
    ]);
  });

  it('CAN-10211: a base cut into two sections inside a code block comes back whole', async () => {
    const code = Array.from(
      { length: 160 },
      (_, index) => `const value${index} = ${index};`,
    ).join('\n');
    const base = await editThreeTimes(`On it.\n\n\`\`\`\n${code}\n\`\`\``);
    expect(base.length).toBeGreaterThan(3_000);
    const posted = blocksOf(edits()[2]);
    if (!Array.isArray(posted)) throw new Error('an edit without blocks');
    // The cut closed the code block and opened it again.
    expect(posted).toHaveLength(3);
    expect(card()?.text).toBe(`${LINE}\n\n${base}\n\n*Status:* Step 3`);
  });

  /**
   * CAN-10212: the thread-read budget the agent's `slack_thread.read` claims,
   * as `replies-budget.ts`'s SQL keeps it on the fake clock: one window per
   * workspace and app, taken only when free, and a note pushes it to
   * `max(now + max(60 s, Retry-After))` without shortening it.
   */
  function clockBudget(): SlackRepliesBudget {
    let availableAt: number | null = null;
    return {
      claim: async () => {
        if (availableAt === null || availableAt <= clock) {
          availableAt = clock + SLACK_REPLIES_BUDGET_WINDOW_MS;
          return { kind: 'claimed' };
        }
        return {
          kind: 'rate_limited',
          retryAfterSeconds: remainingSeconds(availableAt - clock),
        };
      },
      note: async (_teamId, _appId, retryAfterMs) => {
        availableAt = Math.max(
          availableAt ?? clock,
          clock + noteWindowSeconds(retryAfterMs) * 1000,
        );
      },
    };
  }

  /** A delivery wired as `reply-composition.ts` wires production: every read-back is noted. */
  function deliverNoted(
    budget: SlackRepliesBudget,
    attempt: number,
  ): Promise<'ack' | 'nack'> {
    const notes = createSlackRepliesNoteBinding(budget);
    const base = deps();
    return handleSlackReplyJob(
      JOB,
      { deliveryAttempt: attempt, signal: new AbortController().signal },
      {
        ...base,
        botToken: async (teamId, appId) => {
          const token = await base.botToken(teamId, appId);
          if (token !== null) notes.remember(token.botToken, teamId, appId);
          return token;
        },
        slack: {
          ...base.slack,
          findKeyedBotMessage: async (token, target) => {
            const found = await base.slack.findKeyedBotMessage(token, target);
            await notes.after(token, found);
            return found;
          },
        },
      },
    );
  }

  it("CAN-10212: card edits rebuild the card from its posted base and never read the thread, so the agent's next thread read gets the budget; a second read stays limited", async () => {
    const budget = clockBudget();
    await trackedCard();
    const posted = card();
    if (posted === undefined) throw new Error('no card');
    const base = slackPostedBody(posted.text, posted.blocks);
    const bodyOfCard = (): string => {
      const current = card();
      if (current === undefined) throw new Error('no card');
      return slackPostedBody(current.text, current.blocks);
    };
    following = [assistant('ack'), fired('w-1'), fired('w-2')];
    updateTurn('w-1', '[[status]] PR opened');
    updateTurn('w-2', '[[status]] CI is green');
    clock += 60_000;
    expect(await deliverNoted(budget, 2)).toBe('ack');
    clock += SLACK_TRACKING_CARD_EDIT_FLOOR_MS;
    expect(await deliverNoted(budget, 3)).toBe('ack');
    expect(edits()).toHaveLength(2);
    // The second edit replaces the first status: the base and one line.
    expect(bodyOfCard()).toBe(`${base}\n\n*Status:* CI is green`);

    // A newer request in the tab ends it with a card line, still unread.
    trackedBoundary = 'slack-msg-2';
    following = [
      ...following,
      {
        messageId: 'slack-msg-2',
        chatId: 'slack-chat-1',
        role: 'user',
        status: 'complete',
        text: 'next',
        createdAtMs: START,
      },
    ];
    clock += 1_000;
    expect(await deliverNoted(budget, 4)).toBe('ack');
    expect(outcome()).toBe('tracking_superseded');
    expect(edits()).toHaveLength(3);
    expect(bodyOfCard().startsWith(`${base}\n\n*Status:* `)).toBe(true);
    expect(bodyOfCard().split('*Status:*')).toHaveLength(2);

    expect(posts.filter((post) => post.method === 'read')).toEqual([]);
    // The agent's first read in its turn, right after: claimed.
    expect(await budget.claim(KEY.teamId, KEY.appId)).toEqual({
      kind: 'claimed',
    });
    // A second agent read inside the minute is still limited.
    expect(await budget.claim(KEY.teamId, KEY.appId)).toEqual({
      kind: 'rate_limited',
      retryAfterSeconds: 60,
    });
  });

  it('CAN-10212: a card with no stored base (posted before it, or confirmed by read-back) still edits through the read-back, which spends the budget', async () => {
    const budget = clockBudget();
    await trackedCard();
    if (row === null) throw new Error('no row');
    row.finalCardBase = null;
    following = [assistant('ack'), fired('w-1')];
    updateTurn('w-1', '[[status]] PR opened');
    clock += 60_000;
    expect(await deliverNoted(budget, 2)).toBe('ack');
    expect(posts.filter((post) => post.method === 'read')).toHaveLength(1);
    expect(card()?.text).toContain('*Status:* PR opened');
    expect(await budget.claim(KEY.teamId, KEY.appId)).toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('arms through the desktop fact when the tool input was cut, and the card still posts', async () => {
    trackingEnabled = true;
    statuses = [armedStatus()];
    replyMessages = [assistant('On it.')];
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
    expect(row?.trackingState).toBe('active');
    // A tracked row never writes the legacy result slot.
    expect(row?.resultExpectedAt).toBeNull();
    expect(row?.replyCompletedAt).toBeNull();
  });

  it('keeps the legacy path for an older desktop and for a worker without the waker', async () => {
    for (const [enabled, withWatchers] of [
      [true, false],
      [false, true],
    ] as const) {
      row = rowFixture();
      posts = [];
      thread = [];
      trackingEnabled = enabled;
      statuses = [
        withWatchers
          ? armedStatus()
          : { state: 'completed', worktreeId: 'slack-entry' },
      ];
      replyMessages = [...codexHandoff(), assistant('On it.')];
      expect(
        await handleSlackReplyJob(
          JOB,
          { deliveryAttempt: 1, signal: new AbortController().signal },
          {
            ...deps(),
            dispatchActionToolNames: new Set([CODEX_DISPATCH_TOOL]),
          },
        ),
      ).toBe('nack');
      expect(row?.trackingState).toBeNull();
      expect(row?.resultExpectedAt).not.toBeNull();
    }
  });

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

  it('stops progress posts at 5 and still lands the final post as the sixth', async () => {
    await trackedCard();
    const ids = ['w-1', 'w-2', 'w-3', 'w-4', 'w-5', 'w-6', 'w-7'];
    following = ids.map((id) => fired(id));
    for (const id of ids.slice(0, 6)) updateTurn(id, `Progress ${id}`);
    updateTurn('w-7', '[[status:done]] Merged\n\nAll done.', false);
    for (
      let attempt = 2;
      attempt < 12 && row?.replyCompletedAt === null;
      attempt += 1
    ) {
      clock += 60_000;
      await deliver({ attempt });
    }
    expect(updatePosts().map((post) => textOf(post))).toEqual([
      'Progress w-1',
      'Progress w-2',
      'Progress w-3',
      'Progress w-4',
      'Progress w-5',
      `All done.`,
    ]);
    expect(row?.trackingPostCount).toBe(6);
    expect(outcome()).toBe('tracking_done');
  });

  it('mentions on the change into blocked only, and never in a DM', async () => {
    await trackedCard();
    following = [fired('w-1'), fired('w-2')];
    updateTurn('w-1', '[[status:blocked]] Needs your review');
    updateTurn('w-2', '[[status:blocked]] Still needs your review');
    clock += 3 * 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts().map((post) => textOf(post))).toEqual([
      `<@${SENDER}> Needs your review`,
      'Still needs your review',
    ]);

    // A DM row's posts never mention.
    row = { ...rowFixture(), source: 'direct_message' };
    posts = [];
    thread = [];
    updates = [];
    await trackedCard();
    following = [fired('w-1')];
    updateTurn('w-1', '[[status:done]] Merged', false);
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts().map((post) => textOf(post))).toEqual(['Merged']);
  });

  it('ends when nothing is pending and nothing is queued, but not on an unclaimed candidate or unknown facts', async () => {
    await trackedCard();
    // Unknown facts park.
    statuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(row?.trackingState).toBe('active');
    // Nothing pending, but an unclaimed candidate: it is processed first.
    statuses = [armedStatus(false)];
    following = [fired('w-1')];
    updateTurn('w-1', 'Plain result.', true);
    clock += 60_000;
    expect(await deliver({ attempt: 3 })).toBe('ack');
    expect(row?.trackingState).toBe('active');
    // Nothing pending and nothing left: done, with the last card line.
    updateTurns.clear();
    following = [fired('w-1')];
    clock += 60_000;
    expect(await deliver({ attempt: 4 })).toBe('ack');
    expect(row?.trackingState).toBe('done');
    expect(card()?.text).toContain('No longer following this work.');
  });

  it('a plain final result that ends tracking posts once, unmentioned', async () => {
    await trackedCard();
    following = [fired('w-1')];
    updateTurn('w-1', `Done: ${SECRET_TEXT}.`, false);
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts().map((post) => textOf(post))).toEqual([
      `Done: ${SECRET_TEXT}.`,
    ]);
    expect(outcome()).toBe('tracking_done');
  });

  it('a failed final update turn posts the stopped-turn status', async () => {
    await trackedCard();
    following = [fired('w-1')];
    updateTurn('w-1', 'partial', false, 'failed');
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(textOf(updatePosts()[0])).toContain(
      `The Orchestrator stopped before it finished an update`,
    );
    expect(outcome()).toBe('tracking_done');
  });

  it('ends superseded at a newer tracked request in the tab', async () => {
    await trackedCard();
    trackedBoundary = 'slack-msg-2';
    following = [
      {
        messageId: 'slack-msg-2',
        chatId: 'slack-chat-1',
        role: 'user',
        status: 'complete',
        text: 'next',
        createdAtMs: START,
      },
      fired('w-9'),
    ];
    clock += 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updates).toEqual([]);
    expect(row?.trackingState).toBe('superseded');
    expect(outcome()).toBe('tracking_superseded');
  });

  it('never processes a watcher turn a legacy row of the tab already claimed', async () => {
    await trackedCard();
    // The legacy result row holds w-1: the tracked row skips it.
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

  it('posts once after 72 hours with the computer offline, unmentioned', async () => {
    await trackedCard();
    resolveAnswer = async () => linked({ online: false });
    clock += 72 * 60 * 60_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(updatePosts().map((post) => textOf(post))).toEqual([
      'Stopped following this work after 72 hours. Check Unstoppable Code on your computer for updates.',
    ]);
    expect(outcome()).toBe('tracking_expired');
    expect(row?.trackingState).toBe('expired');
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

  it('waits more than 2 hours after sent_at without the legacy deadline', async () => {
    await trackedCard();
    clock = START + 5 * 60 * 60_000;
    following = [fired('w-1')];
    updateTurn('w-1', '[[status]] Still working');
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(row?.trackingState).toBe('active');
    expect(finalPosts()).toHaveLength(1);
    expect(card()?.text).toContain('*Status:* Still working');
  });

  it('a legacy result that starts with a status marker posts no marker text', async () => {
    if (row === null) throw new Error('no row');
    row.finalKind = 'reply';
    row.finalReservedAt = new Date(START);
    row.finalPostedAt = new Date(START);
    row.resultExpectedAt = new Date(START);
    statuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    following = [fired('w-1')];
    resultStatuses = [{ state: 'completed', worktreeId: 'slack-entry' }];
    resultReplyMessages = [assistant('[[status:done]] Merged\n\nAll done.')];
    expect(await deliver()).toBe('ack');
    expect(textOf(resultPosts()[0])).toBe(`All done.`);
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
    // Before the floor: no read, no post.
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
    // Not found: restamp, re-read the answer, post again under the same key.
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(2);
    expect(row?.finalReservedAt?.getTime()).toBe(clock);
    // Far from the first send: the restamped window still finds the second.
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
    // Unresolvable by the deadline: post_unknown, no post.
    clock = START + SLACK_REPLY_DEADLINE_MS;
    readAnswers = [{ incomplete: true }];
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied:post_unknown');
    expect(finalPosts()).toHaveLength(0);
  });

  it('completes post_unknown at once on a permanent read error', async () => {
    reserveAs('deadline', clock);
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    readAnswers = [{ error: 'not_in_channel' }];
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('deadline:post_unknown');
    expect(finalPosts()).toHaveLength(0);
  });

  it('completes post_failed on a permanent post error and never retries', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'is_archived' }];
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied:post_failed');
    expect(row?.finalKind).toBeNull();
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(1);
  });

  it('clears the reservation on a transient refusal, then posts on the next copy', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'service_unavailable' }];
    expect(await deliver()).toBe('nack');
    expect(row?.finalKind).toBeNull();
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(2);
    expect(outcome()).toBe('replied');
  });

  it('treats internal_error as unknown: a send Slack accepted is found, not re-posted', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'internal_error' }];
    expect(await deliver()).toBe('nack');
    expect(row?.finalKind).toBe('reply');
    // Slack documents that the call may have succeeded; here it did.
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

  it('re-posts a carried status with the same text and key', async () => {
    reserveAs('deadline', clock);
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('deadline');
    expect(textOf(finalPosts()[0])).toContain('Still running.');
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

  it('finishes a confirmed post after a crash: the reaction, then complete', async () => {
    reserveAs('reply', clock);
    if (row) row.finalPostedAt = new Date(clock);
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
    expect(finalPosts()).toHaveLength(0);
    expect(posts.map((post) => post.method)).toEqual(['removeReaction']);
    expect(resolves).toBe(0);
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

  it('releases a session whose open settles after its timeout', async () => {
    jest.useFakeTimers();
    let settle: ((value: SlackSessionOpenResult) => void) | undefined;
    openAnswer = () =>
      new Promise((resolve) => {
        settle = resolve;
      });
    const result = deliver();
    await jest.advanceTimersByTimeAsync(SLACK_REPLY_OPEN_TIMEOUT_MS + 1);
    expect(await result).toBe('nack');
    settle?.(sessionResult());
    await jest.advanceTimersByTimeAsync(0);
    expect(releases).toBe(1);
    expect(finalPosts()).toHaveLength(0);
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
    // The approval never decides the row's outcome.
    completed(assistant('Approved and done.'));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
  });

  it('posts the deadline status once at attempt 95, before the 2 h clock', async () => {
    statuses = [{ state: 'running' }];
    expect(await deliver({ attempt: SLACK_REPLY_ATTEMPT_CUTOFF - 1 })).toBe(
      'nack',
    );
    expect(finalPosts()).toHaveLength(0);
    expect(await deliver({ attempt: SLACK_REPLY_ATTEMPT_CUTOFF })).toBe('ack');
    expect(outcome()).toBe('deadline');
    expect(textOf(finalPosts()[0])).toBe(
      `Still running. Check ${PRODUCT} on your computer for the reply.`,
    );
    expect(await deliver({ attempt: SLACK_REPLY_ATTEMPT_CUTOFF + 1 })).toBe(
      'ack',
    );
    expect(finalPosts()).toHaveLength(1);
  });

  it('never fires the backstop on reply_attempts or an unset deliveryAttempt', async () => {
    if (row) row.replyAttempts = 500;
    expect(await deliver({ attempt: null })).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver({ attempt: null })).toBe('ack');
    expect(outcome()).toBe('deadline');
  });

  it('posts the deadline status for a computer that stayed offline', async () => {
    resolveAnswer = async () => linked({ online: false });
    expect(await deliver()).toBe('nack');
    expect(opens).toBe(0);
    clock = START + SLACK_REPLY_DEADLINE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('deadline');
    expect(opens).toBe(0);
  });

  it('waits out the not-found grace, then posts the not-found status', async () => {
    statuses = [{ state: 'not_found' }];
    clock = START + SLACK_REPLY_NOT_FOUND_GRACE_MS - 1;
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
    clock = START + SLACK_REPLY_NOT_FOUND_GRACE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('not_found');
    expect(textOf(finalPosts()[0])).toBe(
      `Couldn't find this request on your computer anymore. Mention me again if you still need help.`,
    );
  });

  it('ends a follow-up the computer no longer has quietly after the grace, clearing its pending mark', async () => {
    // The owner didn't address the bot in a follow-up, so a lost one posts
    // nothing: several in one thread would otherwise each post "Mention me
    // again" back to back.
    if (row !== null) row.source = 'follow_up';
    statuses = [{ state: 'not_found' }];
    clock = START + SLACK_REPLY_NOT_FOUND_GRACE_MS - 1;
    expect(await deliver()).toBe('nack');
    clock = START + SLACK_REPLY_NOT_FOUND_GRACE_MS;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('follow_up_lost');
    expect(posts.filter((post) => post.method === 'postMessage')).toEqual([]);
    // Its 👀 comes off with no ✅, as for a follow-up that needed no reply.
    expect(
      posts
        .filter((post) => post.method.endsWith('Reaction'))
        .map((post) => [post.method, post.args.name]),
    ).toEqual([['removeReaction', 'eyes']]);
    expect(row?.finalKind).toBeNull();
    expect(row?.finalPostedAt).toBeNull();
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

  it('stores a long Retry-After and skips Slack and the computer until it passes', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'ratelimited', retryAfterMs: 30_000 }];
    expect(await deliver()).toBe('nack');
    expect(row?.slackRetryAt?.getTime()).toBe(clock + 30_000);
    posts = [];
    const opened = opens;
    clock += 29_000;
    expect(await deliver()).toBe('nack');
    expect(posts).toEqual([]);
    expect(opens).toBe(opened);
    clock += 1_000;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
  });

  it('waits out a short Retry-After once in the handler', async () => {
    completed(assistant('Answer.'));
    postAnswers = [{ ok: false, error: 'ratelimited', retryAfterMs: 2_000 }];
    expect(await deliver()).toBe('ack');
    expect(finalPosts()).toHaveLength(2);
    expect(row?.slackRetryAt).toBeNull();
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

  it('does not re-post a carried status once the link changed', async () => {
    reserveAs('deadline', clock);
    clock += SLACK_REPLY_READBACK_FLOOR_MS;
    resolveAnswer = async () => ({ ok: false, reason: 'connection_revoked' });
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('link_changed');
    expect(finalPosts()).toHaveLength(0);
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

  it('re-resolves with the event sender facts', async () => {
    const inputs: unknown[] = [];
    const base = deps();
    completed(assistant('Answer.'));
    await handleSlackReplyJob(
      JOB,
      { deliveryAttempt: 1, signal: new AbortController().signal },
      {
        ...base,
        resolve: async (input) => {
          inputs.push(input);
          return linked();
        },
      },
    );
    expect(inputs).toEqual([
      {
        appId: 'A0001',
        installTeamId: 'T0001',
        userTeamId: 'T0SENDER',
        slackUserId: SENDER,
        enterpriseId: null,
      },
    ]);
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
    // Link text that reads as another address shows the real target.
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
    // A non-ASCII top-level label, and a target with userinfo.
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

  it('keeps word-internal and spaced markers as text', () => {
    expect(markdownToMrkdwn('snake_case_name and 2 * 3 * 4')).toBe(
      'snake_case_name and 2 * 3 * 4',
    );
    expect(markdownToMrkdwn('**unbalanced and _open')).toBe(
      '**unbalanced and _open',
    );
    expect(markdownToMrkdwn('**b** __b__ *i* _i_ ~~s~~')).toBe(
      '*b* *b* _i_ _i_ ~s~',
    );
  });

  it('converts blocks and passes code through escaped', () => {
    expect(
      markdownToMrkdwn('# Title\n- one\n> quote\n`a<b`\n```\nx < y\n```'),
    ).toBe('*Title*\n• one\n> quote\n`a&lt;b`\n```\nx &lt; y\n```');
    expect(markdownToMrkdwn('| a | b |\n|---|---|\n| 1 | 2 |')).toBe(
      '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```',
    );
  });

  it('truncates with the note, never splitting a link, entity or surrogate pair', () => {
    const link = '[docs](https://docs.example/a)';
    const source = `${'word & '.repeat(400)}${link} ${'😀'.repeat(3000)}`;
    const { body, truncated } = formatSlackReplyBody(source);
    expect(truncated).toBe(true);
    expect(body.length).toBeLessThanOrEqual(SLACK_REPLY_BODY_MAX);
    expect(body).not.toMatch(/&(?!amp;|lt;|gt;)/);
    expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(body).not.toMatch(/<https:\/\/docs\.example\/a(?!\|docs>)/);
  });

  it('closes a fence a cut leaves open', () => {
    const source = `\`\`\`\n${'line of code\n'.repeat(600)}\`\`\``;
    const { body, truncated } = formatSlackReplyBody(source);
    expect(truncated).toBe(true);
    expect(body.endsWith('```')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(SLACK_REPLY_BODY_MAX);
  });

  it('adds the truncation note to a long reply', async () => {
    completed(assistant(`${SECRET_TEXT} `.repeat(400)));
    expect(await deliver()).toBe('ack');
    const text = textOf(finalPosts()[0]);
    expect(text.startsWith(`${SECRET_TEXT} `)).toBe(true);
    expect(
      text.endsWith(
        `_The rest of this reply is in ${PRODUCT} on your computer._`,
      ),
    ).toBe(true);
    expect(text.length).toBeLessThan(4_000);
  });

  it('picks the final answer only from assistant messages', () => {
    expect(finalAnswerText([assistant('x', { role: 'user' })])).toBeNull();
  });
});

describe('direct messages and the status (CAN-8124)', () => {
  const ACTIVE = {
    channel: CHANNEL,
    threadTs: '1700000000.000100',
    status: 'active',
  };
  const other = (
    overrides: Partial<Mutable<SlackReplyRow>> = {},
  ): Mutable<SlackReplyRow> => ({
    ...rowFixture(),
    eventId: 'Ev02',
    messageTs: '1700000000.000300',
    senderUserId: 'U0SENDER2',
    ...overrides,
  });

  it('a DM reply, its approval and its statuses carry no mention, and the marker is text', async () => {
    if (row !== null) row.source = 'direct_message';
    statuses = [{ state: 'waiting_on_user' }];
    expect(await deliver()).toBe('nack');
    expect(textOf(approvalPosts()[0])).toBe(
      `Waiting for your approval in ${PRODUCT} on your computer.`,
    );
    completed(assistant(SLACK_NO_REPLY_MARKER));
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(SLACK_NO_REPLY_MARKER);
    expect(outcome()).toBe('replied');

    for (const [setup, expected] of [
      [
        () => {
          statuses = [{ state: 'failed', worktreeId: 'e' }];
        },
        `The Orchestrator stopped before it replied. Check ${PRODUCT} on your computer.`,
      ],
      [
        () => {
          statuses = [{ state: 'not_found' }];
          clock = START + SLACK_REPLY_DEADLINE_MS / 2;
        },
        "Couldn't find this request on your computer anymore. Message me again if you still need help.",
      ],
      [
        () => {
          clock = START + SLACK_REPLY_DEADLINE_MS;
        },
        `Still running. Check ${PRODUCT} on your computer for the reply.`,
      ],
    ] as const) {
      row = rowFixture();
      row.source = 'direct_message';
      posts = [];
      clock = START + 60_000;
      setup();
      expect(await deliver()).toBe('ack');
      expect(textOf(finalPosts()[0])).toBe(expected);
    }
  });

  it('sets active on reply, status and failure outcomes, never for install_disabled', async () => {
    for (const source of ['mention', 'direct_message'] as const) {
      for (const setup of [
        () => completed(assistant('Answer.')),
        () => {
          statuses = [{ state: 'cancelled', worktreeId: 'e' }];
        },
        () => {
          completed(assistant('Answer.'));
          postAnswers = [{ ok: false, error: 'channel_not_found' }];
        },
      ]) {
        row = rowFixture();
        row.source = source;
        statusCalls = [];
        setup();
        expect(await deliver()).toBe('ack');
        expect(statusCalls).toEqual([ACTIVE]);
      }
    }
    expect(outcome()).toBe('replied:post_failed');
    row = rowFixture();
    statusCalls = [];
    botTokenAnswer = async () => null;
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('install_disabled');
    expect(statusCalls).toEqual([]);
  });

  it('sets active once on a confirmed approval, not on later polls', async () => {
    statuses = [{ state: 'waiting_on_user' }];
    expect(await deliver()).toBe('nack');
    expect(statusCalls).toEqual([ACTIVE]);
    expect(await deliver({ attempt: 2 })).toBe('nack');
    expect(await deliver({ attempt: 3 })).toBe('nack');
    expect(statusCalls).toEqual([ACTIVE]);
  });

  it('skips while another row of the thread holds the status, from any sender', async () => {
    otherRows = [other()];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
    expect(statusCalls).toEqual([]);
  });

  it('a holder parked on an approval or an acknowledgment, older than 3 h, finished, or a follow-up does not block', async () => {
    const parked = [
      other({ approvalPostedAt: new Date(START) }),
      other({
        finalKind: 'reply',
        finalReservedAt: new Date(START),
        finalPostedAt: new Date(START),
        resultExpectedAt: new Date(START),
      }),
      other({ sentAt: new Date(START + 60_000 - SLACK_REPLY_EXPIRY_MS) }),
      other({ replyCompletedAt: new Date(START), replyOutcome: 'replied' }),
      other({ source: 'follow_up' }),
      other({ threadTs: '1700000000.009900' }),
    ];
    for (const holder of parked) {
      row = rowFixture();
      otherRows = [holder];
      statusCalls = [];
      completed(assistant('Answer.'));
      expect(await deliver()).toBe('ack');
      expect(statusCalls).toEqual([ACTIVE]);
    }
  });

  it('of two rows finishing one after the other, the first skips and the second sets active', async () => {
    const second = other();
    otherRows = [second];
    completed(assistant('First.'));
    expect(await deliver()).toBe('ack');
    expect(statusCalls).toEqual([]);
    const first = row;
    if (first === null) throw new Error('no row');
    row = second;
    otherRows = [first];
    completed(assistant('Second.'));
    expect(await deliver()).toBe('ack');
    expect(row?.replyOutcome).toBe('replied');
    expect(statusCalls).toEqual([ACTIVE]);
  });

  it('a failed holder read or status call never changes the outcome; an unavailable view logs nothing', async () => {
    holderFails = true;
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
    expect(statusCalls).toEqual([]);

    holderFails = false;
    for (const [error, logged] of [
      ['feature_disabled', false],
      ['ratelimited', true],
      ['request_failed', true],
    ] as const) {
      row = rowFixture();
      logs.length = 0;
      statusAnswers = [{ ok: false, error }];
      completed(assistant('Answer.'));
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('replied');
      const failures = logs.filter(
        (entry) => entry.message === 'slack_reply.status_failed',
      );
      expect(failures).toEqual(
        logged
          ? [
              {
                level: 'warn',
                message: 'slack_reply.status_failed',
                meta: expect.objectContaining({ slackError: error }),
              },
            ]
          : [],
      );
    }
  });

  it('reads an unknown source as a mention, and a DM as itself', async () => {
    expect(slackDispatchSourceOf('direct_message')).toBe('direct_message');
    expect(slackDispatchSourceOf('something_new')).toBe('mention');
    if (row !== null) row.source = slackDispatchSourceOf('something_new');
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(textOf(finalPosts()[0])).toBe(`Answer.`);
    expect(statusCalls).toEqual([ACTIVE]);
  });
});

describe('attribution (CAN-9800)', () => {
  const contextOf = (text: string, image: string | null = OWNER_IMAGE) => ({
    type: 'context',
    elements: [
      ...(image === null
        ? []
        : [{ type: 'image', image_url: image, alt_text: 'Profile picture' }]),
      { type: 'mrkdwn', text, verbatim: true },
    ],
  });
  const sectionOf = (text: string) => ({
    type: 'section',
    text: { type: 'mrkdwn', text, verbatim: true },
  });

  it("a mention reply starts with the owner's line, picture first, and the fallback text starts with the same words", async () => {
    completed(assistant(`Here is **${SECRET_TEXT}**.`));
    expect(await deliver()).toBe('ack');
    const [post] = finalPosts();
    const body = `Here is *${SECRET_TEXT}*.`;
    expect(rawTextOf(post)).toBe(`${LINE}\n\n${body}`);
    expect(blocksOf(post)).toEqual([contextOf(LINE), sectionOf(body)]);
    // The line never pings the owner; the reply still mentions the asker.
    expect(LINE).not.toContain('@');
    expect(userInfoCalls).toEqual([{ token: BOT_TOKEN, user: SENDER }]);
    // The owner's own picture, read by their account id.
    expect(ownerImageReads).toEqual([OWNER_USER_ID]);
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
    // The owner's name came from the lookup made before the post was
    // reserved; the Bot's name from the status, so nothing else was asked.
    expect(userInfoCalls).toEqual([{ token: BOT_TOKEN, user: SENDER }]);

    // A Bot whose name already ends in "bots" isn't called "bots bot".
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

    // A status without an agent (the Orchestrator, or an older computer)
    // keeps the Orchestrator's line.
    row = rowFixture();
    posts = [];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nAnswer.`);
  });

  it("a named Bot's reply shows the Bot's own picture from the owner's cloud account, else the owner's", async () => {
    const DESIGN_IMAGE = botImageUrl('a');
    const WRITER_IMAGE = botImageUrl('b');
    const line = (name: string) => `Aaron's ${name} bot`;
    /** One reply whose turn status, as the computer sent it, is `raw`. */
    const replyWith = async (raw: unknown, answer = 'Done.') => {
      row = { ...rowFixture(), sentAt: new Date(clock) };
      posts = [];
      thread = [];
      completed(assistant(answer));
      const status = parseHostedSlackTurnStatus(raw);
      if (status === null) throw new Error('unreadable status');
      statuses = [status];
      return deliver();
    };
    const bot = (name: string, agentImageUrl?: string) => ({
      state: 'completed',
      worktreeId: 'bot-slack-entry',
      closed: true,
      agent: { kind: 'bot', name },
      ...(agentImageUrl === undefined ? {} : { agentImageUrl }),
    });

    // The Bot's own picture, not the owner's.
    expect(await replyWith(bot('Design', DESIGN_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Design'), DESIGN_IMAGE),
      sectionOf('Done.'),
    ]);
    // Another Bot of the same owner shows its own, from the same cached
    // owner: one lookup, and the owner's picture read once.
    expect(await replyWith(bot('Writer', WRITER_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Writer'), WRITER_IMAGE),
      sectionOf('Done.'),
    ]);
    expect(userInfoCalls).toHaveLength(1);
    expect(ownerImageReads).toEqual([OWNER_USER_ID]);
    // The Orchestrator, and a Bot with no picture (signed out, or no image
    // avatar), keep the owner's picture.
    expect(await replyWith({ state: 'completed', worktreeId: 'e' })).toBe(
      'ack',
    );
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(LINE, OWNER_IMAGE),
      sectionOf('Done.'),
    ]);
    expect(await replyWith(bot('Design'))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Design'), OWNER_IMAGE),
      sectionOf('Done.'),
    ]);
    // A picture that isn't one of the owner's Bot pictures (another
    // person's, another path, another host, not https) shows the owner's.
    for (const other of [
      botImageUrl('c', '1a2b3c4d-0000-4000-8000-000000000000'),
      `${PUBLIC_ORIGIN}canopy/avatars/user/${OWNER_EXTERNAL_ID}/42.png`,
      DESIGN_IMAGE.replace('storage.googleapis.com', 'evil.example'),
      DESIGN_IMAGE.replace('https:', 'http:'),
    ]) {
      expect(await replyWith(bot('Design', other))).toBe('ack');
      expect(blocksOf(finalPosts()[0])).toEqual([
        contextOf(line('Design'), OWNER_IMAGE),
        sectionOf('Done.'),
      ]);
    }
    // A picture without an agent is the Orchestrator's: its line keeps its
    // words and shows the picture, when it is one of the owner's Bot
    // pictures, else the owner's.
    const ORCHESTRATOR_IMAGE = botImageUrl('d');
    const orchestrator = (agentImageUrl: string) => ({
      state: 'completed',
      worktreeId: 'e',
      agentImageUrl,
    });
    expect(await replyWith(orchestrator(ORCHESTRATOR_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(LINE, ORCHESTRATOR_IMAGE),
      sectionOf('Done.'),
    ]);
    for (const other of [
      botImageUrl('d', '1a2b3c4d-0000-4000-8000-000000000000'),
      ORCHESTRATOR_IMAGE.replace('https:', 'http:'),
    ]) {
      expect(await replyWith(orchestrator(other))).toBe('ack');
      expect(blocksOf(finalPosts()[0])).toEqual([
        contextOf(LINE, OWNER_IMAGE),
        sectionOf('Done.'),
      ]);
    }
    // A malformed agent drops its picture with it, so the Orchestrator's
    // line never shows a Bot's picture.
    expect(
      parseHostedSlackTurnStatus({
        state: 'completed',
        agent: { kind: 'bot', name: '' },
        agentImageUrl: DESIGN_IMAGE,
      }),
    ).toEqual({ state: 'completed' });

    // Slack refuses the Design Bot's picture: the retry shows the owner's,
    // and so does its next reply. The Writer Bot's picture still shows.
    postAnswers = [{ ok: false, error: 'invalid_blocks' }];
    expect(await replyWith(bot('Design', DESIGN_IMAGE))).toBe('nack');
    clock += 30_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(blocksOf(finalPosts()[1])).toEqual([
      contextOf(line('Design'), OWNER_IMAGE),
      sectionOf('Done.'),
    ]);
    expect(await replyWith(bot('Design', DESIGN_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Design'), OWNER_IMAGE),
      sectionOf('Done.'),
    ]);
    expect(await replyWith(bot('Writer', WRITER_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Writer'), WRITER_IMAGE),
      sectionOf('Done.'),
    ]);
    // Then the owner's picture is refused too: the Design Bot's line shows
    // none, the Orchestrator's none, and the Writer Bot's still its own.
    postAnswers = [{ ok: false, error: 'invalid_blocks' }];
    expect(await replyWith(bot('Design', DESIGN_IMAGE))).toBe('nack');
    clock += 30_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(blocksOf(finalPosts()[1])).toEqual([
      contextOf(line('Design'), null),
      sectionOf('Done.'),
    ]);
    expect(await replyWith({ state: 'completed', worktreeId: 'e' })).toBe(
      'ack',
    );
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(LINE, null),
      sectionOf('Done.'),
    ]);
    expect(await replyWith(bot('Writer', WRITER_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Writer'), WRITER_IMAGE),
      sectionOf('Done.'),
    ]);
    // An hour on, both refused pictures show again.
    clock += 61 * 60_000;
    expect(await replyWith(bot('Design', DESIGN_IMAGE))).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(line('Design'), DESIGN_IMAGE),
      sectionOf('Done.'),
    ]);
  });

  it('a follow-up reply and a DM reply carry the line; the DM reply mentions nobody', async () => {
    if (row !== null) row.source = slackDispatchSourceOf('follow_up');
    completed(assistant('Follow-up answer.'));
    expect(await deliver()).toBe('ack');
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nFollow-up answer.`);

    row = rowFixture();
    row.source = 'direct_message';
    posts = [];
    completed(assistant('DM answer.'));
    expect(await deliver()).toBe('ack');
    const [dm] = finalPosts();
    expect(rawTextOf(dm)).toBe(`${LINE}\n\nDM answer.`);
    expect(blocksOf(dm)).toEqual([contextOf(LINE), sectionOf('DM answer.')]);
  });

  it('with no usable picture the line shows text only, and nothing errors', async () => {
    for (const image of [
      null,
      '',
      '/api/v1/storage/public/avatars/7.png',
      'http://insecure.example/a.png',
    ]) {
      row = rowFixture();
      posts = [];
      ownerImageAnswer = image;
      attribution = createSlackAttributionResolver({
        userInfo: async () => userInfoAnswer(),
        ownerImage: async () => ownerImageAnswer,
        ownerBotImages,
        now: () => new Date(clock),
        logger: { warn: () => undefined },
      });
      completed(assistant('Answer.'));
      expect(await deliver()).toBe('ack');
      expect(outcome()).toBe('replied');
      expect(blocksOf(finalPosts()[0])).toEqual([
        contextOf(LINE, null),
        sectionOf(`Answer.`),
      ]);
    }
  });

  it('a blank display name falls back to the full Slack name', async () => {
    userInfoAnswer = () => ({
      ok: true,
      body: {
        user: {
          id: SENDER,
          name: 'aaron.q',
          real_name: OWNER_REAL_NAME,
          profile: { display_name: '   ', real_name: OWNER_REAL_NAME },
        },
      },
    });
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    const [post] = finalPosts();
    expect(rawTextOf(post)).toBe(`Aaron Quirk's agent\n\nAnswer.`);
    expect(blocksOf(post)).toEqual([
      contextOf("Aaron Quirk's agent"),
      sectionOf(`Answer.`),
    ]);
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

  it('a failed name lookup still posts the reply, without the line, and logs only the error code', async () => {
    userInfoAnswer = () => ({ ok: false, error: 'user_not_found' });
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(outcome()).toBe('replied');
    const [post] = finalPosts();
    expect(rawTextOf(post)).toBe(`Answer.`);
    expect(blocksOf(post)).toEqual([sectionOf(`Answer.`)]);
    expect(logs).toContainEqual({
      level: 'warn',
      message: 'slack_attribution.name_unavailable',
      meta: { slackError: 'user_not_found' },
    });
  });

  it('refused blocks with a picture fail once, and the retry shows the line without it', async () => {
    postAnswers = [{ ok: false, error: 'invalid_blocks' }];
    completed(assistant('Answer.'));
    // One send per call: Slack refused it outright, so the next delivery
    // sends again, inside the core's read-back timing.
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(1);
    expect(outcome()).toBeNull();
    clock += 30_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(outcome()).toBe('replied');
    const sent = finalPosts();
    expect(sent).toHaveLength(2);
    expect(blocksOf(sent[0])).toEqual([contextOf(LINE), sectionOf(`Answer.`)]);
    expect(rawTextOf(sent[1])).toBe(`${LINE}\n\nAnswer.`);
    expect(blocksOf(sent[1])).toEqual([
      contextOf(LINE, null),
      sectionOf(`Answer.`),
    ]);
  });

  it('refused blocks with no picture fail once, and the retry is the plain body', async () => {
    ownerImageAnswer = null;
    postAnswers = [{ ok: false, error: 'invalid_blocks_format' }];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(1);
    clock += 30_000;
    expect(await deliver({ attempt: 2 })).toBe('ack');
    expect(outcome()).toBe('replied');
    const sent = finalPosts();
    expect(sent).toHaveLength(2);
    expect(blocksOf(sent[0])).toEqual([
      contextOf(LINE, null),
      sectionOf(`Answer.`),
    ]);
    expect(rawTextOf(sent[1])).toBe(`Answer.`);
    expect(blocksOf(sent[1])).toBeNull();
  });

  it('a send reads only the cache: the owner is looked up before the post is reserved', async () => {
    // The lookup before the reservation fails; the send never repeats it.
    const answers: SlackApiResult[] = [{ ok: false, error: 'request_failed' }];
    const ok = userInfoAnswer;
    userInfoAnswer = () => answers.shift() ?? ok();
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(1);
    expect(rawTextOf(finalPosts()[0])).toBe(`Answer.`);
  });

  it('a transient lookup failure is not retried for a minute', async () => {
    const answers: SlackApiResult[] = [{ ok: false, error: 'request_failed' }];
    const ok = userInfoAnswer;
    userInfoAnswer = () => answers.shift() ?? ok();
    completed(assistant('One.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(1);
    // A second reply 30 seconds later reuses the miss: no second lookup.
    clock += 30_000;
    row = rowFixture();
    posts = [];
    thread = [];
    completed(assistant('Two.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(1);
    expect(rawTextOf(finalPosts()[0])).toBe(`Two.`);
    // After the minute the owner is looked up again and the line returns.
    clock += 60_000;
    row = rowFixture();
    posts = [];
    thread = [];
    completed(assistant('Three.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(2);
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nThree.`);
  });

  it('a refused picture stays out after the hourly refresh, until the owner changes it', async () => {
    postAnswers = [{ ok: false, error: 'invalid_blocks' }];
    completed(assistant('Answer.'));
    expect(await deliver()).toBe('nack');
    // The hour-long entry refreshes; the refused picture doesn't come back.
    clock += 59 * 60_000;
    row = { ...rowFixture(), sentAt: new Date(clock) };
    posts = [];
    thread = [];
    completed(assistant('Later.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(2);
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(LINE, null),
      sectionOf(`Later.`),
    ]);
    // A new picture shows again.
    const NEW_IMAGE =
      'https://storage.googleapis.com/public-bucket/avatars/7-new.png';
    ownerImageAnswer = NEW_IMAGE;
    clock += 60 * 60_000;
    row = { ...rowFixture(), sentAt: new Date(clock) };
    posts = [];
    thread = [];
    completed(assistant('Newest.'));
    expect(await deliver()).toBe('ack');
    expect(blocksOf(finalPosts()[0])).toEqual([
      contextOf(LINE, NEW_IMAGE),
      sectionOf(`Newest.`),
    ]);
  });

  it('refreshes an owner close to expiry, so a later send still finds the line', async () => {
    completed(assistant('One.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(1);
    // 59 minutes on, the hour-long entry has under two minutes left.
    clock += 59 * 60_000;
    row = rowFixture();
    posts = [];
    thread = [];
    completed(assistant('Two.'));
    expect(await deliver()).toBe('ack');
    expect(userInfoCalls).toHaveLength(2);
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nTwo.`);
  });

  it('looks the owner up once per Slack user, across deliveries and rows', async () => {
    completed(assistant('One.'));
    expect(await deliver()).toBe('ack');
    row = rowFixture();
    posts = [];
    thread = [];
    completed(assistant('Two.'));
    expect(await deliver()).toBe('ack');
    expect(rawTextOf(finalPosts()[0])).toBe(`${LINE}\n\nTwo.`);
    expect(userInfoCalls).toHaveLength(1);
    expect(ownerImageReads).toHaveLength(1);
  });

  it('a long reply splits into sections Slack accepts, under one line', async () => {
    const paragraph = 'word '.repeat(150).trim();
    completed(
      assistant(Array.from({ length: 6 }, () => paragraph).join('\n\n')),
    );
    expect(await deliver()).toBe('ack');
    const blocks = blocksOf(finalPosts()[0]);
    if (!Array.isArray(blocks)) throw new Error('no blocks');
    expect(blocks[0]).toEqual(contextOf(LINE));
    const sections: unknown[] = blocks.slice(1);
    expect(sections.length).toBeGreaterThan(1);
    const texts = sections.map((block) => {
      const text: unknown = Reflect.get(
        Reflect.get(Object(block), 'text'),
        'text',
      );
      return typeof text === 'string' ? text : '';
    });
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(3000);
    }
    expect(texts.join('\n')).toBe(textOf(finalPosts()[0]));
  });

  it('a bare link stays a link and a plain @here stays text', async () => {
    completed(
      assistant(
        'See https://a.example/pr/1, `https://code.example` and [docs](https://d.example) @here. Also https://e.example/x_ and **https://f.example**, (https://w.example/Foo_(bar)) and https://evil.example/x|https://bank.example',
      ),
    );
    expect(await deliver()).toBe('ack');
    const [post] = finalPosts();
    // The section skips Slack's automatic parsing, so @here can't broadcast;
    // a bare link is linked explicitly, as Slack linked it in plain text. A
    // `|` ends a link, so model text can't label one address with another.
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

  it("words a named Bot's line without saying bot twice", () => {
    expect(slackAttributionText('Aaron', { kind: 'orchestrator' })).toBe(
      "Aaron's agent",
    );
    expect(slackAttributionText('Aaron', { kind: 'bot', name: 'Design' })).toBe(
      "Aaron's Design bot",
    );
    expect(
      slackAttributionText('Aaron', { kind: 'bot', name: 'Design Bot' }),
    ).toBe("Aaron's Design Bot");
    expect(slackAttributionText('Aaron', { kind: 'bot', name: 'Robot' })).toBe(
      "Aaron's Robot bot",
    );
    // A Bot with no name reads as an agent, never "Aaron's  bot".
    expect(slackAttributionText('Aaron', { kind: 'bot', name: '  ' })).toBe(
      "Aaron's agent",
    );
    // Names stop at 80 characters, and an emoji at the limit stays whole.
    expect(
      slackAttributionText(`${'A'.repeat(79)}😀 extra`, {
        kind: 'orchestrator',
      }),
    ).toBe(`${'A'.repeat(79)}😀's agent`);
  });

  it('a read-back strips only the line the context block shows', () => {
    const context = (text: string) => [
      { type: 'context', elements: [{ type: 'mrkdwn', text }] },
    ];
    expect(slackPostedBody(`${LINE}\n\nBody.\n\nMore.`, context(LINE))).toBe(
      'Body.\n\nMore.',
    );
    // Another context block, or none, never cuts the text.
    expect(slackPostedBody('First.\n\nSecond.', context('Other'))).toBe(
      'First.\n\nSecond.',
    );
    expect(slackPostedBody(`${LINE}\n\nBody.`, undefined)).toBe(
      `${LINE}\n\nBody.`,
    );
  });

  it("CAN-10211: a read-back of our blocks is their sections, never Slack's flattened text", () => {
    const flat = `${LINE}  Body.  More.`;
    const section = (text: string) => ({
      type: 'section',
      block_id: 'x',
      text: { type: 'mrkdwn', text },
    });
    const line = {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: LINE }],
    };
    expect(slackPostedBody(flat, [line, section('Body.\n\nMore.')])).toBe(
      'Body.\n\nMore.',
    );
    // A post without the line is its sections too.
    expect(slackPostedBody('Body.  More.', [section('Body.\n\nMore.')])).toBe(
      'Body.\n\nMore.',
    );
    // Slack's own blocks, or a section that isn't mrkdwn text, read the text.
    expect(
      slackPostedBody('Plain.\n\nPost.', [{ type: 'rich_text', elements: [] }]),
    ).toBe('Plain.\n\nPost.');
    expect(slackPostedBody(flat, [line, { type: 'section', fields: [] }])).toBe(
      flat,
    );
  });
});

describe('hygiene', () => {
  it('fits every outcome in 48 characters', () => {
    expect(slackReplyOutcomes()).toContain('no_reply_needed');
    for (const value of slackReplyOutcomes()) {
      expect(value.length).toBeLessThanOrEqual(48);
    }
  });

  it('keeps the read-back floor above the longest send a stop can leave in flight', () => {
    expect(SLACK_REPLY_READBACK_FLOOR_MS).toBeGreaterThan(
      2 * SLACK_REPLY_SLACK_CALL_TIMEOUT_MS +
        SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS,
    );
  });

  it('keeps the claim lease and the read-back window past the longest run', () => {
    const inFlightSend =
      2 * SLACK_REPLY_SLACK_CALL_TIMEOUT_MS +
      SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS;
    // A stopped run releases its claim at once, so the read-back floor (pinned
    // above) guards its last send; the lease covers a run that is not stopped.
    expect(SLACK_REPLY_CLAIM_LEASE_MS).toBeGreaterThan(
      SLACK_REPLY_WORK_TIMEOUT_MS + inFlightSend,
    );
    // A send lands within the window after the stamp it was reserved under.
    expect(SLACK_REPLY_READBACK_AFTER_MS).toBeGreaterThan(inFlightSend);
  });

  it('acks a malformed job and a missing row, nacks a load error', async () => {
    expect(
      await handleSlackReplyJob(
        null,
        { deliveryAttempt: 1, signal: new AbortController().signal },
        deps(),
      ),
    ).toBe('ack');
    row = null;
    expect(await deliver()).toBe('ack');
    const base = deps();
    expect(
      await handleSlackReplyJob(
        JOB,
        { deliveryAttempt: 1, signal: new AbortController().signal },
        {
          ...base,
          store: { ...store, load: () => Promise.reject(new Error('db down')) },
        },
      ),
    ).toBe('nack');
  });

  it('nacks on shutdown without posting', async () => {
    const controller = new AbortController();
    controller.abort();
    completed(assistant('Answer.'));
    expect(await deliver({ signal: controller.signal })).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
  });

  it('releases the session on every refusal and result path', async () => {
    for (const status of [
      { state: 'timed_out_marker' },
      { state: 'waiting_on_user' },
      { state: 'not_found' },
    ]) {
      row = rowFixture();
      releases = 0;
      opens = 0;
      statuses =
        status.state === 'timed_out_marker'
          ? [{ state: 'running' }]
          : [
              {
                state:
                  status.state === 'not_found'
                    ? 'not_found'
                    : 'waiting_on_user',
              },
            ];
      await deliver();
      expect(releases).toBe(opens);
    }
    openAnswer = async () => ({ ok: false, code: 'hosted_capacity' });
    row = rowFixture();
    expect(await deliver()).toBe('nack');
    expect(finalPosts()).toHaveLength(0);
  });
});
