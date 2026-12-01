// ---------------------------------------------------------------------------
// The Slack reply consumer (CAN-7608). One job names one dispatched mention by
// its Slack triple (`slack_mention_dispatches`, written by CAN-7607 once the
// computer acknowledged the send). Each delivery is one bounded attempt: it
// waits a short while for the dispatched Orchestrator turn, reads its final
// answer (from a tab the desktop auto-closed too) and posts at most one reply
// or one terminal status in the thread. Nothing is held between attempts;
// Pub/Sub's redelivery is the poll.
//
// Replay safety: one final slot per event holds the reply or exactly one
// terminal status, and the first kind reserved sticks. A post is reserved
// (restamped before a re-send) and confirmed after; a copy that finds a
// reservation without a confirmation reads the thread for the keyed message
// before it re-sends. Zero or one post is acceptable; two is not.
//
// Consent: no new post and no computer read happens before the sender's link
// re-resolves to the same link and computer as the mapping. A changed link
// ends the row with no post. A gate that reads off (or unavailable) retries
// without reading the computer and ends at the deadline with no post.
//
// Thread follow-ups (CAN-7832): a follow-up row whose turn answers with
// exactly the no-reply marker posts nothing (or only its task handoff note),
// removes 👀 and never confirms the final slot, so the follow-up window is
// not extended. A mention or DM row never honors the marker.
//
// Direct messages (CAN-8124): a `direct_message` row is answered like a
// mention, but nothing it posts starts with the sender's mention.
//
// Pending signals: after a reply the bot only removes 👀 (there is no ✅;
// the reply is the signal). A mention or DM row also sets the thread's
// agent-session status back to `active` (`releaseStatus`), best effort, at
// its first release point: completion, a confirmed approval, or a confirmed
// acknowledgment that promised a result. The status belongs to the thread,
// so it is released only when no other row of the thread still holds it.
// Each row's own release is written before that check runs, so two rows
// finishing at once never both skip. A failed status call never changes the
// outcome or the ack.
//
// Results after an acknowledgment: when the turn armed a completion watcher
// on work it started (a `DispatchAction` receipt listing a watcher it
// created), its
// final reply is an acknowledgment and the row stays open. Later attempts
// claim the first unclaimed watcher-fired turn after it in the tab and post
// that turn's answer once in the result slot, with the same reservation and
// read-back as the final post; 👀 is removed only then. The 2-hour deadline
// still bounds the row: a result that hasn't come by then posts the deadline
// status in the result slot.
//
// Logs carry IDs, attempt counts, outcomes, turn states and refusal codes
// only: never text, tokens, or Slack user or channel IDs. A failed status
// call logs its Slack error code only, and nothing when the agent view is
// just unavailable.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  waitForOrchestratorReply,
  watcherResultCandidates,
  type SlackOrchestratorSession,
  type SlackOrchestratorWaitResult,
  type SlackSessionOpenResult,
  type SlackSessionRefusal,
} from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import type { SlackBotToken } from './bot-token';
import type { SlackCopyContext, SlackCopySurface } from './dispatch-copy';
import type { SlackEventKey } from './event-store';
import type {
  SlackMentionInput,
  SlackMentionRefusalReason,
  SlackMentionTarget,
} from './link/resolve';
import {
  approvalStatusText,
  deadlineStatusText,
  handoffNoteText,
  notFoundStatusText,
  replyPrefix,
  truncationNoteText,
  turnStoppedStatusText,
} from './reply-copy';
import {
  finalAnswerText,
  findArmedResultWatcher,
  findTaskHandoff,
  formatSlackReplyBody,
  isSlackNoReplyAnswer,
} from './reply-format';
import type { SlackReplyJob } from './reply-publisher';
import type {
  SlackReplyClaimResult,
  SlackReplyFinalKind,
  SlackReplyResultKind,
  SlackReplyRow,
  SlackReplyStore,
  SlackReplyWrite,
} from './reply-store';
import {
  isPermanentSlackError,
  isSlackAgentSessionUnavailable,
  isUnknownSlackDelivery,
  SLACK_AGENT_SESSION_ACTIVE,
  slackDispatchMetadata,
  type SlackAgentSessionStatusTarget,
  type SlackApiResult,
  type SlackDispatchMetadata,
  type SlackKeyedMessageResult,
  type SlackKeyedMessageTarget,
} from './web-api';

/** How long one attempt waits for the turn to settle. */
export const SLACK_REPLY_WAIT_BUDGET_MS = 45_000;
/** How long the session open may take. */
export const SLACK_REPLY_OPEN_TIMEOUT_MS = 20_000;
/** The whole attempt's bound. */
export const SLACK_REPLY_WORK_TIMEOUT_MS = 90_000;
/** Longer than the work timeout, so a running copy never loses its claim. */
export const SLACK_REPLY_CLAIM_LEASE_MS = 150_000;
/** No wait ends past this offset into the attempt; the rest is for posting. */
export const SLACK_REPLY_WAIT_WINDOW_MS = 65_000;
/** How often a waiting row re-reads the tab for its result turn. */
export const SLACK_REPLY_RESULT_POLL_MS = 10_000;
/** The overall deadline, from `sent_at`. */
export const SLACK_REPLY_DEADLINE_MS = 2 * 60 * 60_000;
/** The backstop on Pub/Sub's own counter; `reply_attempts` is diagnostic. */
export const SLACK_REPLY_ATTEMPT_CUTOFF = 95;
/** A row with no reservation this far past `sent_at` expires silently. */
export const SLACK_REPLY_EXPIRY_MS = 3 * 60 * 60_000;
/** How long a turn the computer can't find may still appear. */
export const SLACK_REPLY_NOT_FOUND_GRACE_MS = 10 * 60_000;
/**
 * No read-back sooner than this after the latest send. It must exceed the
 * longest a send stopped mid-flight can still run (two 5 s calls around one
 * 3 s rate-limit wait, about 13 s), or a read could miss a post still landing.
 */
export const SLACK_REPLY_READBACK_FLOOR_MS = 20_000;
/** The read-back window around the latest send. */
export const SLACK_REPLY_READBACK_BEFORE_MS = 60_000;
export const SLACK_REPLY_READBACK_AFTER_MS = 120_000;
/** Slack's strict `conversations.replies` tier: 15 a page. */
export const SLACK_REPLY_READBACK_PAGE_LIMIT = 15;
export const SLACK_REPLY_READBACK_MAX_PAGES = 2;
/** A 429 up to this long is waited out in the handler, once. */
export const SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS = 3_000;
export const SLACK_REPLY_SLACK_CALL_TIMEOUT_MS = 5_000;
/**
 * The latest a send may start after its reservation stamp: one that starts
 * later could still be landing when the next copy reads back at the floor.
 */
const SLACK_REPLY_SEND_START_MAX_MS =
  SLACK_REPLY_READBACK_FLOOR_MS -
  (2 * SLACK_REPLY_SLACK_CALL_TIMEOUT_MS + SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS);
/** The reaction dispatch adds, which a reply removes. */
export const SLACK_REPLY_PENDING_REACTION = 'eyes';

/**
 * A post whose delivery is unknown: no answer, a refusal without an error
 * code (`unknown_error`), or one of the errors Slack documents as "it's
 * possible some aspect of the operation succeeded". Its reservation is kept
 * and the thread is read back before any re-send.
 */
function isUnknownReplyDelivery(error: string): boolean {
  return (
    isUnknownSlackDelivery(error) ||
    error === 'unknown_error' ||
    error === 'internal_error' ||
    error === 'fatal_error'
  );
}

export interface SlackReplyContext {
  /** Pub/Sub's delivery attempt; unset when the subscription gives none. */
  readonly deliveryAttempt: number | undefined;
  /** Fires on shutdown: in-flight work releases and nacks. */
  readonly signal: AbortSignal;
}

/** The Slack calls the handler makes, token first. Never throw. */
export interface SlackReplySlackApi {
  postMessage(
    token: string,
    message: {
      readonly channel: string;
      readonly text: string;
      readonly threadTs?: string;
      readonly metadata?: SlackDispatchMetadata;
    },
  ): Promise<SlackApiResult>;
  findKeyedBotMessage(
    token: string,
    target: SlackKeyedMessageTarget,
  ): Promise<SlackKeyedMessageResult>;
  /** The agent-session status call (CAN-8124); see `web-api.ts`. */
  setAgentSessionStatus(
    token: string,
    target: SlackAgentSessionStatusTarget,
  ): Promise<SlackApiResult>;
  removeReaction(
    token: string,
    target: {
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    },
  ): Promise<SlackApiResult>;
}

export interface SlackReplyLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface SlackReplyDeps {
  readonly store: SlackReplyStore;
  resolve(input: SlackMentionInput): Promise<SlackMentionTarget>;
  openSession(input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  }): Promise<SlackSessionOpenResult>;
  /** `getSlackBotToken`; null when the install is disabled. */
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackReplySlackApi;
  readonly copy: SlackCopyContext;
  /** The App Advisor `DispatchAction` names, for the handoff note. */
  readonly dispatchActionToolNames: ReadonlySet<string>;
  readonly logger: SlackReplyLogger;
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh claim token (a UUID). */
  newToken(): string;
}

const OUTCOME_OF_KIND: Readonly<Record<SlackReplyFinalKind, string>> = {
  reply: 'replied',
  deadline: 'deadline',
  turn_stopped: 'turn_stopped',
  not_found: 'not_found',
};

const RESULT_OUTCOME_OF_KIND: Readonly<Record<SlackReplyResultKind, string>> = {
  reply: 'result',
  deadline: 'result_deadline',
  turn_stopped: 'result_turn_stopped',
};

/** Every outcome this worker writes; each fits `reply_outcome` (48). */
export function slackReplyOutcomes(): readonly string[] {
  const posted = [
    ...Object.values(OUTCOME_OF_KIND),
    ...Object.values(RESULT_OUTCOME_OF_KIND),
  ];
  return [
    ...posted.flatMap((outcome) => [
      outcome,
      `${outcome}:post_failed`,
      `${outcome}:post_unknown`,
    ]),
    'link_changed',
    'install_disabled',
    'expired',
    'no_reply_needed',
    'result_not_needed',
  ];
}

/** Thrown inside the work once the run stopped or a guarded write lost. */
class RunEndedError extends Error {
  override readonly name = 'RunEndedError';
}

class BotTokenError extends Error {
  override readonly name = 'BotTokenError';
}

type WorkEnd =
  | { readonly kind: 'complete'; readonly outcome: string }
  | { readonly kind: 'retry'; readonly cause: string };

const complete = (outcome: string): WorkEnd => ({ kind: 'complete', outcome });
const retry = (cause: string): WorkEnd => ({ kind: 'retry', cause });

/** Exhaustive: a new admission code fails to compile until it has a row. */
function openRefusalCause(code: SlackSessionRefusal): string {
  switch (code) {
    case 'host_offline':
    case 'host_unreachable':
    case 'host_unsupported':
    case 'hosted_capacity':
    case 'entitlement_unavailable':
    case 'remote_not_paired':
    case 'personal_account_required':
    case 'entitlement_denied':
    case 'device_relay_not_configured':
      return `open_${code}`;
  }
}

/** The gate reads off or unavailable: retry, never read the computer. */
function isGateRefusal(reason: SlackMentionRefusalReason): boolean {
  return reason === 'not_enabled' || reason === 'slack_unavailable';
}

function slackTs(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(6);
}

function retryAfterOf(result: SlackApiResult): number | undefined {
  return !result.ok && result.error === 'ratelimited'
    ? result.retryAfterMs
    : undefined;
}

function keyedRetryAfterOf(
  result: SlackKeyedMessageResult,
): number | undefined {
  return 'error' in result && result.error === 'ratelimited'
    ? result.retryAfterMs
    : undefined;
}

type SessionAttempt<T> =
  | { readonly kind: 'result'; readonly result: T }
  | { readonly kind: 'refused'; readonly code: SlackSessionRefusal }
  | { readonly kind: 'failed'; readonly cause: string };

type WaitAttempt = SessionAttempt<SlackOrchestratorWaitResult>;

/** The result turn's answer, or why there is none yet. */
type ResultWait =
  | { readonly kind: 'turn'; readonly result: SlackOrchestratorWaitResult }
  | { readonly kind: 'pending'; readonly cause: string };

/** Where the sender reads the row's posts. */
function surfaceOf(row: SlackReplyRow): SlackCopySurface {
  return row.source === 'direct_message' ? 'dm' : 'thread';
}

type SessionTarget = {
  readonly userId: number;
  readonly relayDeviceId: string;
  readonly online: boolean;
};

/** One claimed attempt at one mapping row. */
class ReplyRun {
  readonly key: SlackEventKey;
  readonly startedAt: number;
  readonly pastDeadline: boolean;
  /** Fires when the handler stopped waiting: late work must not post. */
  private readonly controller = new AbortController();
  private botTokenValue: SlackBotToken | null = null;
  private reactionTried = false;
  /** The final reply promised a result: confirming it doesn't finish. */
  private resultExpected: boolean;
  private readonly onContextAbort = (): void => {
    this.controller.abort();
  };
  openMs: number | undefined;

  constructor(
    readonly row: SlackReplyRow,
    readonly token: string,
    readonly claimAttempts: number,
    readonly context: SlackReplyContext,
    readonly deps: SlackReplyDeps,
  ) {
    this.key = { teamId: row.teamId, appId: row.appId, eventId: row.eventId };
    this.resultExpected = row.resultExpectedAt !== null;
    this.startedAt = deps.now().getTime();
    this.pastDeadline =
      this.startedAt >= row.sentAt.getTime() + SLACK_REPLY_DEADLINE_MS ||
      (context.deliveryAttempt ?? 0) >= SLACK_REPLY_ATTEMPT_CUTOFF;
    if (context.signal.aborted) this.controller.abort();
    else {
      context.signal.addEventListener('abort', this.onContextAbort, {
        once: true,
      });
    }
  }

  /** Detaches from the subscriber's signal, which outlives this run. */
  dispose(): void {
    this.context.signal.removeEventListener('abort', this.onContextAbort);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  stop(): void {
    this.controller.abort();
  }

  logIds(): Record<string, unknown> {
    return {
      ...this.key,
      deliveryAttempt: this.context.deliveryAttempt,
      replyAttempts: this.claimAttempts,
    };
  }

  guard(): void {
    if (this.signal.aborted) throw new RunEndedError();
  }

  /** A token-guarded write; a lost claim ends the run with no post. */
  async write(write: Promise<SlackReplyWrite>): Promise<void> {
    if ((await write) === 'claim_lost') throw new RunEndedError();
  }

  /** The wait's sleep: throws once the run stopped, so the loop ends. */
  readonly waitSleep = async (ms: number): Promise<void> => {
    await this.deps.sleep(ms, this.signal);
    this.guard();
  };

  setBotToken(token: SlackBotToken): void {
    this.botTokenValue = token;
  }

  get bot(): SlackBotToken {
    if (this.botTokenValue === null) throw new BotTokenError();
    return this.botTokenValue;
  }

  /** One Slack call, retried once after a short 429; stop-checked first. */
  async slackCall<T>(
    call: () => Promise<T>,
    retryAfter: (result: T) => number | undefined,
  ): Promise<T> {
    this.guard();
    const first = await call();
    const waitMs = retryAfter(first);
    if (waitMs === undefined || waitMs > SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS) {
      return first;
    }
    await this.deps.sleep(waitMs, this.signal);
    this.guard();
    return call();
  }

  /** Stores a long `Retry-After`, so later copies skip Slack until then. */
  async storeRetryAfter(retryAfterMs: number | undefined): Promise<void> {
    if (
      retryAfterMs === undefined ||
      retryAfterMs <= SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS
    ) {
      return;
    }
    const at = new Date(this.deps.now().getTime() + retryAfterMs);
    await this.write(this.deps.store.setSlackRetryAt(this.key, this.token, at));
  }

  metadataKey(slot: 'final' | 'approval' | 'result'): string {
    return `${this.key.teamId}/${this.key.appId}/${this.key.eventId}:${slot}`;
  }

  post(
    text: string,
    slot: 'final' | 'approval' | 'result',
  ): Promise<SlackApiResult> {
    return this.slackCall(
      () =>
        this.deps.slack.postMessage(this.bot.botToken, {
          channel: this.row.channelId,
          threadTs: this.row.threadTs,
          text,
          metadata: slackDispatchMetadata(this.metadataKey(slot)),
        }),
      retryAfterOf,
    );
  }

  /** The keyed read around the latest send of the final or result post. */
  readBack(
    reservedAt: number,
    slot: 'final' | 'result' = 'final',
  ): Promise<SlackKeyedMessageResult> {
    return this.slackCall(
      () =>
        this.deps.slack.findKeyedBotMessage(this.bot.botToken, {
          channel: this.row.channelId,
          threadTs: this.row.threadTs,
          botUserId: this.bot.botUserId,
          key: this.metadataKey(slot),
          oldest: slackTs(reservedAt - SLACK_REPLY_READBACK_BEFORE_MS),
          latest: slackTs(reservedAt + SLACK_REPLY_READBACK_AFTER_MS),
        }),
      keyedRetryAfterOf,
    );
  }

  /**
   * 👀 is removed after a reply, or for a follow-up that needed no reply;
   * tried once per delivery, never fatal. A row that used the status instead
   * finds nothing to remove, which reads as success.
   */
  async clearPendingReaction(): Promise<void> {
    if (this.reactionTried) return;
    this.reactionTried = true;
    try {
      this.guard();
      const removed = await this.deps.slack.removeReaction(this.bot.botToken, {
        channel: this.row.channelId,
        timestamp: this.row.messageTs,
        name: SLACK_REPLY_PENDING_REACTION,
      });
      if (!removed.ok) {
        this.deps.logger.warn('slack_reply.reaction_failed', {
          ...this.logIds(),
          removeError: removed.error,
        });
      }
    } catch (error) {
      if (error instanceof RunEndedError) throw error;
      this.deps.logger.warn('slack_reply.reaction_failed', this.logIds());
    }
  }

  /**
   * Sets the thread's agent-session status back to `active` (CAN-8124), for
   * a mention or DM row, unless another row of the thread still holds it.
   * Best effort: it never throws and never changes the run's end. Each
   * caller has already written the row's own release.
   */
  async releaseStatus(): Promise<void> {
    if (this.row.source === 'follow_up') return;
    const bot = this.botTokenValue;
    if (bot === null) return;
    const { deps } = this;
    let held: boolean;
    try {
      held = await deps.store.hasOtherStatusHolder(
        this.key,
        { channelId: this.row.channelId, threadTs: this.row.threadTs },
        new Date(deps.now().getTime() - SLACK_REPLY_EXPIRY_MS),
      );
    } catch {
      deps.logger.warn('slack_reply.status_failed', {
        ...this.logIds(),
        slackError: 'holder_read_failed',
      });
      return;
    }
    if (held) return;
    let slackError: string;
    try {
      const result = await deps.slack.setAgentSessionStatus(bot.botToken, {
        channel: this.row.channelId,
        threadTs: this.row.threadTs,
        status: SLACK_AGENT_SESSION_ACTIVE,
      });
      if (result.ok) return;
      slackError = result.error;
    } catch {
      slackError = 'status_threw';
    }
    // Normal on a free plan or with the agent view off.
    if (isSlackAgentSessionUnavailable(slackError)) return;
    deps.logger.warn('slack_reply.status_failed', {
      ...this.logIds(),
      slackError,
    });
  }

  /**
   * Completes with the kind's outcome, removing 👀 for a reply. A reply that
   * promised a result keeps 👀 and the row open for it; its confirmed
   * acknowledgment releases the status.
   */
  async finishConfirmed(kind: SlackReplyFinalKind): Promise<WorkEnd> {
    if (kind === 'reply' && this.resultExpected) {
      await this.releaseStatus();
      return retry('awaiting_result');
    }
    if (kind === 'reply') await this.clearPendingReaction();
    return complete(OUTCOME_OF_KIND[kind]);
  }

  /** Records, before the final reply posts, that a result follows it. */
  async expectResult(): Promise<void> {
    if (this.resultExpected) return;
    await this.write(
      this.deps.store.expectResult(this.key, this.token, this.deps.now()),
    );
    this.resultExpected = true;
  }

  /** Completes a confirmed result, removing 👀 for an answer. */
  async finishResult(kind: SlackReplyResultKind): Promise<WorkEnd> {
    if (kind === 'reply') await this.clearPendingReaction();
    return complete(RESULT_OUTCOME_OF_KIND[kind]);
  }

  /**
   * Posts in the result slot: a first send reserves, a re-send under an
   * existing reservation restamps it first, and never switches its kind.
   */
  async postResult(
    kind: SlackReplyResultKind,
    text: string,
    existing: boolean,
  ): Promise<WorkEnd> {
    const { deps } = this;
    const now = deps.now();
    if (existing) {
      if (this.row.resultKind !== kind) return retry('result_kind_held');
      await this.write(deps.store.restampResult(this.key, this.token, now));
    } else {
      const reserved = await deps.store.reserveResult(
        this.key,
        this.token,
        kind,
        now,
      );
      if (reserved === 'claim_lost') throw new RunEndedError();
      if (reserved === 'already') return retry('result_reserved');
    }
    if (deps.now().getTime() - now.getTime() > SLACK_REPLY_SEND_START_MAX_MS) {
      return retry('reserve_slow');
    }
    const result = await this.post(text, 'result');
    const outcome = RESULT_OUTCOME_OF_KIND[kind];
    if (result.ok) {
      const ts = typeof result.body.ts === 'string' ? result.body.ts : null;
      await this.write(
        deps.store.confirmResult(this.key, this.token, ts, deps.now()),
      );
      return this.finishResult(kind);
    }
    if (isUnknownReplyDelivery(result.error)) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...this.logIds(),
        kind: `result_${kind}`,
        error: result.error,
      });
      return retry('post_unknown');
    }
    await this.write(deps.store.clearResult(this.key, this.token, now));
    if (isPermanentSlackError(result.error)) {
      deps.logger.error('slack_reply.post_failed', {
        ...this.logIds(),
        kind: `result_${kind}`,
        error: result.error,
      });
      return complete(`${outcome}:post_failed`);
    }
    await this.storeRetryAfter(result.retryAfterMs);
    return retry(`post_refused:${result.error}`);
  }

  /**
   * Posts in the final slot. A first send reserves; a re-send under an
   * existing reservation restamps it first, and never switches its kind.
   */
  async postFinal(
    kind: SlackReplyFinalKind,
    text: string,
    existing: boolean,
  ): Promise<WorkEnd> {
    const { deps } = this;
    const now = deps.now();
    if (existing) {
      if (this.row.finalKind !== kind) return retry('final_kind_held');
      await this.write(deps.store.restampFinal(this.key, this.token, now));
    } else {
      const reserved = await deps.store.reserveFinal(
        this.key,
        this.token,
        kind,
        now,
      );
      if (reserved.result === 'claim_lost') throw new RunEndedError();
      if (reserved.result === 'already') return retry('final_reserved');
    }
    // A slow write leaves too little of the floor for the send: keep the
    // reservation and let the next copy read back, then send.
    if (deps.now().getTime() - now.getTime() > SLACK_REPLY_SEND_START_MAX_MS) {
      return retry('reserve_slow');
    }
    const result = await this.post(text, 'final');
    const outcome = OUTCOME_OF_KIND[kind];
    if (result.ok) {
      const ts = typeof result.body.ts === 'string' ? result.body.ts : null;
      await this.write(
        deps.store.confirmFinal(this.key, this.token, ts, deps.now()),
      );
      return this.finishConfirmed(kind);
    }
    if (isUnknownReplyDelivery(result.error)) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...this.logIds(),
        kind,
        error: result.error,
      });
      return retry('post_unknown');
    }
    await this.write(deps.store.clearFinal(this.key, this.token, now));
    if (isPermanentSlackError(result.error)) {
      deps.logger.error('slack_reply.post_failed', {
        ...this.logIds(),
        kind,
        error: result.error,
      });
      return complete(`${outcome}:post_failed`);
    }
    await this.storeRetryAfter(result.retryAfterMs);
    return retry(`post_refused:${result.error}`);
  }

  /** The one approval status: at most once, with no read-back. */
  async postApproval(): Promise<void> {
    const { deps } = this;
    const now = deps.now();
    const reserved = await deps.store.reserveApproval(
      this.key,
      this.token,
      now,
    );
    if (reserved === 'claim_lost') throw new RunEndedError();
    if (reserved === 'already') return;
    const result = await this.post(
      approvalStatusText(deps.copy, this.row.senderUserId, surfaceOf(this.row)),
      'approval',
    );
    if (result.ok) {
      await this.write(
        deps.store.confirmApproval(this.key, this.token, deps.now()),
      );
      await this.releaseStatus();
      return;
    }
    // Kept: an unknown post may have landed, and a permanent one never will.
    if (isUnknownReplyDelivery(result.error)) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...this.logIds(),
        kind: 'approval',
        error: result.error,
      });
      return;
    }
    if (isPermanentSlackError(result.error)) {
      deps.logger.error('slack_reply.post_failed', {
        ...this.logIds(),
        kind: 'approval',
        error: result.error,
      });
      return;
    }
    // A definite, non-permanent refusal: nothing was posted, so the slot is
    // freed and a later copy may post the status once.
    await this.write(deps.store.clearApproval(this.key, this.token, now));
    await this.storeRetryAfter(result.retryAfterMs);
  }

  /** Opens the session and waits for the turn the Slack message started. */
  waitForTurn(target: SessionTarget): Promise<WaitAttempt> {
    return this.withSession(target, (session, deadline) =>
      waitForOrchestratorReply(
        session,
        { chatId: this.row.chatId, userMessageId: this.row.userMessageId },
        {
          deadline,
          now: () => this.deps.now().getTime(),
          sleep: this.waitSleep,
        },
      ),
    );
  }

  /**
   * Opens the session (bounded) and runs `work` until `deadline`. The
   * session is released exactly once on every path, including an open that
   * settles after its timeout.
   */
  async withSession<T>(
    target: SessionTarget,
    work: (session: SlackOrchestratorSession, deadline: number) => Promise<T>,
  ): Promise<SessionAttempt<T>> {
    const { deps } = this;
    const openStart = deps.now().getTime();
    const opening = deps.openSession(target).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SLACK_REPLY_OPEN_TIMEOUT_MS);
    });
    const onStop = new Promise<'stopped'>((resolve) => {
      if (this.signal.aborted) resolve('stopped');
      else {
        this.signal.addEventListener('abort', () => resolve('stopped'), {
          once: true,
        });
      }
    });
    let opened: Awaited<typeof opening> | 'timeout' | 'stopped';
    try {
      opened = await Promise.race([opening, timeout, onStop]);
    } finally {
      clearTimeout(timer);
    }
    if (opened === 'timeout' || opened === 'stopped') {
      void opening.then((late) => {
        try {
          if (late !== null && late.ok) late.release();
        } catch {
          // Nothing awaits this path; a throwing release must not escape it.
        }
      });
      return { kind: 'failed', cause: `open_${opened}` };
    }
    if (opened === null) return { kind: 'failed', cause: 'open_failed' };
    if (!opened.ok) return { kind: 'refused', code: opened.code };
    this.openMs = deps.now().getTime() - openStart;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.signal.removeEventListener('abort', release);
      opened.release();
    };
    // A stop releases this lease at once. When it was the session's last
    // lease, the pool's zero idle time closes the session, so a call still in
    // flight throws. A dispatch sharing the session keeps it open, and the
    // call then runs to its own timeout; the handler has already returned
    // and can't post.
    this.signal.addEventListener('abort', release, { once: true });
    try {
      this.guard();
      const now = deps.now().getTime();
      const deadline = Math.min(
        now + SLACK_REPLY_WAIT_BUDGET_MS,
        this.startedAt + SLACK_REPLY_WAIT_WINDOW_MS,
        this.row.sentAt.getTime() + SLACK_REPLY_DEADLINE_MS,
      );
      const result = await work(opened.session, deadline);
      return { kind: 'result', result };
    } catch (error) {
      if (error instanceof RunEndedError) throw error;
      return { kind: 'failed', cause: 'wait_failed' };
    } finally {
      release();
    }
  }
}

/** The reply text: mention, body, truncation note, handoff note. */
function replyText(
  deps: SlackReplyDeps,
  row: SlackReplyRow,
  answer: string | null,
  handoffTitle: { readonly title: string | null } | null,
): string {
  const pieces: string[] = [];
  if (answer !== null) {
    const { body, truncated } = formatSlackReplyBody(answer);
    if (body !== '') pieces.push(body);
    if (truncated) pieces.push(truncationNoteText(deps.copy));
  }
  if (handoffTitle !== null) {
    pieces.push(handoffNoteText(deps.copy, handoffTitle.title));
  }
  return `${replyPrefix(row.senderUserId, surfaceOf(row))}${pieces.join('\n\n')}`;
}

/** Steps 4 to 12: everything that runs under the claim and the timeout. */
async function runClaimed(run: ReplyRun): Promise<WorkEnd> {
  const { deps, row } = run;
  const sentAt = row.sentAt.getTime();

  // 4. A stored `Retry-After`, then the bot token.
  if (
    row.slackRetryAt !== null &&
    row.slackRetryAt.getTime() > deps.now().getTime()
  ) {
    return retry('slack_retry_after');
  }
  let bot: SlackBotToken | null;
  try {
    bot = await deps.botToken(row.teamId, row.appId);
  } catch {
    return retry('bot_token_refresh_failed');
  }
  if (bot === null) return complete('install_disabled');
  run.setBotToken(bot);

  // 5. The final post is already confirmed: finish. This runs before the
  // step 8 re-resolve on purpose: it posts nothing and reads nothing from the
  // computer, and removing 👀 on a reply already posted is idempotent. A row
  // waiting on its result goes straight on, so the result polls make no
  // status call.
  if (row.finalPostedAt !== null && row.finalKind !== null) {
    if (row.finalKind === 'reply' && row.resultExpectedAt !== null) {
      return runResult(run);
    }
    return run.finishConfirmed(row.finalKind);
  }

  // 6. Reserved but not confirmed: read the thread before any re-send.
  let carried: SlackReplyFinalKind | null = null;
  if (row.finalKind !== null) {
    const kind = row.finalKind;
    const reservedAt = (row.finalReservedAt ?? row.sentAt).getTime();
    if (deps.now().getTime() < reservedAt + SLACK_REPLY_READBACK_FLOOR_MS) {
      return retry('readback_floor');
    }
    const read = await run.readBack(reservedAt);
    if ('found' in read && read.found) {
      await run.write(
        deps.store.confirmFinal(run.key, run.token, read.ts, deps.now()),
      );
      return run.finishConfirmed(kind);
    }
    const unknownOutcome = `${OUTCOME_OF_KIND[kind]}:post_unknown`;
    if ('error' in read && isPermanentSlackError(read.error)) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...run.logIds(),
        kind,
        error: read.error,
      });
      return complete(unknownOutcome);
    }
    if (!('found' in read)) {
      // Incomplete, failed or rate limited: unresolved, never "not found".
      if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
      if (run.pastDeadline) {
        deps.logger.warn('slack_reply.post_unknown', { ...run.logIds(), kind });
        return complete(unknownOutcome);
      }
      // A busy thread past the page cap reads `incomplete`; logged apart so
      // staging can count it.
      return retry(
        'incomplete' in read ? 'readback_incomplete' : 'readback_unresolved',
      );
    }
    // Not found. A reply past the deadline never switches kinds and opens
    // no session: zero posts is the accepted cost.
    if (kind === 'reply' && run.pastDeadline) {
      deps.logger.warn('slack_reply.post_unknown', { ...run.logIds(), kind });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  // 7. Expired: an old row with nothing reserved ends silently.
  if (
    row.finalKind === null &&
    deps.now().getTime() >= sentAt + SLACK_REPLY_EXPIRY_MS
  ) {
    return complete('expired');
  }

  // 8. Re-resolve the sender: gates every new post and every computer read.
  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

  // 9. Status posts that need no computer read.
  if (carried !== null && carried !== 'reply') {
    return run.postFinal(carried, statusText(deps, row, carried), true);
  }
  if (run.pastDeadline && carried === null) {
    return run.postFinal('deadline', statusText(deps, row, 'deadline'), false);
  }

  // 10. An offline computer waits for a later attempt.
  if (!target.desktop.online) return retry('open_host_offline');

  // 11. Open and wait, leaving time to post.
  if (deps.now().getTime() >= run.startedAt + SLACK_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }
  const waited = await run.waitForTurn({
    userId: target.userId,
    relayDeviceId: target.desktop.relayDeviceId,
    online: target.desktop.online,
  });
  if (waited.kind === 'refused') {
    const cause = openRefusalCause(waited.code);
    deps.logger.info('slack_reply.open_refused', {
      ...run.logIds(),
      code: waited.code,
    });
    return retry(cause);
  }
  if (waited.kind === 'failed') return retry(waited.cause);

  // 12. Act on the turn.
  const existing = carried === 'reply';
  const result = waited.result;
  deps.logger.info('slack_reply.turn_state', {
    ...run.logIds(),
    state: result.state,
    openMs: run.openMs,
  });
  switch (result.state) {
    case 'completed': {
      const answer = finalAnswerText(result.reply);
      const handoff = findTaskHandoff(
        result.reply,
        deps.dispatchActionToolNames,
      );
      const armed = findArmedResultWatcher(
        result.reply,
        deps.dispatchActionToolNames,
      );
      // A follow-up that wasn't for the bot: the marker is never posted.
      // With a task handoff the note posts alone (a redelivery re-sends the
      // same note under its reservation); without one nothing is reserved,
      // so `final_posted_at` stays null and the window doesn't extend.
      if (
        row.source === 'follow_up' &&
        answer !== null &&
        isSlackNoReplyAnswer(answer)
      ) {
        if (handoff !== null) {
          if (armed) await run.expectResult();
          return run.postFinal(
            'reply',
            replyText(deps, row, null, handoff),
            existing,
          );
        }
        if (existing) return retry('reply_unreadable');
        await run.clearPendingReaction();
        return complete('no_reply_needed');
      }
      if (answer !== null || handoff !== null) {
        if (armed) await run.expectResult();
        return run.postFinal(
          'reply',
          replyText(deps, row, answer, handoff),
          existing,
        );
      }
      if (existing) return retry('reply_unreadable');
      return run.postFinal(
        'turn_stopped',
        statusText(deps, row, 'turn_stopped'),
        false,
      );
    }
    case 'failed':
    case 'cancelled':
      if (existing) return retry('reply_unreadable');
      return run.postFinal(
        'turn_stopped',
        statusText(deps, row, 'turn_stopped'),
        false,
      );
    case 'waiting_on_user':
      await run.postApproval();
      return retry('waiting_on_user');
    case 'timed_out':
      return retry('turn_running');
    case 'not_found':
    case 'unavailable':
      if (
        existing ||
        deps.now().getTime() < sentAt + SLACK_REPLY_NOT_FOUND_GRACE_MS
      ) {
        return retry(`turn_${result.state}`);
      }
      return run.postFinal(
        'not_found',
        statusText(deps, row, 'not_found'),
        false,
      );
  }
}

/**
 * Re-resolves the sender: the gate on every new post and every computer
 * read. Ends the row when the link or its computer changed.
 */
async function resolveSender(
  run: ReplyRun,
): Promise<
  | { readonly end: WorkEnd }
  | { readonly target: Extract<SlackMentionTarget, { ok: true }> }
> {
  const { deps, row } = run;
  let target: SlackMentionTarget;
  try {
    target = await deps.resolve({
      appId: row.appId,
      installTeamId: row.teamId,
      userTeamId: row.senderTeamId ?? row.teamId,
      slackUserId: row.senderUserId,
      enterpriseId: row.enterpriseId,
    });
  } catch {
    return { end: retry('resolve_failed') };
  }
  if (!target.ok) {
    if (isGateRefusal(target.reason) && !run.pastDeadline) {
      return { end: retry(`gate_${target.reason}`) };
    }
    deps.logger.info('slack_reply.link_changed', {
      ...run.logIds(),
      reason: target.reason,
      reservationOutstanding: row.finalKind !== null,
    });
    return { end: complete('link_changed') };
  }
  if (
    target.linkId !== row.slackAccountLinkId ||
    target.desktop.remoteId !== row.remoteId
  ) {
    deps.logger.info('slack_reply.link_changed', {
      ...run.logIds(),
      reason:
        target.linkId !== row.slackAccountLinkId
          ? 'link_differs'
          : 'computer_differs',
      reservationOutstanding: row.finalKind !== null,
    });
    return { end: complete('link_changed') };
  }
  return { target };
}

/**
 * Finds the turn that carries the promised result, claiming the first
 * watcher-fired prompt after the acknowledgment that no other row of the tab
 * took, then waits for it.
 */
async function waitForResultTurn(
  run: ReplyRun,
  session: SlackOrchestratorSession,
  deadline: number,
): Promise<ResultWait> {
  const { deps, row } = run;
  let messageId = row.resultMessageId;
  if (messageId === null) {
    const status = await session.turnStatus({
      chatId: row.chatId,
      userMessageId: row.userMessageId,
    });
    if (status.worktreeId === undefined) {
      return { kind: 'pending', cause: `result_ack_${status.state}` };
    }
    const worktreeId = status.worktreeId;
    // Polled inside the session until the wait window ends, so a waiting row
    // spends one delivery per window, not one per Pub/Sub backoff.
    for (;;) {
      const following = await session.readFollowing({
        worktreeId,
        chatId: row.chatId,
        userMessageId: row.userMessageId,
      });
      if (following === null) {
        return { kind: 'pending', cause: 'result_history_unreadable' };
      }
      for (const candidate of watcherResultCandidates(following)) {
        run.guard();
        const claimed = await deps.store.claimResultMessage(
          run.key,
          run.token,
          candidate,
        );
        if (claimed === 'claim_lost') throw new RunEndedError();
        if (claimed === 'claimed') {
          messageId = candidate;
          break;
        }
      }
      if (messageId !== null) break;
      const remaining = deadline - deps.now().getTime();
      if (remaining <= SLACK_REPLY_RESULT_POLL_MS) {
        return { kind: 'pending', cause: 'awaiting_result' };
      }
      await run.waitSleep(SLACK_REPLY_RESULT_POLL_MS);
    }
  }
  const result = await waitForOrchestratorReply(
    session,
    { chatId: row.chatId, userMessageId: messageId },
    { deadline, now: () => deps.now().getTime(), sleep: run.waitSleep },
  );
  return { kind: 'turn', result };
}

/**
 * The result phase of a row whose acknowledgment is confirmed: one post in
 * the result slot, replay-safe like the final post, under the same consent
 * check and deadline.
 */
async function runResult(run: ReplyRun): Promise<WorkEnd> {
  const { deps, row } = run;

  // R1. The result is confirmed: finish with the kind that posted.
  if (row.resultPostedAt !== null && row.resultKind !== null) {
    return run.finishResult(row.resultKind);
  }

  // R2. Reserved but not confirmed: read the thread before any re-send.
  let carried: SlackReplyResultKind | null = null;
  if (row.resultKind !== null && row.resultReservedAt !== null) {
    const kind = row.resultKind;
    const reservedAt = row.resultReservedAt.getTime();
    if (deps.now().getTime() < reservedAt + SLACK_REPLY_READBACK_FLOOR_MS) {
      return retry('readback_floor');
    }
    const read = await run.readBack(reservedAt, 'result');
    if ('found' in read && read.found) {
      await run.write(
        deps.store.confirmResult(run.key, run.token, read.ts, deps.now()),
      );
      return run.finishResult(kind);
    }
    const unknownOutcome = `${RESULT_OUTCOME_OF_KIND[kind]}:post_unknown`;
    if ('error' in read && isPermanentSlackError(read.error)) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...run.logIds(),
        kind: `result_${kind}`,
        error: read.error,
      });
      return complete(unknownOutcome);
    }
    if (!('found' in read)) {
      if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
      if (run.pastDeadline) {
        deps.logger.warn('slack_reply.post_unknown', {
          ...run.logIds(),
          kind: `result_${kind}`,
        });
        return complete(unknownOutcome);
      }
      return retry(
        'incomplete' in read ? 'readback_incomplete' : 'readback_unresolved',
      );
    }
    // Not found. A result past the deadline never switches kinds and opens
    // no session: zero posts is the accepted cost, as for the final post.
    if (kind === 'reply' && run.pastDeadline) {
      deps.logger.warn('slack_reply.post_unknown', {
        ...run.logIds(),
        kind: `result_${kind}`,
      });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  // R3. Re-resolve the sender, as for the final post.
  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

  // R4. A carried status re-posts its own text; no result by the deadline
  // says where to look instead.
  if (carried !== null && carried !== 'reply') {
    return run.postResult(carried, statusText(deps, row, carried), true);
  }
  if (run.pastDeadline) {
    return run.postResult('deadline', statusText(deps, row, 'deadline'), false);
  }

  // R5. An offline computer waits for a later attempt.
  if (!target.desktop.online) return retry('open_host_offline');
  if (deps.now().getTime() >= run.startedAt + SLACK_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }

  // R6. Find the result turn and wait for it.
  const waited = await run.withSession(
    {
      userId: target.userId,
      relayDeviceId: target.desktop.relayDeviceId,
      online: target.desktop.online,
    },
    (session, deadline) => waitForResultTurn(run, session, deadline),
  );
  if (waited.kind === 'refused') {
    deps.logger.info('slack_reply.open_refused', {
      ...run.logIds(),
      code: waited.code,
    });
    return retry(openRefusalCause(waited.code));
  }
  if (waited.kind === 'failed') return retry(waited.cause);
  if (waited.result.kind === 'pending') return retry(waited.result.cause);

  // R7. Act on the result turn.
  const existing = carried === 'reply';
  const result = waited.result.result;
  deps.logger.info('slack_reply.result_turn_state', {
    ...run.logIds(),
    state: result.state,
    openMs: run.openMs,
  });
  switch (result.state) {
    case 'completed': {
      const answer = finalAnswerText(result.reply);
      const handoff = findTaskHandoff(
        result.reply,
        deps.dispatchActionToolNames,
      );
      if (answer !== null && isSlackNoReplyAnswer(answer)) {
        if (existing) return retry('result_unreadable');
        await run.clearPendingReaction();
        return complete('result_not_needed');
      }
      if (answer !== null || handoff !== null) {
        return run.postResult(
          'reply',
          replyText(deps, row, answer, handoff),
          existing,
        );
      }
      if (existing) return retry('result_unreadable');
      return run.postResult(
        'turn_stopped',
        statusText(deps, row, 'turn_stopped'),
        false,
      );
    }
    case 'failed':
    case 'cancelled':
      if (existing) return retry('result_unreadable');
      return run.postResult(
        'turn_stopped',
        statusText(deps, row, 'turn_stopped'),
        false,
      );
    case 'waiting_on_user':
      await run.postApproval();
      return retry('result_waiting_on_user');
    case 'timed_out':
      return retry('result_running');
    case 'not_found':
    case 'unavailable':
      return retry(`result_turn_${result.state}`);
  }
}

function statusText(
  deps: SlackReplyDeps,
  row: SlackReplyRow,
  kind: Exclude<SlackReplyFinalKind, 'reply'>,
): string {
  const surface = surfaceOf(row);
  switch (kind) {
    case 'deadline':
      return deadlineStatusText(deps.copy, row.senderUserId, surface);
    case 'turn_stopped':
      return turnStoppedStatusText(deps.copy, row.senderUserId, surface);
    case 'not_found':
      return notFoundStatusText(row.senderUserId, surface);
  }
}

async function runClaimedSafely(run: ReplyRun): Promise<WorkEnd | 'ended'> {
  try {
    return await runClaimed(run);
  } catch (error) {
    if (error instanceof RunEndedError) return 'ended';
    return retry(
      error instanceof BotTokenError ? 'bot_token_missing' : 'error',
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

async function releaseQuietly(run: ReplyRun): Promise<void> {
  try {
    await run.deps.store.release(run.key, run.token);
  } catch {
    run.deps.logger.warn('slack_reply.release_failed', run.logIds());
  }
}

async function completeRun(
  run: ReplyRun,
  outcome: string,
): Promise<'ack' | 'nack'> {
  const { deps } = run;
  let written: SlackReplyWrite;
  try {
    written = await deps.store.complete(
      run.key,
      run.token,
      outcome,
      deps.now(),
    );
  } catch {
    deps.logger.error('slack_reply.complete_failed', {
      ...run.logIds(),
      outcome,
    });
    await releaseQuietly(run);
    return 'nack';
  }
  if (written === 'claim_lost') {
    deps.logger.warn('slack_reply.claim_lost', run.logIds());
    return 'nack';
  }
  // Every outcome but `install_disabled`, which has no token to call with.
  if (outcome !== 'install_disabled') await run.releaseStatus();
  const now = deps.now().getTime();
  deps.logger.info('slack_reply.completed', {
    ...run.logIds(),
    outcome,
    durationMs: now - run.startedAt,
    sinceSentMs: now - run.row.sentAt.getTime(),
  });
  return 'ack';
}

/**
 * Handles one reply job: `ack` when the row is settled (or never will be),
 * `nack` to redeliver. Never throws.
 */
export async function handleSlackReplyJob(
  job: SlackReplyJob | null,
  context: SlackReplyContext,
  deps: SlackReplyDeps,
): Promise<'ack' | 'nack'> {
  try {
    return await handleJob(job, context, deps);
  } catch {
    deps.logger.error('slack_reply.unexpected_error', {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'nack';
  }
}

async function handleJob(
  job: SlackReplyJob | null,
  context: SlackReplyContext,
  deps: SlackReplyDeps,
): Promise<'ack' | 'nack'> {
  // 1. The job and the row.
  if (job === null) {
    deps.logger.warn('slack_reply.malformed_job', {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'ack';
  }
  const key = { teamId: job.teamId, appId: job.appId, eventId: job.eventId };
  const ids = { ...key, deliveryAttempt: context.deliveryAttempt };
  let row: SlackReplyRow | null;
  try {
    row = await deps.store.load(key);
  } catch {
    deps.logger.warn('slack_reply.load_failed', ids);
    return 'nack';
  }
  if (row === null || row.replyCompletedAt !== null) {
    deps.logger.info('slack_reply.skipped', {
      ...ids,
      state: row === null ? 'missing' : 'settled',
    });
    return 'ack';
  }

  // 2. The claim. A copy that meets a live claim nacks; it never acks an
  // unfinished row, because after a crash it may be the only copy left.
  if (context.signal.aborted) return 'nack';
  const token = deps.newToken();
  let claimed: SlackReplyClaimResult;
  try {
    claimed = await deps.store.claim(key, token, SLACK_REPLY_CLAIM_LEASE_MS);
  } catch {
    deps.logger.warn('slack_reply.claim_failed', ids);
    return 'nack';
  }
  if (!claimed.ok) {
    if (claimed.reason === 'completed') return 'ack';
    deps.logger.info('slack_reply.claim_held', ids);
    return 'nack';
  }
  // Reload under the claim: another copy may have written after the read.
  try {
    row = await deps.store.load(key);
  } catch {
    row = null;
  }
  if (row === null || row.replyCompletedAt !== null) {
    await deps.store.release(key, token).catch(() => undefined);
    return row === null ? 'nack' : 'ack';
  }

  // 3. The work timeout; everything below runs inside it.
  const run = new ReplyRun(row, token, claimed.attempts, context, deps);
  try {
    return await runAndSettle(run);
  } finally {
    run.dispose();
  }
}

async function runAndSettle(run: ReplyRun): Promise<'ack' | 'nack'> {
  const { deps, context } = run;
  const stop = stopSignal(context.signal, SLACK_REPLY_WORK_TIMEOUT_MS);
  const end = await Promise.race([runClaimedSafely(run), stop.promise]);
  stop.cancel();
  if (end === 'timeout' || end === 'aborted') {
    run.stop();
    deps.logger.warn('slack_reply.stopped', { ...run.logIds(), cause: end });
    await releaseQuietly(run);
    return 'nack';
  }
  if (end === 'ended') {
    deps.logger.warn('slack_reply.claim_lost', run.logIds());
    return 'nack';
  }
  if (end.kind === 'complete') return completeRun(run, end.outcome);
  deps.logger.info('slack_reply.retrying', {
    ...run.logIds(),
    cause: end.cause,
    pastDeadline: run.pastDeadline,
  });
  await releaseQuietly(run);
  return 'nack';
}
