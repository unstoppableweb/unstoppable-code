// ---------------------------------------------------------------------------
// The Slack mention dispatch consumer (CAN-7607). One job names one recorded
// `app_mention`, one thread follow-up `message` (CAN-7832) or one direct
// message to the bot (`direct_message`, CAN-8124), by its triple. This is the
// one place that decides whether a mention may run on a paired computer: it
// claims the row, resolves the sender's link, sends the mention text to the
// linked computer's Orchestrator, records where it went
// (`slack_mention_dispatches`) and hands off to the reply worker (CAN-7608)
// with an IDs-only reply job.
//
// Trust boundary (CAN-7604 accepted risks):
// - Only the row's own sender reaches the resolver, so a mention runs only on
//   its sender's linked computer. A job names an event, never a sender.
// - The tab is derived from the workspace, channel, root thread and sender
//   only (`dispatch-ids.ts`).
//
// Exactly once: the turn can only start through the derived `chatId` and
// `userMessageId`, which the computer dedupes on, so every retry resends the
// same IDs. A row with a mapping skips the resend. The reply job is
// published only after the mapping commits, and completion only after the
// publish. Every write after the claim checks the claim token.
//
// Thread follow-ups (CAN-7832): the row's `event_type` decides, never the job
// attribute. A follow-up re-checks its eligibility under the claim, is sent
// with the follow-up note (`follow-up-copy.ts`) and records `source`
// `follow_up`. A mention whose whole text is "stop" closes the sender's
// follow-up window in that thread and gets a 👍, with no send.
//
// Context notes: only the text reaches the Orchestrator, so a mention made
// as a reply inside a thread is sent with the thread-reply note, and a message
// Slack listed files on with the attachment note (`context-copy.ts`), after
// any follow-up or DM note. A message with files and no text is sent, not
// greeted.
//
// Direct messages (CAN-8124): a DM is handled like a mention, with no
// eligibility check and no stop command ("stop" is ordinary text). It is sent
// with the DM note (`direct-message-copy.ts`) and records `source`
// `direct_message`. Only the sender is in a DM, so its statuses, notices and
// greeting are unprefixed in-thread messages under the per-event status
// reservation; a DM notice is never suppressed by an earlier one.
//
// The pending signal: a mention or a DM gets the agent-session "thinking"
// status (`agents.sessions.setStatus` `processing`) on its first handoff,
// and 👀 only when that call fails. A follow-up keeps 👀 on every handoff,
// since it can end with the bot staying silent. A resend sets neither: the
// reply worker may already have posted and cleared them.
//
// No silent dead ends: a resolved sender always sees something (the reaction
// and a reply, a greeting, a setup notice or an ephemeral status), apart from
// the exceptions the golden names. Follow-ups add silent exits: an ineligible
// follow-up, a stale one and a resolver refusal post nothing, since the
// sender didn't address the bot. The status and 👀 are set only after a
// send, so none of these, and not the stop, leaves them behind. Logs carry
// IDs, outcomes and classes only: never text, tokens, Slack user or channel
// IDs, session titles, refusal prose or names.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { PublishResult } from '@canopy/pubsub';
import {
  HOSTED_SLACK_REQUESTS_OFF_REFUSAL,
  HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
  SLACK_THREAD_JUST_CLOSED_REFUSAL,
  SLACK_THREAD_REMOVED_REFUSAL,
  SLACK_THREAD_TOO_LONG_REFUSAL,
} from '@canopy/protocol/remote-control/channels';
import type {
  SlackOrchestratorSendReply,
  SlackSessionOpenResult,
  SlackSessionRefusal,
} from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import type { SlackBotToken } from './bot-token';
import { withSlackContextNotes } from './context-copy';
import {
  desktopRefusedStatusText,
  gaveUpStatusText,
  greetingText,
  offlineStatusText,
  setupNoticeText,
  staleStatusText,
  threadRefusedStatusText,
  type SlackCopyContext,
  type SlackCopySurface,
  type SlackSetupNoticeKind,
} from './dispatch-copy';
import {
  slackDispatchCommandId,
  slackTabChatId,
  slackUserMessageId,
} from './dispatch-ids';
import type { SlackDispatchJob } from './dispatch-publisher';
import type {
  SlackDispatchSource,
  SlackDispatchStore,
  SlackMappingInsertResult,
  SlackMentionDispatchInsert,
  SlackSetupNoticeStore,
} from './dispatch-store';
import {
  slackDirectMessageText,
  slackSessionTitle,
} from './direct-message-copy';
import { slackFollowUpText } from './follow-up-copy';
import type {
  SlackConversationKey,
  SlackFollowUpDispatchStore,
} from './follow-up-store';
import type {
  SlackDispatchClaimResult,
  SlackDispatchEventRow,
  SlackDispatchEventStore,
  SlackEventKey,
} from './event-store';
import type {
  SlackMentionInput,
  SlackMentionRefusalReason,
  SlackMentionTarget,
} from './link/resolve';
import type { SlackReplyJob } from './reply-publisher';
import {
  isPermanentSlackError,
  isSlackAgentSessionUnavailable,
  isUnknownSlackDelivery,
  SLACK_AGENT_SESSION_PROCESSING,
  slackDispatchMetadata,
  type SlackAgentSessionStatusTarget,
  type SlackApiResult,
  type SlackDispatchMetadata,
} from './web-api';

/** A mention older than this after `event_time` is stale and not sent. */
export const SLACK_DISPATCH_STALE_AFTER_MS = 5 * 60_000;
/** A stale mention older than this posts nothing (a backlog after an outage). */
export const SLACK_DISPATCH_SILENT_AFTER_MS = 60 * 60_000;
/** How long a claim holds. */
export const SLACK_DISPATCH_CLAIM_LEASE_MS = 90_000;
/** The work after the claim; below the lease. */
export const SLACK_DISPATCH_WORK_TIMEOUT_MS = 60_000;
/** The session open and the send together. */
export const SLACK_DISPATCH_SEND_TIMEOUT_MS = 20_000;
/** How often a copy that met a live claim checks it again. */
export const SLACK_DISPATCH_CLAIM_POLL_MS = 2_000;
/** The longest in-handler wait on a Slack 429. */
export const SLACK_DISPATCH_RATE_LIMIT_WAIT_MAX_MS = 3_000;
/** The subscription's dead-letter limit. */
export const SLACK_DISPATCH_MAX_ATTEMPTS = 5;
/** From this attempt, an unreachable computer reads as "needs an update". */
export const SLACK_DISPATCH_OUTDATED_AFTER_ATTEMPT = 3;
/** Each Slack call's own timeout. */
export const SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS = 5_000;

/**
 * The reaction a dispatched follow-up gets, and a mention or DM when the
 * agent-session status can't be set.
 */
export const SLACK_DISPATCH_REACTION = 'eyes';
/** The reaction a stop command gets (CAN-7832). */
export const SLACK_DISPATCH_STOP_REACTION = 'thumbsup';

/** The whole mention text that stops follow-ups (CAN-7832). */
const STOP_COMMAND = /^stop[.!]?$/i;

/** Whether a prepared mention text is the stop command. */
export function isSlackStopCommand(text: string): boolean {
  return STOP_COMMAND.test(text.trim());
}

/** The event types a row may carry; anything else is acked as unsupported. */
const DISPATCHED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'app_mention',
  'message',
  'direct_message',
]);

/** Which kind of Slack message a row is, from its stored `event_type`. */
function dispatchKindOf(eventType: string): SlackDispatchSource {
  if (eventType === 'message') return 'follow_up';
  if (eventType === 'direct_message') return 'direct_message';
  return 'mention';
}

export type SlackSendRefusalClass =
  | 'gate_off'
  | 'gate_unavailable'
  | 'thread_just_closed'
  | 'thread_too_long'
  | 'thread_removed'
  | 'other';

/**
 * The class of a computer's `rejected` reason. The five strings are a
 * contract with the desktop (`@canopy/protocol/remote-control/channels`).
 */
export function classifySlackSendRefusal(
  reason: string | undefined,
): SlackSendRefusalClass {
  switch (reason) {
    case HOSTED_SLACK_REQUESTS_OFF_REFUSAL:
      return 'gate_off';
    case HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL:
      return 'gate_unavailable';
    case SLACK_THREAD_JUST_CLOSED_REFUSAL:
      return 'thread_just_closed';
    case SLACK_THREAD_TOO_LONG_REFUSAL:
      return 'thread_too_long';
    case SLACK_THREAD_REMOVED_REFUSAL:
      return 'thread_removed';
    default:
      return 'other';
  }
}

/** Groups unknown refusals in logs without logging their content. */
function reasonFingerprint(reason: string): {
  reasonLength: number;
  reasonHash: string;
} {
  return {
    reasonLength: reason.length,
    reasonHash: createHash('sha256')
      .update(reason, 'utf8')
      .digest('hex')
      .slice(0, 12),
  };
}

/**
 * The text sent to the Orchestrator: every mention of the bot removed (both
 * `<@BOT>` and `<@BOT|label>`), then Slack's three entities decoded in one
 * pass so nothing is decoded twice, then trimmed. Other mentions and links
 * stay as Slack sent them.
 */
export function prepareSlackMentionText(
  raw: string,
  botUserId: string,
): string {
  const escaped = botUserId.replace(/[^A-Za-z0-9]/g, (char) => `\\${char}`);
  const botMention = new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, 'g');
  return raw
    .replace(botMention, '')
    .replace(/&(amp|lt|gt);/g, (_match, name: string) =>
      name === 'amp' ? '&' : name === 'lt' ? '<' : '>',
    )
    .trim();
}

export interface SlackDispatchContext {
  /** Pub/Sub's delivery attempt; 1 when the subscription doesn't report it. */
  readonly deliveryAttempt: number;
  /** Fires on shutdown: waiters and in-flight work release and nack. */
  readonly signal: AbortSignal;
}

/** The Slack calls the handler makes, token first. Never throw. */
export interface SlackDispatchSlackApi {
  postMessage(
    token: string,
    message: {
      readonly channel: string;
      readonly text: string;
      readonly threadTs?: string;
      readonly metadata?: SlackDispatchMetadata;
    },
  ): Promise<SlackApiResult>;
  postEphemeral(
    token: string,
    message: {
      readonly channel: string;
      readonly user: string;
      readonly text: string;
      readonly threadTs?: string;
    },
  ): Promise<SlackApiResult>;
  addReaction(
    token: string,
    target: {
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    },
  ): Promise<SlackApiResult>;
  /** The agent-session status call (CAN-8124); see `web-api.ts`. */
  setAgentSessionStatus(
    token: string,
    target: SlackAgentSessionStatusTarget,
  ): Promise<SlackApiResult>;
  findBotMessageWithKey(
    token: string,
    target: {
      readonly channel: string;
      readonly threadTs: string;
      readonly botUserId: string;
      readonly key: string;
      /** The mention's `ts`: the greeting is posted after it (CAN-7749). */
      readonly oldest?: string;
    },
  ): Promise<
    'found' | 'not_found' | { readonly error: string; retryAfterMs?: number }
  >;
}

export interface SlackDispatchLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface SlackDispatchDeps {
  readonly events: SlackDispatchEventStore;
  readonly dispatches: SlackDispatchStore;
  readonly notices: SlackSetupNoticeStore;
  /** Follow-up eligibility and the stop command (CAN-7832). */
  readonly followUps: SlackFollowUpDispatchStore;
  resolve(input: SlackMentionInput): Promise<SlackMentionTarget>;
  /**
   * Stamps the Slack connection's last use (`touchConnectionLastUsed`), so
   * External agents shows when Slack last reached the computer. Slack holds
   * no bearer token, so the MCP endpoint never stamps it.
   */
  markConnectionUsed(connectionId: number): Promise<void>;
  openSession(input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  }): Promise<SlackSessionOpenResult>;
  /** `getSlackBotToken`; null when the install is disabled. */
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackDispatchSlackApi;
  publishReply(job: SlackReplyJob): Promise<PublishResult>;
  decryptText(key: SlackEventKey, textEnc: string, keyVersion: string): string;
  readonly copy: SlackCopyContext;
  readonly logger: SlackDispatchLogger;
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh claim token (a UUID). */
  newToken(): string;
}

/** Thrown inside the work when a guarded write finds the claim gone. */
class ClaimLostError extends Error {
  override readonly name = 'ClaimLostError';
}

/** How the claimed work ended. */
type WorkEnd =
  /** Terminal: complete the row with this outcome and ack. */
  | { readonly kind: 'complete'; readonly outcome: string }
  /**
   * Worth a retry. Before the final attempt: release and nack. On it: give up,
   * or complete with `onFinal` when given (no "couldn't reach" status).
   */
  | {
      readonly kind: 'transient';
      readonly cause: string;
      readonly onFinal?: string;
    }
  /** Nack even on the final attempt; the dead letter keeps the job. */
  | { readonly kind: 'nack'; readonly cause: string };

type PostOutcome =
  | 'posted'
  | 'already'
  | 'no_token'
  | 'permanent'
  | 'unknown'
  | 'transient';

const complete = (outcome: string): WorkEnd => ({ kind: 'complete', outcome });
const transient = (cause: string, onFinal?: string): WorkEnd =>
  onFinal === undefined
    ? { kind: 'transient', cause }
    : { kind: 'transient', cause, onFinal };

/** Every outcome this worker writes; each fits `dispatch_outcome` (48). */
export function slackDispatchOutcomes(): readonly string[] {
  const refusals: readonly SlackMentionRefusalReason[] = [
    'slack_unavailable',
    'not_installed',
    'not_linked',
    'team_mismatch',
    'not_enabled',
    'account_inactive',
    'connection_invalid',
    'client_disabled',
    'connection_paused',
    'connection_revoked',
    'connection_expired',
    'desktop_unpaired',
  ];
  const noticed = [
    ...refusals.map((reason) => `refused:${reason}`),
    'refused:desktop_gate_off',
    'refused:desktop_gate_unavailable',
    'refused:desktop_outdated',
  ];
  const posted = [...noticed, 'stale', 'offline', 'send_rejected', 'failed'];
  const suffixes = ['', ':post_failed', ':post_unknown', ':suppressed'];
  return [
    ...posted.flatMap((outcome) => suffixes.map((suffix) => outcome + suffix)),
    'greeting',
    'greeting:post_failed',
    'greeting:post_unknown',
    'duplicate_message',
    'dispatched',
    'follow_up_ineligible',
    'stopped',
  ];
}

interface ResolvedTarget {
  readonly userId: number;
  readonly linkId: number;
  readonly connectionId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly name: string;
  readonly online: boolean;
}

/** One claimed attempt at one event. */
class DispatchRun {
  readonly key: SlackEventKey;
  /**
   * From the row's `event_type`: `message` is a thread follow-up (CAN-7832),
   * `direct_message` a DM to the bot (CAN-8124), `app_mention` a mention.
   */
  readonly kind: SlackDispatchSource;
  /** Where the sender reads what this run posts. */
  readonly surface: SlackCopySurface;
  /** The sender's conversation in this thread. */
  readonly conversation: SlackConversationKey;
  /** Set when the handler stopped waiting: late work must not post. */
  stopped = false;
  sendStarted: boolean;
  resolved: ResolvedTarget | null = null;
  private tokenRead: Promise<SlackBotToken | null> | null = null;

  constructor(
    readonly row: SlackDispatchEventRow,
    readonly token: string,
    readonly attempt: number,
    readonly finalAttempt: boolean,
    readonly context: SlackDispatchContext,
    readonly deps: SlackDispatchDeps,
  ) {
    this.key = { teamId: row.teamId, appId: row.appId, eventId: row.eventId };
    this.kind = dispatchKindOf(row.eventType);
    this.surface = this.kind === 'direct_message' ? 'dm' : 'thread';
    this.conversation = {
      teamId: row.teamId,
      appId: row.appId,
      channelId: row.channelId,
      threadTs: row.threadTs,
      senderUserId: row.senderUserId,
    };
    this.sendStarted = row.dispatchSendStartedAt !== null;
  }

  private guard(): void {
    if (this.stopped || this.context.signal.aborted) throw new ClaimLostError();
  }

  /** The event's bot token, read once; throws to a transient end. */
  botToken(): Promise<SlackBotToken | null> {
    this.tokenRead ??= this.deps.botToken(this.key.teamId, this.key.appId);
    return this.tokenRead;
  }

  /**
   * One Slack call, retried once in the handler after a short 429. A call
   * made under a committed reservation skips the stop guard: this run owns
   * that post, and a retry would find it reserved and stay silent.
   */
  async slackCall(
    call: () => Promise<SlackApiResult>,
    reserved = false,
  ): Promise<SlackApiResult> {
    if (!reserved) this.guard();
    const first = await call();
    if (
      first.ok ||
      first.error !== 'ratelimited' ||
      first.retryAfterMs === undefined ||
      first.retryAfterMs > SLACK_DISPATCH_RATE_LIMIT_WAIT_MAX_MS
    ) {
      return first;
    }
    await this.deps.sleep(first.retryAfterMs, this.context.signal);
    if (!reserved) this.guard();
    return call();
  }

  /** Where an ephemeral goes: in the thread only when the mention was in one. */
  ephemeralThreadTs(): string | undefined {
    return this.row.threadTs !== this.row.messageTs
      ? this.row.threadTs
      : undefined;
  }

  /**
   * Posts under a committed reservation (status or notice): an ephemeral in
   * a channel, an in-thread message in a DM, where only the sender is.
   */
  private postReserved(
    botToken: string,
    text: string,
  ): Promise<SlackApiResult> {
    if (this.kind === 'direct_message') {
      return this.slackCall(
        () =>
          this.deps.slack.postMessage(botToken, {
            channel: this.row.channelId,
            threadTs: this.row.threadTs,
            text,
          }),
        true,
      );
    }
    const threadTs = this.ephemeralThreadTs();
    return this.slackCall(
      () =>
        this.deps.slack.postEphemeral(botToken, {
          channel: this.row.channelId,
          user: this.row.senderUserId,
          text,
          ...(threadTs === undefined ? {} : { threadTs }),
        }),
      true,
    );
  }

  private classifyFailure(
    result: SlackApiResult,
  ): 'posted' | 'permanent' | 'unknown' | 'transient' {
    if (result.ok) return 'posted';
    if (isUnknownSlackDelivery(result.error)) return 'unknown';
    if (isPermanentSlackError(result.error)) return 'permanent';
    return 'transient';
  }

  /** A status, at most once per event (`statusPostedAt`). */
  async postStatus(text: string): Promise<PostOutcome> {
    const botToken = await this.botToken();
    if (botToken === null) return 'no_token';
    this.guard();
    const stampedAt = this.deps.now();
    const reserved = await this.deps.events.reserveStatusPost(
      this.key,
      this.token,
      stampedAt,
    );
    if (reserved === 'claim_lost') throw new ClaimLostError();
    if (reserved === 'already_posted') return 'already';
    const outcome = this.classifyFailure(
      await this.postReserved(botToken.botToken, text),
    );
    if (outcome === 'transient' || outcome === 'permanent') {
      await this.deps.events.clearStatusPost(this.key, this.token, stampedAt);
    }
    return outcome;
  }

  /**
   * A setup notice, at most one per sender per 24 hours in a channel. In a DM
   * it is a status under the per-event reservation and never suppressed: an
   * unlinked sender would otherwise hear nothing in a one-on-one conversation.
   */
  async postNotice(
    text: string,
    reason: string,
  ): Promise<PostOutcome | 'suppressed'> {
    if (this.kind === 'direct_message') return this.postStatus(text);
    const botToken = await this.botToken();
    if (botToken === null) return 'no_token';
    this.guard();
    const noticeKey = {
      teamId: this.key.teamId,
      appId: this.key.appId,
      slackUserId: this.row.senderUserId,
    };
    const sentAt = this.deps.now();
    const reservation = await this.deps.notices.reserve(
      noticeKey,
      reason,
      sentAt,
    );
    if (!reservation.reserved) return 'suppressed';
    const outcome = this.classifyFailure(
      await this.postReserved(botToken.botToken, text),
    );
    if (outcome === 'transient' || outcome === 'permanent') {
      await this.deps.notices.revert(noticeKey, sentAt, reservation.previous);
    }
    return outcome;
  }

  /** The greeting, exactly once: tagged with a key a retry reads back. */
  async postGreeting(): Promise<WorkEnd> {
    const botToken = await this.botToken();
    if (botToken === null) return complete('refused:not_installed');
    const key = `${this.key.teamId}/${this.key.appId}/${this.key.eventId}:greeting`;
    // On the first claim nothing can have posted it yet.
    if (this.attempt > 1) {
      this.guard();
      let found = await this.deps.slack.findBotMessageWithKey(
        botToken.botToken,
        {
          channel: this.row.channelId,
          threadTs: this.row.threadTs,
          botUserId: botToken.botUserId,
          key,
          oldest: this.row.messageTs,
        },
      );
      if (
        typeof found === 'object' &&
        found.error === 'ratelimited' &&
        found.retryAfterMs !== undefined &&
        found.retryAfterMs <= SLACK_DISPATCH_RATE_LIMIT_WAIT_MAX_MS
      ) {
        await this.deps.sleep(found.retryAfterMs, this.context.signal);
        this.guard();
        found = await this.deps.slack.findBotMessageWithKey(botToken.botToken, {
          channel: this.row.channelId,
          threadTs: this.row.threadTs,
          botUserId: botToken.botUserId,
          key,
          oldest: this.row.messageTs,
        });
      }
      if (found === 'found') return complete('greeting');
      if (typeof found === 'object') {
        if (isPermanentSlackError(found.error)) {
          this.deps.logger.error('slack_dispatch.post_failed', {
            ...this.logIds(),
            post: 'greeting_read',
            slackError: found.error,
          });
          return complete('greeting:post_failed');
        }
        return transient('greeting_read_failed', 'greeting:post_failed');
      }
    }
    const result = await this.slackCall(() =>
      this.deps.slack.postMessage(botToken.botToken, {
        channel: this.row.channelId,
        threadTs: this.row.threadTs,
        text: greetingText(
          this.key.eventId,
          this.row.senderUserId,
          this.surface,
        ),
        metadata: slackDispatchMetadata(key),
      }),
    );
    const outcome = this.classifyFailure(result);
    if (outcome === 'posted') return complete('greeting');
    if (outcome === 'permanent') {
      this.deps.logger.error('slack_dispatch.post_failed', {
        ...this.logIds(),
        post: 'greeting',
        slackError: result.ok ? undefined : result.error,
      });
      return complete('greeting:post_failed');
    }
    // Unknown delivery: the retry reads back before posting again.
    return transient(
      outcome === 'unknown' ? 'greeting_unknown' : 'greeting_failed',
      outcome === 'unknown' ? 'greeting:post_unknown' : 'greeting:post_failed',
    );
  }

  logIds(): Record<string, unknown> {
    return {
      teamId: this.key.teamId,
      appId: this.key.appId,
      eventId: this.key.eventId,
      deliveryAttempt: this.context.deliveryAttempt,
      dispatchAttempt: this.attempt,
    };
  }

  /** Maps a post's result to the run's end, for `outcome`. */
  endAfterPost(
    post: PostOutcome | 'suppressed',
    outcome: string,
    postKind: string,
  ): WorkEnd {
    switch (post) {
      case 'posted':
      case 'already':
        return complete(outcome);
      case 'suppressed':
        return complete(`${outcome}:suppressed`);
      case 'no_token':
        return complete('refused:not_installed');
      case 'permanent':
        this.deps.logger.error('slack_dispatch.post_failed', {
          ...this.logIds(),
          post: postKind,
        });
        return complete(`${outcome}:post_failed`);
      case 'unknown':
        this.deps.logger.warn('slack_dispatch.post_unknown', {
          ...this.logIds(),
          post: postKind,
        });
        return complete(`${outcome}:post_unknown`);
      case 'transient':
        return transient(`${postKind}_post_failed`);
    }
  }

  async status(
    text: string,
    outcome: string,
    postKind: string,
  ): Promise<WorkEnd> {
    return this.endAfterPost(await this.postStatus(text), outcome, postKind);
  }

  async notice(
    notice: Parameters<typeof setupNoticeText>[1],
    reason: string,
    outcome: string,
  ): Promise<WorkEnd> {
    return this.endAfterPost(
      await this.postNotice(
        setupNoticeText(this.deps.copy, notice, this.surface),
        reason,
      ),
      outcome,
      'setup_notice',
    );
  }
}

/** The notice for a resolver refusal, or null when nothing is sent. */
function noticeForRefusal(
  target: Extract<SlackMentionTarget, { ok: false }>,
): Parameters<typeof setupNoticeText>[1] | null {
  switch (target.reason) {
    case 'not_linked':
    case 'team_mismatch':
      return { kind: 'connect' };
    case 'connection_revoked':
    case 'connection_expired':
    case 'connection_invalid':
    case 'desktop_unpaired':
      return { kind: 'reconnect' };
    case 'connection_paused':
      return {
        kind: 'paused',
        connectionExternalId: target.connectionExternalId,
      };
    case 'not_enabled':
    case 'client_disabled':
      return { kind: 'not_available' };
    // No trusted app or install means no token to post with, and an
    // inactive account isn't told why.
    case 'slack_unavailable':
    case 'not_installed':
    case 'account_inactive':
      return null;
  }
}

type OpenRefusalAction =
  | { readonly kind: 'offline' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'unreachable' }
  | {
      readonly kind: 'notice';
      readonly notice: Exclude<SlackSetupNoticeKind, 'paused'>;
      readonly outcome: string;
    }
  | { readonly kind: 'hard_failure' };

/** Exhaustive: a new admission code fails to compile until it has a row. */
function openRefusalAction(code: SlackSessionRefusal): OpenRefusalAction {
  switch (code) {
    case 'host_offline':
      return { kind: 'offline' };
    case 'host_unreachable':
      return { kind: 'unreachable' };
    case 'host_unsupported':
      return {
        kind: 'notice',
        notice: 'update',
        outcome: 'refused:desktop_outdated',
      };
    case 'hosted_capacity':
    case 'entitlement_unavailable':
      return { kind: 'transient' };
    case 'remote_not_paired':
      return {
        kind: 'notice',
        notice: 'reconnect',
        outcome: 'refused:desktop_unpaired',
      };
    case 'personal_account_required':
    case 'entitlement_denied':
    case 'device_relay_not_configured':
      return { kind: 'hard_failure' };
  }
}

type SendAttempt =
  | { readonly kind: 'reply'; readonly reply: SlackOrchestratorSendReply }
  | { readonly kind: 'refused'; readonly code: SlackSessionRefusal }
  | { readonly kind: 'failed' };

/**
 * Opens the session and sends, bounded by the send timeout. `release` runs
 * exactly once on every path, including an open that settles late. An open
 * that settles after the timeout never sends: the attempt already ended.
 */
async function sendWithTimeout(
  run: DispatchRun,
  target: ResolvedTarget,
  text: string,
): Promise<SendAttempt> {
  const { deps } = run;
  let timedOut = false;
  const attempt = (async (): Promise<SendAttempt> => {
    const opened = await deps.openSession({
      userId: target.userId,
      relayDeviceId: target.relayDeviceId,
      online: target.online,
    });
    if (!opened.ok) return { kind: 'refused', code: opened.code };
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      opened.release();
    };
    try {
      if (timedOut || run.stopped || run.context.signal.aborted) {
        return { kind: 'failed' };
      }
      const reply = await opened.session.send({
        commandId: slackDispatchCommandId(run.key),
        chatId: slackTabChatId({
          teamId: run.row.teamId,
          channelId: run.row.channelId,
          threadTs: run.row.threadTs,
          senderUserId: run.row.senderUserId,
        }),
        userMessageId: slackUserMessageId({
          teamId: run.row.teamId,
          channelId: run.row.channelId,
          messageTs: run.row.messageTs,
        }),
        text,
      });
      return { kind: 'reply', reply };
    } finally {
      release();
    }
  })().catch((): SendAttempt => ({ kind: 'failed' }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<SendAttempt>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ kind: 'failed' });
    }, SLACK_DISPATCH_SEND_TIMEOUT_MS);
  });
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A failed stamp is logged and never fails the dispatch. */
async function markConnectionUsed(
  run: DispatchRun,
  connectionId: number,
): Promise<void> {
  try {
    await run.deps.markConnectionUsed(connectionId);
  } catch (error) {
    run.deps.logger.warn('slack_dispatch.last_used_failed', {
      ...run.logIds(),
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

/** Adds 👀: one try; a failure is logged, never fatal. */
async function addPendingReaction(run: DispatchRun): Promise<void> {
  const { deps } = run;
  try {
    const botToken = await run.botToken();
    if (botToken !== null && !run.stopped) {
      const reacted = await deps.slack.addReaction(botToken.botToken, {
        channel: run.row.channelId,
        timestamp: run.row.messageTs,
        name: SLACK_DISPATCH_REACTION,
      });
      if (!reacted.ok) {
        deps.logger.warn('slack_dispatch.reaction_failed', {
          ...run.logIds(),
          slackError: reacted.error,
        });
      }
    }
  } catch {
    deps.logger.warn('slack_dispatch.reaction_failed', {
      ...run.logIds(),
      slackError: 'token_unavailable',
    });
  }
}

/**
 * Sets the thread's agent-session status to `processing` (CAN-8124): one
 * try, never retried. Any failure, a timeout or `ratelimited` included, is
 * logged with its Slack error code only and falls back to 👀. A call that
 * timed out may still have landed; the reply worker clears both.
 */
async function setProcessingStatus(
  run: DispatchRun,
  title: string | null,
): Promise<void> {
  const { deps } = run;
  let slackError: string;
  try {
    const botToken = await run.botToken();
    if (botToken === null || run.stopped) return;
    const target: SlackAgentSessionStatusTarget = {
      channel: run.row.channelId,
      threadTs: run.row.threadTs,
      status: SLACK_AGENT_SESSION_PROCESSING,
      ...(title === null ? {} : { title }),
    };
    const result = await deps.slack.setAgentSessionStatus(
      botToken.botToken,
      target,
    );
    if (result.ok) return;
    slackError = result.error;
  } catch {
    slackError = 'status_threw';
  }
  const meta = { ...run.logIds(), slackError };
  // Expected on a free plan or with the agent view off.
  if (isSlackAgentSessionUnavailable(slackError)) {
    deps.logger.info('slack_dispatch.status_failed', meta);
  } else {
    deps.logger.warn('slack_dispatch.status_failed', meta);
  }
  if (run.stopped) return;
  await addPendingReaction(run);
}

/**
 * Step 11: record the mapping, set the pending signal, publish the reply
 * job. `statusTitle` names a DM's new agent session; null sends none.
 */
async function recordAndHandOff(
  run: DispatchRun,
  mapping: SlackMentionDispatchInsert | null,
  statusTitle: string | null = null,
): Promise<WorkEnd> {
  const { deps } = run;
  let inserted: SlackMappingInsertResult | null = null;
  if (mapping !== null) {
    inserted = await deps.dispatches.insertMapping(run.key, run.token, mapping);
    if (inserted === 'claim_lost') throw new ClaimLostError();
    if (inserted === 'duplicate_message') return complete('duplicate_message');
  }
  if (run.kind === 'follow_up') {
    // A follow-up keeps the quiet 👀 on every handoff (CAN-7832).
    await addPendingReaction(run);
  } else if (inserted === 'inserted' && !run.stopped) {
    // Only the first handoff: on a resend the reply worker may already have
    // posted, and a late status or 👀 would never be cleared.
    await setProcessingStatus(run, statusTitle);
  }
  if (run.stopped || run.context.signal.aborted) throw new ClaimLostError();
  const published = await deps.publishReply({
    schemaVersion: 1,
    teamId: run.key.teamId,
    appId: run.key.appId,
    eventId: run.key.eventId,
  });
  if (published.status !== 'published') {
    return { kind: 'nack', cause: `reply_publish_${published.status}` };
  }
  return complete('dispatched');
}

/**
 * Step 4b: a mention whose whole text is "stop" (CAN-7832). Best effort on
 * the token and the text: when either is unavailable it answers null and
 * step 8 handles the mention exactly as before. The answer never says
 * whether there was a conversation to stop.
 */
async function stopCommand(run: DispatchRun): Promise<WorkEnd | null> {
  const { deps, row } = run;
  if (row.textEnc === null || row.keyVersion === null) return null;
  let botToken: SlackBotToken | null;
  let text: string;
  try {
    botToken = await run.botToken();
    if (botToken === null) return null;
    text = prepareSlackMentionText(
      deps.decryptText(run.key, row.textEnc, row.keyVersion),
      botToken.botUserId,
    );
  } catch {
    return null;
  }
  if (!isSlackStopCommand(text)) return null;
  if (run.stopped || run.context.signal.aborted) throw new ClaimLostError();
  // A throw fails the attempt for a retry, before the 👍.
  await deps.followUps.stopConversation(
    run.conversation,
    row.messageTs,
    deps.now(),
  );
  // The 👍: one try; a failure is logged, never fatal.
  try {
    if (!run.stopped) {
      const reacted = await deps.slack.addReaction(botToken.botToken, {
        channel: row.channelId,
        timestamp: row.messageTs,
        name: SLACK_DISPATCH_STOP_REACTION,
      });
      if (!reacted.ok && reacted.error !== 'already_reacted') {
        deps.logger.warn('slack_dispatch.reaction_failed', {
          ...run.logIds(),
          slackError: reacted.error,
        });
      }
    }
  } catch {
    deps.logger.warn('slack_dispatch.reaction_failed', {
      ...run.logIds(),
      slackError: 'reaction_threw',
    });
  }
  return complete('stopped');
}

/** Steps 4 to 11 under a held claim. */
async function runClaimed(run: DispatchRun): Promise<WorkEnd> {
  const { deps, row } = run;
  // 4. Already sent before a crash: hand off without resending.
  if ((await deps.dispatches.findByEvent(run.key)) !== null) {
    return recordAndHandOff(run, null);
  }

  // 4a. A follow-up re-checks its eligibility: a stop may have landed after
  // the endpoint checked. Once a send started the computer may hold the
  // turn, and its dedupe makes the resend safe. A throw retries.
  if (run.kind === 'follow_up' && !run.sendStarted) {
    const eligible = await deps.followUps.isEligible(run.conversation, {
      messageTs: row.messageTs,
      eventTime: row.eventTime,
    });
    if (!eligible) return complete('follow_up_ineligible');
  }

  // 4b. A mention that is the stop command: no resolve, no send. A DM that
  // says "stop" is ordinary text.
  if (run.kind === 'mention' && !run.sendStarted) {
    const stopped = await stopCommand(run);
    if (stopped !== null) return stopped;
  }

  // 5. Resolve the row's own sender, and nobody else.
  const target = await deps.resolve({
    appId: row.appId,
    installTeamId: row.teamId,
    userTeamId: row.senderTeamId ?? row.teamId,
    slackUserId: row.senderUserId,
    enterpriseId: row.enterpriseId,
  });
  if (target.ok) {
    run.resolved = {
      userId: target.userId,
      linkId: target.linkId,
      connectionId: target.connection.id,
      remoteId: target.desktop.remoteId,
      relayDeviceId: target.desktop.relayDeviceId,
      name: target.desktop.name,
      online: target.desktop.online,
    };
  }

  // 6. Stale, unless a send already started: then the computer dedupes.
  if (!run.sendStarted) {
    const age = deps.now().getTime() - row.eventTime.getTime();
    if (age > SLACK_DISPATCH_STALE_AFTER_MS) {
      // A follow-up didn't address the bot: a late one stays quiet.
      if (
        run.kind !== 'follow_up' &&
        target.ok &&
        age < SLACK_DISPATCH_SILENT_AFTER_MS
      ) {
        return run.status(staleStatusText(run.surface), 'stale', 'stale');
      }
      return complete('stale');
    }
  }

  // 7. Refused by the resolver.
  if (!target.ok) {
    const outcome = `refused:${target.reason}`;
    // A follow-up gets no setup notice; the next mention does.
    const notice = run.kind === 'follow_up' ? null : noticeForRefusal(target);
    if (notice === null) {
      deps.logger.info('slack_dispatch.refused_silently', {
        ...run.logIds(),
        reason: target.reason,
      });
      return complete(outcome);
    }
    return run.notice(notice, target.reason, outcome);
  }
  const resolved = run.resolved;
  if (resolved === null) return transient('unresolved');

  // 8. The text.
  const botToken = await run.botToken();
  if (botToken === null) return complete('refused:not_installed');
  let raw = '';
  if (row.textEnc !== null && row.keyVersion !== null) {
    try {
      raw = deps.decryptText(run.key, row.textEnc, row.keyVersion);
    } catch {
      return transient('decrypt_failed');
    }
  }
  const prepared = prepareSlackMentionText(raw, botToken.botUserId);
  if (prepared === '') {
    // The endpoint drops an empty follow-up; never greet one.
    if (run.kind === 'follow_up') return complete('follow_up_ineligible');
    // A file with no text is the request itself. Retention clears the text
    // but keeps the count; such a row is stale long before then, so only a
    // started send reaches here, and the computer dedupes that resend by its
    // message ID.
    if (row.fileCount === 0) return run.postGreeting();
  }
  const body = withSlackContextNotes(prepared, {
    // A DM's earlier messages are already in its tab, and a follow-up only
    // continues a conversation the tab holds.
    threadReply: run.kind === 'mention' && row.threadTs !== row.messageTs,
    fileCount: row.fileCount,
  });
  const text =
    run.kind === 'follow_up'
      ? slackFollowUpText(body)
      : run.kind === 'direct_message'
        ? slackDirectMessageText(body)
        : body;
  // Only a DM's root names its session; Slack ignores a later title anyway.
  // A file-only DM has no text to title it, so Slack's default stays.
  const statusTitle =
    run.kind === 'direct_message' && row.threadTs === row.messageTs
      ? slackSessionTitle(prepared)
      : null;

  // 9. Offline.
  if (!resolved.online) {
    return run.status(
      offlineStatusText(deps.copy, resolved.name, run.surface),
      'offline',
      'offline',
    );
  }

  // 10. Send.
  if (
    (await deps.events.markSendStarted(run.key, run.token, deps.now())) ===
    'claim_lost'
  ) {
    throw new ClaimLostError();
  }
  run.sendStarted = true;
  const sent = await sendWithTimeout(run, resolved, text);
  if (sent.kind === 'failed') return transient('send_unknown');
  if (sent.kind === 'refused') {
    const action = openRefusalAction(sent.code);
    switch (action.kind) {
      case 'offline':
        return run.status(
          offlineStatusText(deps.copy, resolved.name, run.surface),
          'offline',
          'offline',
        );
      case 'transient':
        return transient(`open_${sent.code}`);
      case 'unreachable':
        if (run.attempt < SLACK_DISPATCH_OUTDATED_AFTER_ATTEMPT) {
          return transient('open_host_unreachable');
        }
        return run.notice(
          { kind: 'update' },
          'desktop_outdated',
          'refused:desktop_outdated',
        );
      case 'notice':
        return run.notice(
          { kind: action.notice },
          action.outcome.replace(/^refused:/, ''),
          action.outcome,
        );
      case 'hard_failure':
        deps.logger.error('slack_dispatch.open_refused', {
          ...run.logIds(),
          code: sent.code,
        });
        return run.status(gaveUpStatusText(run.surface), 'failed', 'gave_up');
    }
  }
  const reply = sent.reply;
  switch (reply.outcome) {
    case 'applied':
    case 'already_applied': {
      // Stamped after the mapping, so the stamp never delays it.
      const end = await recordAndHandOff(
        run,
        {
          userId: resolved.userId,
          slackAccountLinkId: resolved.linkId,
          remoteId: resolved.remoteId,
          relayDeviceId: resolved.relayDeviceId,
          chatId: slackTabChatId({
            teamId: row.teamId,
            channelId: row.channelId,
            threadTs: row.threadTs,
            senderUserId: row.senderUserId,
          }),
          userMessageId: slackUserMessageId({
            teamId: row.teamId,
            channelId: row.channelId,
            messageTs: row.messageTs,
          }),
          worktreeId: reply.worktreeId ?? null,
          delivery: reply.delivery ?? null,
          sentAt: deps.now(),
          source: run.kind,
        },
        statusTitle,
      );
      await markConnectionUsed(run, resolved.connectionId);
      return end;
    }
    case 'conflict':
      return transient('send_conflict');
    case 'not_found':
      return run.status(
        threadRefusedStatusText(run.surface),
        'send_rejected',
        'thread',
      );
    case 'rejected': {
      const refusal = classifySlackSendRefusal(reply.reason);
      switch (refusal) {
        case 'gate_off':
          return run.notice(
            { kind: 'gate_off' },
            'desktop_gate_off',
            'refused:desktop_gate_off',
          );
        case 'gate_unavailable':
          return run.notice(
            { kind: 'not_available' },
            'desktop_gate_unavailable',
            'refused:desktop_gate_unavailable',
          );
        case 'thread_just_closed':
          return transient('send_thread_just_closed');
        case 'thread_too_long':
        case 'thread_removed':
          return run.status(
            threadRefusedStatusText(run.surface),
            'send_rejected',
            'thread',
          );
        case 'other':
          deps.logger.error('slack_dispatch.send_rejected', {
            ...run.logIds(),
            refusal,
            ...reasonFingerprint(reply.reason ?? ''),
          });
          return run.status(
            desktopRefusedStatusText(deps.copy, run.surface),
            'send_rejected',
            'desktop_refused',
          );
      }
    }
    // An outcome this worker doesn't know; the retry resends the same IDs.
    default:
      return transient('send_outcome_unknown');
  }
}

async function runClaimedSafely(run: DispatchRun): Promise<WorkEnd | 'lost'> {
  try {
    return await runClaimed(run);
  } catch (error) {
    if (error instanceof ClaimLostError) return 'lost';
    return transient(
      error instanceof Error && error.name === 'SlackBotTokenRefreshError'
        ? 'bot_token_refresh_failed'
        : 'error',
    );
  }
}

/** Resolves on timeout or abort, whichever comes first. */
function stopSignal(
  signal: AbortSignal,
  ms: number,
): { promise: Promise<'timeout' | 'aborted'>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const promise = new Promise<'timeout' | 'aborted'>((resolve) => {
    if (signal.aborted) {
      resolve('aborted');
      return;
    }
    timer = setTimeout(() => resolve('timeout'), ms);
    onAbort = () => resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    promise,
    cancel: () => {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    },
  };
}

async function releaseQuietly(run: DispatchRun): Promise<void> {
  try {
    await run.deps.events.release(run.key, run.token);
  } catch {
    run.deps.logger.warn('slack_dispatch.release_failed', run.logIds());
  }
}

async function completeRun(
  run: DispatchRun,
  outcome: string,
  startedAt: number,
): Promise<'ack' | 'nack'> {
  const { deps } = run;
  let written: 'ok' | 'claim_lost';
  try {
    written = await deps.events.complete(
      run.key,
      run.token,
      outcome,
      deps.now(),
    );
  } catch {
    deps.logger.error('slack_dispatch.complete_failed', {
      ...run.logIds(),
      outcome,
    });
    await releaseQuietly(run);
    return 'nack';
  }
  if (written === 'claim_lost') return 'nack';
  if (
    run.sendStarted &&
    outcome !== 'dispatched' &&
    outcome !== 'duplicate_message'
  ) {
    deps.logger.error('slack_dispatch.possible_orphan_turn', {
      ...run.logIds(),
      outcome,
    });
  }
  deps.logger.info('slack_dispatch.completed', {
    ...run.logIds(),
    outcome,
    durationMs: deps.now().getTime() - startedAt,
  });
  return 'ack';
}

/** The final attempt's transient end: tell a resolved sender, then complete. */
async function giveUp(
  run: DispatchRun,
  end: Extract<WorkEnd, { kind: 'transient' }>,
  startedAt: number,
): Promise<'ack' | 'nack'> {
  const { deps } = run;
  deps.logger.error('slack_dispatch.giving_up', {
    ...run.logIds(),
    cause: end.cause,
  });
  if (end.onFinal !== undefined)
    return completeRun(run, end.onFinal, startedAt);
  let outcome = 'failed';
  if (run.resolved !== null && !run.context.signal.aborted) {
    try {
      const posted = await run.postStatus(gaveUpStatusText(run.surface));
      outcome =
        posted === 'posted' || posted === 'already'
          ? 'failed'
          : posted === 'unknown'
            ? 'failed:post_unknown'
            : 'failed:post_failed';
    } catch (error) {
      if (error instanceof ClaimLostError) return 'nack';
      outcome = 'failed:post_failed';
    }
  }
  return completeRun(run, outcome, startedAt);
}

/**
 * Handles one dispatch job: `ack` when the event is settled (or never will
 * be), `nack` to redeliver. Never throws.
 */
export async function handleSlackDispatchJob(
  job: SlackDispatchJob | null,
  context: SlackDispatchContext,
  deps: SlackDispatchDeps,
): Promise<'ack' | 'nack'> {
  const startedAt = deps.now().getTime();
  // 1. The job.
  if (job === null) {
    deps.logger.warn('slack_dispatch.malformed_job', {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'ack';
  }
  const key = { teamId: job.teamId, appId: job.appId, eventId: job.eventId };
  const ids = { ...key, deliveryAttempt: context.deliveryAttempt };

  // 2. The row.
  let row: SlackDispatchEventRow | null;
  try {
    row = await deps.events.load(key);
  } catch {
    deps.logger.warn('slack_dispatch.load_failed', ids);
    return 'nack';
  }
  if (
    row === null ||
    row.abandonedAt !== null ||
    row.dispatchCompletedAt !== null
  ) {
    deps.logger.info('slack_dispatch.skipped', {
      ...ids,
      state: row === null ? 'missing' : 'settled',
    });
    return 'ack';
  }
  // The row is the authority on the event type: the endpoint wrote it after
  // every filter, and a job without the attribute reads as `app_mention`.
  if (!DISPATCHED_EVENT_TYPES.has(row.eventType)) {
    deps.logger.warn('slack_dispatch.unsupported_event', ids);
    return 'ack';
  }
  if (job.eventType !== row.eventType) {
    deps.logger.warn('slack_dispatch.event_type_mismatch', ids);
  }

  // 3. The claim. A copy that meets a live claim waits; it never acks an
  // uncompleted row, because after a crash it may be the only copy left.
  let claimed: { token: string; attempts: number } | null = null;
  let waitUntil: number | null = null;
  while (claimed === null) {
    if (context.signal.aborted) return 'nack';
    const token = deps.newToken();
    let claim: SlackDispatchClaimResult;
    try {
      claim = await deps.events.claim(
        key,
        token,
        SLACK_DISPATCH_CLAIM_LEASE_MS,
      );
    } catch {
      deps.logger.warn('slack_dispatch.claim_failed', ids);
      return 'nack';
    }
    if (claim.ok) {
      claimed = { token: claim.token, attempts: claim.attempts };
      break;
    }
    if (claim.reason === 'completed') return 'ack';
    const now = deps.now().getTime();
    waitUntil ??= now + claim.remainingMs + 1_000;
    if (now >= waitUntil) {
      deps.logger.warn('slack_dispatch.claim_held', ids);
      return 'nack';
    }
    await deps.sleep(
      Math.min(SLACK_DISPATCH_CLAIM_POLL_MS, waitUntil - now),
      context.signal,
    );
  }

  // Reload under the claim: another copy may have stamped the send or a
  // status after the first read, even when this copy claimed at once.
  try {
    row = await deps.events.load(key);
  } catch {
    row = null;
  }
  if (row === null) {
    await deps.events.release(key, claimed.token).catch(() => undefined);
    return 'nack';
  }

  const attempt = Math.max(context.deliveryAttempt, claimed.attempts);
  const run = new DispatchRun(
    row,
    claimed.token,
    attempt,
    attempt >= SLACK_DISPATCH_MAX_ATTEMPTS,
    context,
    deps,
  );

  const stop = stopSignal(context.signal, SLACK_DISPATCH_WORK_TIMEOUT_MS);
  const work = runClaimedSafely(run);
  const end = await Promise.race([work, stop.promise]);
  stop.cancel();
  if (end === 'timeout' || end === 'aborted') {
    run.stopped = true;
    deps.logger.warn('slack_dispatch.stopped', { ...run.logIds(), cause: end });
    await releaseQuietly(run);
    return 'nack';
  }
  if (end === 'lost') {
    deps.logger.warn('slack_dispatch.claim_lost', run.logIds());
    return 'nack';
  }
  switch (end.kind) {
    case 'complete':
      return completeRun(run, end.outcome, startedAt);
    case 'nack':
      deps.logger.warn('slack_dispatch.retrying', {
        ...run.logIds(),
        cause: end.cause,
      });
      await releaseQuietly(run);
      return 'nack';
    case 'transient':
      if (!run.finalAttempt) {
        deps.logger.warn('slack_dispatch.retrying', {
          ...run.logIds(),
          cause: end.cause,
        });
        await releaseQuietly(run);
        return 'nack';
      }
      return giveUp(run, end, startedAt);
  }
}
