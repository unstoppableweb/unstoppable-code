// ---------------------------------------------------------------------------
// The channel core's reply worker (CAN-7608, generalized by CAN-9003). One
// job names one dispatched message by its key (the mapping the dispatch
// worker wrote once the computer acknowledged the send). Each delivery is
// one bounded attempt: it waits a short while for the Orchestrator turn,
// reads its final answer (from a tab the desktop auto-closed too) and posts
// at most one reply or one terminal status in the conversation. Nothing is
// held between attempts; Pub/Sub's redelivery is the poll.
//
// Replay safety: one final slot per event holds the reply or exactly one
// terminal status, and the first kind reserved sticks. A post is reserved
// (restamped before a re-send) and confirmed after; a copy that finds a
// reservation without a confirmation reads the conversation for the keyed
// message before it re-sends. Zero or one post is acceptable; two is not.
//
// Consent: no new post and no computer read happens before the sender's link
// re-resolves to the same link and computer as the mapping. A changed link
// ends the row with no post. A gate that reads off (or unavailable) retries
// without reading the computer and ends at the deadline with no post.
//
// Follow-ups: a follow-up row whose turn answers with exactly the no-reply
// marker posts nothing (or only its task handoff note), clears the pending
// mark and never confirms the final slot, so the follow-up window is not
// extended. A mention or DM row never honors the marker. A follow-up the
// computer no longer has, or whose reply it can't read, ends quietly after
// the not-found grace (`follow_up_lost`).
//
// Pending signals: after a reply the bot only clears the pending mark (the
// reply is the signal). A follow-up gets the mark only here (CAN-9846), once
// the computer's turn status says its turn decided to reply (`replying`) and
// before anything reserved its final post: a turn that stays silent, or
// answers before the status says so, never shows it. The row records it
// before the one add, so a redelivery never adds it twice, and completion
// clears it, whatever the outcome. A mention or DM row also ends the
// conversation's "working" status, best effort, at its first release point:
// completion, a confirmed approval, or a confirmed acknowledgment that
// promised a result. The status belongs to the thread, so it ends only when
// no other row of the thread still holds it. Each row's own release is
// written before that check runs, so two rows finishing at once never both
// skip. A failed status call never changes the outcome or the ack.
//
// Results after an acknowledgment: when the turn armed a completion watcher
// on work it started, its final reply is an acknowledgment and the row stays
// open. Later attempts claim the first unclaimed watcher-fired turn after it
// in the tab and post that turn's answer once in the result slot, with the
// same reservation and read-back as the final post. The 2-hour deadline
// still bounds the row.
//
// Work tracking (slack work tracking): when the acknowledgment's turn armed a
// watcher, the desktop reported watcher facts and the binding tracks work
// (`trackingEnabled`, with a tracking store), the row tracks the work
// instead of waiting for one result. The acknowledgment becomes a status
// card. Each watcher-started turn in the tab after it is an update, claimed
// by message ID and processed oldest first: its status line edits the card,
// and a body becomes a post, at most 5 progress posts plus one reserved
// final post. Between updates the row is parked (acked with no claim); the
// channel's waker republishes it. Tracking ends on a `done` marker, when
// nothing still targets the tab, on a stop, after 72 hours (one unmentioned
// post), when a newer tracked request in the tab takes over, or on a
// permanent app error or a changed link. The card gets one last edit saying
// why, except after a `done` marker.
//
// Logs carry IDs, attempt counts, outcomes, turn states and refusal codes
// only: never text, tokens, or app user or conversation IDs.
// ---------------------------------------------------------------------------

import 'server-only';
import { CHANNEL_AMBIENT_LIMITS } from './ambient-limits';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  CHANNEL_RATE_LIMITED,
  type ChannelCallResult,
  type ChannelFindResult,
  type ChannelId,
  type ChannelPostAgent,
  type ChannelPostAuthor,
  type ChannelRenderedText,
  type ChannelReplyEgress,
  type ChannelSurface,
  type ChannelTrackingLine,
} from './contract';
import { stopSignal, type ChannelWorkerLogger } from './dispatch';
import {
  waitForOrchestratorReply,
  watcherResultCandidates,
  type ChannelOrchestratorSession,
  type ChannelOrchestratorWaitResult,
  type ChannelSessionOpenResult,
  type ChannelSessionRefusal,
  type ChannelSessionTarget,
  type ChannelTurnStatus,
} from './orchestrator-session';
import type {
  ChannelClaimedWrite,
  ChannelReplyClaimResult,
  ChannelReplyFinalKind,
  ChannelReplyResultKind,
  ChannelReplyRow,
  ChannelReplySlotReservation,
  ChannelReplyStore,
  ChannelTarget,
  ChannelTrackingState,
  ChannelTrackingStore,
  ChannelUpdateKind,
  ChannelUpdateRow,
  ChannelUpdateStatusKind,
} from './ports';
import {
  finalAnswerText,
  findArmedResultWatcher,
  isNoReplyAnswer,
  parseChannelUpdateAnswer,
  plainAnswer,
} from './turn-reading';

/** How long one attempt waits for the turn to settle. */
export const CHANNEL_REPLY_WAIT_BUDGET_MS = 45_000;
/** How long the session open may take. */
export const CHANNEL_REPLY_OPEN_TIMEOUT_MS = 20_000;
/** The whole attempt's bound. */
export const CHANNEL_REPLY_WORK_TIMEOUT_MS = 90_000;
/** Longer than the work timeout, so a running copy never loses its claim. */
export const CHANNEL_REPLY_CLAIM_LEASE_MS = 150_000;
/** No wait ends past this offset into the attempt; the rest is for posting. */
export const CHANNEL_REPLY_WAIT_WINDOW_MS = 65_000;
/** How often a waiting row re-reads the tab for its result turn. */
export const CHANNEL_REPLY_RESULT_POLL_MS = 10_000;
/** The overall deadline, from `sent_at`. */
export const CHANNEL_REPLY_DEADLINE_MS = 2 * 60 * 60_000;
/** The backstop on Pub/Sub's own counter; `reply_attempts` is diagnostic. */
export const CHANNEL_REPLY_ATTEMPT_CUTOFF = 95;
/** A row with no reservation this far past `sent_at` expires silently. */
export const CHANNEL_REPLY_EXPIRY_MS = 3 * 60 * 60_000;
/** How long a turn the computer can't find may still appear. */
export const CHANNEL_REPLY_NOT_FOUND_GRACE_MS = 10 * 60_000;
/**
 * No read-back sooner than this after the latest send. It must exceed the
 * longest a send stopped mid-flight can still run (two 5 s calls around one
 * 3 s rate-limit wait, about 13 s), or a read could miss a post still landing.
 */
export const CHANNEL_REPLY_READBACK_FLOOR_MS = 20_000;
/** The read-back window around the latest send. */
export const CHANNEL_REPLY_READBACK_BEFORE_MS = 60_000;
export const CHANNEL_REPLY_READBACK_AFTER_MS = 120_000;
/** A rate limit up to this long is waited out in the handler, once. */
export const CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS = 3_000;
/** Each app call's own timeout. */
export const CHANNEL_REPLY_CALL_TIMEOUT_MS = 5_000;
/**
 * The latest a send may start after its reservation stamp: one that starts
 * later could still be landing when the next copy reads back at the floor.
 */
const CHANNEL_REPLY_SEND_START_MAX_MS =
  CHANNEL_REPLY_READBACK_FLOOR_MS -
  (2 * CHANNEL_REPLY_CALL_TIMEOUT_MS + CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS);

/** How long a tracked row follows its work, from `tracking_started_at`. */
export const CHANNEL_TRACKING_MAX_MS = 72 * 60 * 60_000;
/** A parked tracked row runs again after this long with no wake request. */
export const CHANNEL_TRACKING_BACKSTOP_MS = 20 * 60_000;
/** Posts per tracked row; progress posts stop one short of it. */
export const CHANNEL_TRACKING_POST_CAP = 6;
/** Updates one run processes before it nacks for the rest. */
export const CHANNEL_TRACKING_UPDATES_PER_RUN = 2;
/** The least time between card edits for a progress status. */
export const CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS = 2 * 60_000;
/** Runs that may fail to find an update's turn before it is skipped. */
export const CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX = 5;

export interface ChannelReplyContext {
  /** Pub/Sub's delivery attempt; unset when the subscription gives none. */
  readonly deliveryAttempt: number | undefined;
  /** Fires on shutdown: in-flight work releases and nacks. */
  readonly signal: AbortSignal;
}

/** A turn's task handoff, already worded for the app; null when none. */
export interface ChannelReplyHandoff {
  readonly title: string | null;
}

/** The text the reply worker posts, worded and rendered by the channel. */
export interface ChannelReplyCopy<N> {
  /** The longest reply body, before notes. */
  readonly replyBodyMax: number;
  /** The longest status line a card shows. */
  readonly statusLineMax: number;
  render(markdown: string, budget: number): ChannelRenderedText;
  truncationNote(): string;
  /** `title` is already escaped. */
  handoffNote(title: string | null): string;
  /** What a reply or a tracking post that ends tracking starts with; '' where none. */
  prefix(row: ChannelReplyRow<N>): string;
  /**
   * What a tracking post that needs the sender to act (the change into
   * blocked) starts with; '' where none.
   */
  attentionPrefix(row: ChannelReplyRow<N>): string;
  /**
   * A reply's text with its first owner-mention token turned into a mention
   * of the row's owner, the sender on a row that isn't ambient (CAN-9801); a
   * channel without it posts the text as written.
   */
  addressOwner?(row: ChannelReplyRow<N>, text: string): string;
  approval(row: ChannelReplyRow<N>): string;
  status(
    row: ChannelReplyRow<N>,
    kind: Exclude<ChannelReplyFinalKind, 'reply'>,
  ): string;
  statusLine(raw: string): string;
  cardText(base: string, line?: string): string;
  cardBase(text: string, edited: boolean): string;
  trackingLine(kind: ChannelTrackingLine): string;
  trackingExpiredPost(): string;
  trackingTurnStopped(row: ChannelReplyRow<N>): string;
}

/** Everything channel-specific the reply worker needs. */
export interface ChannelReplyBinding<K, N, C, T extends ChannelTarget> {
  readonly channel: ChannelId;
  /** The log line prefix, such as `slack_reply`. */
  readonly logPrefix: string;
  /** The log field a failed status call's error code is written under. */
  readonly errorField: string;
  /** The log field a failed mark removal's error code is written under. */
  readonly clearErrorField: string;
  logIds(key: K): Record<string, unknown>;
  readonly store: ChannelReplyStore<K, N>;
  /**
   * Work tracking's store. Required while `trackingEnabled`; a channel
   * whose tables can't track leaves both out and keeps the one-result path.
   */
  readonly tracking?: ChannelTrackingStore<K>;
  /** True only while the channel's waker runs, so a parked row wakes. */
  readonly trackingEnabled: boolean;
  resolve(row: ChannelReplyRow<N>): Promise<T>;
  /** A refusal that means the gate reads off or unavailable: retry. */
  isGateRefusal(reason: string): boolean;
  openSession(input: ChannelSessionTarget): Promise<ChannelSessionOpenResult>;
  /** The realm's credential; null when the install is gone or disabled. */
  credential(row: ChannelReplyRow<N>): Promise<C | null>;
  readonly egress: ChannelReplyEgress<C>;
  /** The key a slot's post is tagged with, which a copy reads back. */
  postKey(key: K, slot: ChannelPostSlot): string;
  /** The turn's task handoff, worded for the app. */
  findHandoff(
    reply: readonly RemoteControlChatMessage[],
  ): ChannelReplyHandoff | null;
  /** The `DispatchAction` names a transcript may carry. */
  readonly dispatchActionToolNames: ReadonlySet<string>;
  readonly copy: ChannelReplyCopy<N>;
  readonly logger: ChannelWorkerLogger;
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh claim token (a UUID). */
  newToken(): string;
}

/** A keyed post's slot: its key suffix. */
export type ChannelPostSlot =
  | 'final'
  | 'approval'
  | 'result'
  | `update:${number}`
  | 'update:expired';

const OUTCOME_OF_KIND: Readonly<Record<ChannelReplyFinalKind, string>> = {
  reply: 'replied',
  deadline: 'deadline',
  turn_stopped: 'turn_stopped',
  not_found: 'not_found',
};

const RESULT_OUTCOME_OF_KIND: Readonly<Record<ChannelReplyResultKind, string>> =
  {
    reply: 'result',
    deadline: 'result_deadline',
    turn_stopped: 'result_turn_stopped',
  };

/** Every outcome the reply worker writes; each fits `reply_outcome` (48). */
export function channelReplyOutcomes(): readonly string[] {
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
    'follow_up_lost',
    'ambient_quiet',
    'ambient_superseded',
    'ambient_stopped',
    'ambient_limited',
    'result_not_needed',
    ...['tracking_done', 'tracking_expired'].flatMap((outcome) => [
      outcome,
      `${outcome}:post_failed`,
      `${outcome}:post_unknown`,
    ]),
    'tracking_stopped',
    'tracking_superseded',
  ];
}

/** Thrown inside the work once the run stopped or a guarded write lost. */
class RunEndedError extends Error {
  override readonly name = 'RunEndedError';
}

class CredentialMissingError extends Error {
  override readonly name = 'CredentialMissingError';
}

/** A tracked path reached without a tracking store: a binding bug. */
class TrackingUnavailableError extends Error {
  override readonly name = 'TrackingUnavailableError';
}

type TrackingEnd = Exclude<ChannelTrackingState, 'active'>;

type WorkEnd =
  | {
      readonly kind: 'complete';
      readonly outcome: string;
      /** A tracked row's end state, written with the completion. */
      readonly tracking?: TrackingEnd;
    }
  | { readonly kind: 'retry'; readonly cause: string }
  /** A tracked row waits for its waker: ack with the claim cleared. */
  | { readonly kind: 'park'; readonly cause: string };

const complete = (outcome: string, tracking?: TrackingEnd): WorkEnd => ({
  kind: 'complete',
  outcome,
  ...(tracking === undefined ? {} : { tracking }),
});
const retry = (cause: string): WorkEnd => ({ kind: 'retry', cause });
const park = (cause: string): WorkEnd => ({ kind: 'park', cause });

/** Exhaustive: a new admission code fails to compile until it has a row. */
function openRefusalCause(code: ChannelSessionRefusal): string {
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

function retryAfterOf(result: ChannelCallResult): number | undefined {
  return !result.ok && result.error === CHANNEL_RATE_LIMITED
    ? result.retryAfterMs
    : undefined;
}

function findRetryAfterOf(result: ChannelFindResult): number | undefined {
  return 'error' in result && result.error === CHANNEL_RATE_LIMITED
    ? result.retryAfterMs
    : undefined;
}

type SessionAttempt<R> =
  | { readonly kind: 'result'; readonly result: R }
  | { readonly kind: 'refused'; readonly code: ChannelSessionRefusal }
  | { readonly kind: 'failed'; readonly cause: string };

type WaitAttempt = SessionAttempt<ChannelOrchestratorWaitResult>;

/** The result turn's answer, or why there is none yet. */
type ResultWait =
  | { readonly kind: 'turn'; readonly result: ChannelOrchestratorWaitResult }
  | { readonly kind: 'pending'; readonly cause: string };

type TurnWatchers = ChannelTurnStatus['watchers'];

/**
 * An ordinary reply's answer with any leading status marker stripped. The
 * exact no-reply marker passes through for the follow-up check, so a mention
 * or DM keeps its handling of it; a marker with nothing after it reads as no
 * answer.
 */
function replyAnswer(answer: string | null): string | null {
  if (answer === null || isNoReplyAnswer(answer)) return answer;
  return plainAnswer(answer);
}

/** Where the sender reads the row's posts. */
export function surfaceOfReply<N>(row: ChannelReplyRow<N>): ChannelSurface {
  return row.source === 'direct_message' ? 'dm' : 'thread';
}

/** One claimed attempt at one mapping row. */
class ReplyRun<K, N, C, T extends ChannelTarget> {
  readonly startedAt: number;
  readonly pastDeadline: boolean;
  /** Fires when the handler stopped waiting: late work must not post. */
  private readonly controller = new AbortController();
  private credentialValue: C | null = null;
  /**
   * The agent the latest turn status this run read names (CAN-9804): the
   * Orchestrator until a status says a named Bot answered. Read before any
   * post is reserved, so a post never looks it up.
   */
  private agentValue: ChannelPostAgent = { kind: 'orchestrator' };
  private markCleared = false;
  /** A follow-up's pending mark was added, by this run or an earlier one. */
  private markAdded: boolean;
  /** The final reply promised a result: confirming it doesn't finish. */
  private resultExpected: boolean;
  /** The row tracks its work: confirming the card parks it. */
  private trackingValue: boolean;
  /** When the card was last edited, this run's writes included. */
  cardEditedAt: Date | null;
  /** Confirmed update posts, this run's included. */
  postCount: number;
  private readonly onContextAbort = (): void => {
    this.controller.abort();
  };
  openMs: number | undefined;

  constructor(
    readonly key: K,
    readonly row: ChannelReplyRow<N>,
    readonly token: string,
    readonly claimAttempts: number,
    readonly context: ChannelReplyContext,
    readonly binding: ChannelReplyBinding<K, N, C, T>,
  ) {
    this.resultExpected = row.resultExpectedAt !== null;
    this.markAdded = row.pendingMarkedAt !== null;
    this.trackingValue = row.trackingState !== null;
    this.cardEditedAt = row.trackingCardEditedAt;
    this.postCount = row.trackingPostCount;
    this.startedAt = binding.now().getTime();
    // A tracked row's only deadline is the tracking limit: the delivery
    // cutoff doesn't apply, since the waker republishes it.
    this.pastDeadline =
      row.trackingState !== null
        ? this.startedAt >= this.trackingDeadline()
        : this.startedAt >= row.sentAt.getTime() + CHANNEL_REPLY_DEADLINE_MS ||
          (context.deliveryAttempt ?? 0) >= CHANNEL_REPLY_ATTEMPT_CUTOFF;
    if (context.signal.aborted) this.controller.abort();
    else {
      context.signal.addEventListener('abort', this.onContextAbort, {
        once: true,
      });
    }
  }

  get tracking(): boolean {
    return this.trackingValue;
  }

  /** The tracking store; a tracked path always has one. */
  get trackingStore(): ChannelTrackingStore<K> {
    const store = this.binding.tracking;
    if (store === undefined) throw new TrackingUnavailableError();
    return store;
  }

  /** When a tracked row stops following its work. */
  trackingDeadline(): number {
    return (
      (this.row.trackingStartedAt ?? this.row.sentAt).getTime() +
      CHANNEL_TRACKING_MAX_MS
    );
  }

  event(name: string): string {
    return `${this.binding.logPrefix}.${name}`;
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
      ...this.binding.logIds(this.key),
      deliveryAttempt: this.context.deliveryAttempt,
      replyAttempts: this.claimAttempts,
    };
  }

  guard(): void {
    if (this.signal.aborted) throw new RunEndedError();
  }

  /** A token-guarded write; a lost claim ends the run with no post. */
  async write(write: Promise<ChannelClaimedWrite>): Promise<void> {
    if ((await write) === 'claim_lost') throw new RunEndedError();
  }

  /** The wait's sleep: throws once the run stopped, so the loop ends. */
  readonly waitSleep = async (ms: number): Promise<void> => {
    await this.binding.sleep(ms, this.signal);
    this.guard();
  };

  setCredential(credential: C): void {
    this.credentialValue = credential;
  }

  get credential(): C {
    if (this.credentialValue === null) throw new CredentialMissingError();
    return this.credentialValue;
  }

  /** One app call, retried once after a short rate limit; stop-checked first. */
  async platformCall<R>(
    call: () => Promise<R>,
    retryAfter: (result: R) => number | undefined,
  ): Promise<R> {
    this.guard();
    const first = await call();
    const waitMs = retryAfter(first);
    if (waitMs === undefined || waitMs > CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS) {
      return first;
    }
    await this.binding.sleep(waitMs, this.signal);
    this.guard();
    return call();
  }

  /** Stores a long `Retry-After`, so later copies skip the app until then. */
  async storeRetryAfter(retryAfterMs: number | undefined): Promise<void> {
    if (
      retryAfterMs === undefined ||
      retryAfterMs <= CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS
    ) {
      return;
    }
    const at = new Date(this.binding.now().getTime() + retryAfterMs);
    await this.write(
      this.binding.store.setPlatformRetryAt(this.key, this.token, at),
    );
  }

  /**
   * Whose agent every post and card edit speaks for (CAN-9800): the row's
   * linked owner's Orchestrator, or the named Bot the computer routed the
   * message to, as its turn status said (CAN-9804).
   */
  get author(): ChannelPostAuthor {
    return { userId: this.row.userId, agent: this.agentValue };
  }

  /** Remembers the agent a located turn status names; see `agentValue`. */
  private noteAgent(status: ChannelTurnStatus): void {
    if (status.state === 'not_found') return;
    const picture =
      status.agentImageUrl === undefined
        ? {}
        : { imageUrl: status.agentImageUrl };
    this.agentValue =
      status.agent === undefined
        ? { kind: 'orchestrator', ...picture }
        : { kind: 'bot', name: status.agent.name, ...picture };
  }

  /**
   * The session, with every turn status read noting its agent and, for a
   * follow-up, whether its turn decided to reply.
   */
  private observed(
    session: ChannelOrchestratorSession,
  ): ChannelOrchestratorSession {
    return {
      ...session,
      turnStatus: async (target) => {
        const status = await session.turnStatus(target);
        this.noteAgent(status);
        if (target.userMessageId === this.row.userMessageId)
          await this.notePendingMark(status);
        return status;
      },
    };
  }

  /**
   * Adds a follow-up's pending mark once its unsettled turn decided to reply
   * (CAN-9846): one try, recorded first, never fatal. Skipped once a final
   * post is reserved, since the reply itself is the signal then.
   */
  private async notePendingMark(status: ChannelTurnStatus): Promise<void> {
    if (
      this.row.source !== 'follow_up' ||
      this.markAdded ||
      this.markCleared ||
      this.row.finalKind !== null ||
      status.replying !== true ||
      (status.state !== 'running' && status.state !== 'waiting_on_user')
    ) {
      return;
    }
    const { binding } = this;
    const markPending = binding.egress.markPending;
    if (markPending === undefined) return;
    let reserved: ChannelReplySlotReservation;
    try {
      reserved = await binding.store.reservePendingMark(
        this.key,
        this.token,
        binding.now(),
      );
    } catch {
      // Whether it was written is unknown: no mark, never a second one.
      binding.logger.warn(this.event('reaction_failed'), {
        ...this.logIds(),
        [binding.errorField]: 'reserve_failed',
      });
      return;
    }
    if (reserved === 'claim_lost') throw new RunEndedError();
    this.markAdded = true;
    if (reserved === 'already') return;
    this.guard();
    let error: string;
    try {
      const marked = await markPending(this.credential, this.row.target);
      if (marked.ok) return;
      error = marked.error;
    } catch {
      error = 'reaction_threw';
    }
    binding.logger.warn(this.event('reaction_failed'), {
      ...this.logIds(),
      [binding.errorField]: error,
    });
  }

  /**
   * Clears a follow-up's pending mark this row added (CAN-9846), on
   * completion, whatever the outcome: a turn that failed, stopped or ran out
   * of time never leaves it behind. A run that stopped meanwhile skips it.
   */
  async releasePendingMark(): Promise<void> {
    if (
      this.row.source !== 'follow_up' ||
      !this.markAdded ||
      this.credentialValue === null
    ) {
      return;
    }
    try {
      await this.clearPendingMark();
    } catch (error) {
      if (!(error instanceof RunEndedError)) throw error;
    }
  }

  post(text: string, slot: ChannelPostSlot): Promise<ChannelCallResult> {
    return this.platformCall(
      () =>
        this.binding.egress.postKeyed(
          this.credential,
          this.row.target,
          text,
          this.binding.postKey(this.key, slot),
          this.author,
        ),
      retryAfterOf,
    );
  }

  /** The keyed read around the latest send of a post. */
  readBack(
    reservedAt: number,
    slot: Exclude<ChannelPostSlot, 'approval'> = 'final',
  ): Promise<ChannelFindResult> {
    return this.platformCall(
      () =>
        this.binding.egress.findPosted(
          this.credential,
          this.row.target,
          this.binding.postKey(this.key, slot),
          {
            fromMs: reservedAt - CHANNEL_REPLY_READBACK_BEFORE_MS,
            toMs: reservedAt + CHANNEL_REPLY_READBACK_AFTER_MS,
          },
        ),
      findRetryAfterOf,
    );
  }

  /**
   * The pending mark is cleared after a reply, or for a follow-up that
   * needed no reply; tried once per delivery, never fatal. A row that used
   * the status instead finds nothing to clear, which reads as success.
   */
  async clearPendingMark(): Promise<void> {
    if (this.markCleared) return;
    this.markCleared = true;
    try {
      this.guard();
      const cleared = await this.binding.egress.clearPending(
        this.credential,
        this.row.target,
      );
      if (!cleared.ok) {
        this.binding.logger.warn(this.event('reaction_failed'), {
          ...this.logIds(),
          [this.binding.clearErrorField]: cleared.error,
        });
      }
    } catch (error) {
      if (error instanceof RunEndedError) throw error;
      this.binding.logger.warn(this.event('reaction_failed'), this.logIds());
    }
  }

  /**
   * Ends the conversation's "working" status, for a mention or DM row,
   * unless another row of the thread still holds it. Best effort: it never
   * throws and never changes the run's end. Each caller has already written
   * the row's own release.
   */
  async releaseStatus(): Promise<void> {
    if (this.row.source === 'follow_up' || this.row.source === 'ambient')
      return;
    const credential = this.credentialValue;
    if (credential === null) return;
    const { binding } = this;
    let held: boolean;
    try {
      held = await binding.store.hasOtherWorkingHolder(
        this.key,
        this.row,
        new Date(binding.now().getTime() - CHANNEL_REPLY_EXPIRY_MS),
      );
    } catch {
      binding.logger.warn(this.event('status_failed'), {
        ...this.logIds(),
        [binding.errorField]: 'holder_read_failed',
      });
      return;
    }
    if (held) return;
    let platformError: string;
    try {
      const result = await binding.egress.endWorking(
        credential,
        this.row.target,
      );
      if (result.ok) return;
      platformError = result.error;
    } catch {
      platformError = 'status_threw';
    }
    // Normal when the app or its plan has no such status.
    if (binding.egress.isWorkingUnavailable(platformError)) return;
    binding.logger.warn(this.event('status_failed'), {
      ...this.logIds(),
      [binding.errorField]: platformError,
    });
  }

  /**
   * Completes with the kind's outcome, clearing the mark for a reply. A reply
   * that promised a result keeps the mark and the row open for it; a card
   * parks. Their confirmed acknowledgment releases the status.
   */
  async finishConfirmed(kind: ChannelReplyFinalKind): Promise<WorkEnd> {
    if (kind === 'reply' && this.trackingValue) {
      await this.releaseStatus();
      return park('card_posted');
    }
    if (kind === 'reply' && this.resultExpected) {
      await this.releaseStatus();
      return retry('awaiting_result');
    }
    // An ambient message never had a mark (CAN-9801).
    if (kind === 'reply' && this.row.source !== 'ambient') {
      await this.clearPendingMark();
    }
    return complete(OUTCOME_OF_KIND[kind]);
  }

  /**
   * Records, before the final reply posts, that the reply promised more: a
   * tracked row when the desktop reported watcher facts and the binding
   * tracks work, otherwise one result.
   */
  async promiseFollowUp(watchers: TurnWatchers): Promise<void> {
    if (this.trackingValue || this.resultExpected) return;
    if (watchers !== undefined && this.binding.trackingEnabled) {
      await this.write(
        this.trackingStore.startTracking(
          this.key,
          this.token,
          this.binding.now(),
        ),
      );
      this.trackingValue = true;
      return;
    }
    await this.expectResult();
  }

  /** Records, before the final reply posts, that a result follows it. */
  async expectResult(): Promise<void> {
    if (this.resultExpected) return;
    await this.write(
      this.binding.store.expectResult(this.key, this.token, this.binding.now()),
    );
    this.resultExpected = true;
  }

  /** Completes a confirmed result, clearing the mark for an answer. */
  async finishResult(kind: ChannelReplyResultKind): Promise<WorkEnd> {
    if (kind === 'reply') await this.clearPendingMark();
    return complete(RESULT_OUTCOME_OF_KIND[kind]);
  }

  /**
   * Posts in the result slot: a first send reserves, a re-send under an
   * existing reservation restamps it first, and never switches its kind.
   */
  async postResult(
    kind: ChannelReplyResultKind,
    text: string,
    existing: boolean,
  ): Promise<WorkEnd> {
    const { binding } = this;
    const now = binding.now();
    if (existing) {
      if (this.row.resultKind !== kind) return retry('result_kind_held');
      await this.write(binding.store.restampResult(this.key, this.token, now));
    } else {
      const reserved = await binding.store.reserveResult(
        this.key,
        this.token,
        kind,
        now,
      );
      if (reserved === 'claim_lost') throw new RunEndedError();
      if (reserved === 'already') return retry('result_reserved');
    }
    if (
      binding.now().getTime() - now.getTime() >
      CHANNEL_REPLY_SEND_START_MAX_MS
    ) {
      return retry('reserve_slow');
    }
    const result = await this.post(text, 'result');
    const outcome = RESULT_OUTCOME_OF_KIND[kind];
    if (result.ok) {
      await this.write(
        binding.store.confirmResult(
          this.key,
          this.token,
          result.ref,
          binding.now(),
        ),
      );
      return this.finishResult(kind);
    }
    if (binding.egress.isUnknownDelivery(result.error)) {
      binding.logger.warn(this.event('post_unknown'), {
        ...this.logIds(),
        kind: `result_${kind}`,
        error: result.error,
      });
      return retry('post_unknown');
    }
    await this.write(binding.store.clearResult(this.key, this.token, now));
    if (binding.egress.isPermanent(result.error)) {
      binding.logger.error(this.event('post_failed'), {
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
    kind: ChannelReplyFinalKind,
    text: string,
    existing: boolean,
  ): Promise<WorkEnd> {
    const { binding } = this;
    const now = binding.now();
    if (existing) {
      if (this.row.finalKind !== kind) return retry('final_kind_held');
      await this.write(binding.store.restampFinal(this.key, this.token, now));
    } else {
      const reserved = await binding.store.reserveFinal(
        this.key,
        this.token,
        kind,
        now,
      );
      if (reserved.result === 'claim_lost') throw new RunEndedError();
      if (reserved.result === 'already') return retry('final_reserved');
    }
    return this.sendReservedFinal(kind, text, now);
  }

  /**
   * Posts an ambient reply (CAN-9801): first the ambient reservation, which
   * holds the thread's stop, the one-post-in-a-row rule and the limits, then
   * the send. Every refusal is silent. A re-send under an existing
   * reservation passed those gates already.
   */
  async postAmbientFinal(text: string, existing: boolean): Promise<WorkEnd> {
    if (existing) return this.postFinal('reply', text, true);
    const { binding } = this;
    const reserve = binding.store.reserveAmbientFinal;
    if (reserve === undefined) return complete('ambient_quiet');
    const now = binding.now();
    const reserved = await reserve(
      this.key,
      this.token,
      CHANNEL_AMBIENT_LIMITS,
      now,
    );
    switch (reserved) {
      case 'reserved':
        return this.sendReservedFinal('reply', text, now);
      case 'claim_lost':
        throw new RunEndedError();
      case 'already':
        return retry('final_reserved');
      case 'superseded':
      case 'stopped':
      case 'limited':
        return complete(`ambient_${reserved}`);
    }
  }

  /** Sends the final post under the reservation stamped `now`. */
  private async sendReservedFinal(
    kind: ChannelReplyFinalKind,
    text: string,
    now: Date,
  ): Promise<WorkEnd> {
    const { binding } = this;
    // A slow write leaves too little of the floor for the send: keep the
    // reservation and let the next copy read back, then send.
    if (
      binding.now().getTime() - now.getTime() >
      CHANNEL_REPLY_SEND_START_MAX_MS
    ) {
      return retry('reserve_slow');
    }
    const result = await this.post(text, 'final');
    const outcome = OUTCOME_OF_KIND[kind];
    if (result.ok) {
      // The text is kept with the ref: a card edit rebuilds from it.
      await this.write(
        binding.store.confirmFinal(
          this.key,
          this.token,
          result.ref,
          binding.now(),
          text,
        ),
      );
      return this.finishConfirmed(kind);
    }
    if (binding.egress.isUnknownDelivery(result.error)) {
      binding.logger.warn(this.event('post_unknown'), {
        ...this.logIds(),
        kind,
        error: result.error,
      });
      return retry('post_unknown');
    }
    await this.write(binding.store.clearFinal(this.key, this.token, now));
    if (binding.egress.isPermanent(result.error)) {
      binding.logger.error(this.event('post_failed'), {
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
    const { binding } = this;
    const now = binding.now();
    const reserved = await binding.store.reserveApproval(
      this.key,
      this.token,
      now,
    );
    if (reserved === 'claim_lost') throw new RunEndedError();
    if (reserved === 'already') return;
    const result = await this.post(binding.copy.approval(this.row), 'approval');
    if (result.ok) {
      await this.write(
        binding.store.confirmApproval(this.key, this.token, binding.now()),
      );
      await this.releaseStatus();
      return;
    }
    // Kept: an unknown post may have landed, and a permanent one never will.
    if (binding.egress.isUnknownDelivery(result.error)) {
      binding.logger.warn(this.event('post_unknown'), {
        ...this.logIds(),
        kind: 'approval',
        error: result.error,
      });
      return;
    }
    if (binding.egress.isPermanent(result.error)) {
      binding.logger.error(this.event('post_failed'), {
        ...this.logIds(),
        kind: 'approval',
        error: result.error,
      });
      return;
    }
    // A definite, non-permanent refusal: nothing was posted, so the slot is
    // freed and a later copy may post the status once.
    await this.write(binding.store.clearApproval(this.key, this.token, now));
    await this.storeRetryAfter(result.retryAfterMs);
  }

  /** Opens the session and waits for the turn the app message started. */
  waitForTurn(target: ChannelSessionTarget): Promise<WaitAttempt> {
    return this.withSession(target, (session, deadline) =>
      waitForOrchestratorReply(
        session,
        { chatId: this.row.chatId, userMessageId: this.row.userMessageId },
        {
          deadline,
          now: () => this.binding.now().getTime(),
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
  async withSession<R>(
    target: ChannelSessionTarget,
    work: (session: ChannelOrchestratorSession, deadline: number) => Promise<R>,
  ): Promise<SessionAttempt<R>> {
    const { binding } = this;
    const openStart = binding.now().getTime();
    const opening = binding.openSession(target).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        CHANNEL_REPLY_OPEN_TIMEOUT_MS,
      );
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
    this.openMs = binding.now().getTime() - openStart;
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
      const now = binding.now().getTime();
      const deadline = Math.min(
        now + CHANNEL_REPLY_WAIT_BUDGET_MS,
        this.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS,
        this.row.trackingState !== null
          ? this.trackingDeadline()
          : this.row.sentAt.getTime() + CHANNEL_REPLY_DEADLINE_MS,
      );
      const result = await work(this.observed(opened.session), deadline);
      return { kind: 'result', result };
    } catch (error) {
      if (error instanceof RunEndedError) throw error;
      return { kind: 'failed', cause: 'wait_failed' };
    } finally {
      release();
    }
  }
}

type AnyRun<K, N, C, T extends ChannelTarget> = ReplyRun<K, N, C, T>;

/**
 * The reply text: the sender's prefix, the rendered body, the truncation
 * note and the handoff note. A card's body leaves room for the status line
 * its first edit adds.
 */
function replyText<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  answer: string | null,
  handoff: ChannelReplyHandoff | null,
  bodyBudget: number = run.binding.copy.replyBodyMax,
): string {
  const { copy } = run.binding;
  const pieces: string[] = [];
  if (answer !== null) {
    const { body, truncated } = copy.render(answer, bodyBudget);
    if (body !== '') pieces.push(body);
    if (truncated) pieces.push(copy.truncationNote());
  }
  if (handoff !== null) pieces.push(copy.handoffNote(handoff.title));
  const text = `${copy.prefix(run.row)}${pieces.join('\n\n')}`;
  // Every reply, not only an ambient one: an ambient turn leaves the token
  // in the owner's tab, where a later turn can copy it (CAN-9801).
  return copy.addressOwner?.(run.row, text) ?? text;
}

/** Everything that runs under the claim and the timeout. */
async function runClaimed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;
  const sentAt = row.sentAt.getTime();

  // A stored `Retry-After`, then the credential.
  if (
    row.platformRetryAt !== null &&
    row.platformRetryAt.getTime() > binding.now().getTime()
  ) {
    return retry(`${binding.channel}_retry_after`);
  }
  let credential: C | null;
  try {
    credential = await binding.credential(row);
  } catch {
    return retry('bot_token_refresh_failed');
  }
  if (credential === null) return complete('install_disabled');
  run.setCredential(credential);

  // The final post is already confirmed: finish. This runs before the
  // re-resolve on purpose: it posts nothing and reads nothing from the
  // computer, and clearing the mark on a reply already posted is
  // idempotent. A row waiting on its result or tracking its work goes
  // straight on, so its polls make no status call.
  if (row.finalPostedAt !== null && row.finalKind !== null) {
    if (row.finalKind === 'reply' && row.trackingState !== null) {
      return runTracking(run);
    }
    if (row.finalKind === 'reply' && row.resultExpectedAt !== null) {
      return runResult(run);
    }
    return run.finishConfirmed(row.finalKind);
  }

  // Reserved but not confirmed: read the conversation before any re-send.
  let carried: ChannelReplyFinalKind | null = null;
  if (row.finalKind !== null) {
    const kind = row.finalKind;
    const reservedAt = (row.finalReservedAt ?? row.sentAt).getTime();
    if (
      binding.now().getTime() <
      reservedAt + CHANNEL_REPLY_READBACK_FLOOR_MS
    ) {
      return retry('readback_floor');
    }
    const read = await run.readBack(reservedAt);
    if ('found' in read && read.found) {
      await run.write(
        binding.store.confirmFinal(run.key, run.token, read.ref, binding.now()),
      );
      return run.finishConfirmed(kind);
    }
    const unknownOutcome = `${OUTCOME_OF_KIND[kind]}:post_unknown`;
    if ('error' in read && binding.egress.isPermanent(read.error)) {
      binding.logger.warn(run.event('post_unknown'), {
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
        binding.logger.warn(run.event('post_unknown'), {
          ...run.logIds(),
          kind,
        });
        return complete(unknownOutcome);
      }
      // A busy conversation past the page cap reads `incomplete`; logged
      // apart so it can be counted.
      return retry(
        'incomplete' in read ? 'readback_incomplete' : 'readback_unresolved',
      );
    }
    // Not found. A reply past the deadline never switches kinds and opens
    // no session: zero posts is the accepted cost.
    if (kind === 'reply' && run.pastDeadline) {
      binding.logger.warn(run.event('post_unknown'), { ...run.logIds(), kind });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  // Expired: an old row with nothing reserved ends silently.
  if (
    row.finalKind === null &&
    binding.now().getTime() >= sentAt + CHANNEL_REPLY_EXPIRY_MS
  ) {
    return complete('expired');
  }

  // Re-resolve the sender: gates every new post and every computer read.
  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

  // Status posts that need no computer read.
  if (carried !== null && carried !== 'reply') {
    return run.postFinal(carried, binding.copy.status(row, carried), true);
  }
  // An ambient message's sender never hears about the owner's computer.
  if (run.pastDeadline && carried === null && row.source === 'ambient') {
    return complete('expired');
  }
  if (run.pastDeadline && carried === null) {
    return run.postFinal(
      'deadline',
      binding.copy.status(row, 'deadline'),
      false,
    );
  }

  // An offline computer waits for a later attempt.
  if (!target.desktop.online) return retry('open_host_offline');

  // Open and wait, leaving time to post.
  if (binding.now().getTime() >= run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }
  const waited = await run.waitForTurn({
    userId: target.userId,
    relayDeviceId: target.desktop.relayDeviceId,
    online: target.desktop.online,
  });
  if (waited.kind === 'refused') {
    const cause = openRefusalCause(waited.code);
    binding.logger.info(run.event('open_refused'), {
      ...run.logIds(),
      code: waited.code,
    });
    return retry(cause);
  }
  if (waited.kind === 'failed') return retry(waited.cause);

  // Act on the turn.
  const existing = carried === 'reply';
  const result = waited.result;
  binding.logger.info(run.event('turn_state'), {
    ...run.logIds(),
    state: result.state,
    openMs: run.openMs,
  });
  if (row.source === 'ambient') return actOnAmbientTurn(run, result, existing);
  switch (result.state) {
    case 'completed': {
      const answer = replyAnswer(finalAnswerText(result.reply));
      const handoff = binding.findHandoff(result.reply);
      // The desktop's own fact rescues arming when the transcript's tool
      // input was cut; the receipt read covers older desktops.
      const armed =
        result.watchers?.armedThisTurn === true ||
        findArmedResultWatcher(result.reply, binding.dispatchActionToolNames);
      const bodyBudget =
        armed && result.watchers !== undefined && binding.trackingEnabled
          ? binding.copy.replyBodyMax - binding.copy.statusLineMax
          : binding.copy.replyBodyMax;
      // A follow-up that wasn't for the bot: the marker is never posted.
      // With a task handoff the note posts alone (a redelivery re-sends the
      // same note under its reservation); without one nothing is reserved,
      // so `final_posted_at` stays null and the window doesn't extend.
      if (
        row.source === 'follow_up' &&
        answer !== null &&
        isNoReplyAnswer(answer)
      ) {
        if (handoff !== null) {
          if (armed) await run.promiseFollowUp(result.watchers);
          return run.postFinal(
            'reply',
            replyText(run, null, handoff, bodyBudget),
            existing,
          );
        }
        if (existing) return retry('reply_unreadable');
        await run.clearPendingMark();
        return complete('no_reply_needed');
      }
      if (answer !== null || handoff !== null) {
        if (armed) await run.promiseFollowUp(result.watchers);
        return run.postFinal(
          'reply',
          replyText(run, answer, handoff, bodyBudget),
          existing,
        );
      }
      if (existing) return retry('reply_unreadable');
      return run.postFinal(
        'turn_stopped',
        binding.copy.status(row, 'turn_stopped'),
        false,
      );
    }
    case 'failed':
    case 'cancelled':
      if (existing) return retry('reply_unreadable');
      return run.postFinal(
        'turn_stopped',
        binding.copy.status(row, 'turn_stopped'),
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
        binding.now().getTime() < sentAt + CHANNEL_REPLY_NOT_FOUND_GRACE_MS
      ) {
        return retry(`turn_${result.state}`);
      }
      // A follow-up didn't address the bot, so one the computer no longer
      // has (not found, or its reply unreadable) posts nothing; several lost
      // in one thread would each say "Mention me again". The outcome is
      // stored and logged with the completion, so a drop stays visible.
      if (row.source === 'follow_up') {
        await run.clearPendingMark();
        return complete('follow_up_lost');
      }
      return run.postFinal(
        'not_found',
        binding.copy.status(row, 'not_found'),
        false,
      );
  }
}

/**
 * An ambient turn's end (CAN-9801): only a useful answer is posted, through
 * the ambient reservation. Silence (the no-reply marker or no answer), a
 * turn that failed, stopped or waits on the owner, and a turn that can't be
 * read all end quietly: the sender didn't ask this agent, and never hears
 * about the owner's computer. A task handoff can't happen (an ambient turn
 * starts no work) and is never posted.
 */
async function actOnAmbientTurn<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  result: ChannelOrchestratorWaitResult,
  existing: boolean,
): Promise<WorkEnd> {
  const { binding, row } = run;
  switch (result.state) {
    case 'completed': {
      const answer = replyAnswer(finalAnswerText(result.reply));
      if (answer === null || isNoReplyAnswer(answer)) {
        if (existing) return retry('reply_unreadable');
        return complete('no_reply_needed');
      }
      return run.postAmbientFinal(replyText(run, answer, null), existing);
    }
    case 'timed_out':
      return retry('turn_running');
    case 'not_found':
    case 'unavailable':
      if (
        existing ||
        binding.now().getTime() <
          row.sentAt.getTime() + CHANNEL_REPLY_NOT_FOUND_GRACE_MS
      ) {
        return retry(`turn_${result.state}`);
      }
      return complete('ambient_quiet');
    case 'failed':
    case 'cancelled':
    case 'waiting_on_user':
      if (existing) return retry('reply_unreadable');
      return complete('ambient_quiet');
  }
}

/**
 * Re-resolves the sender: the gate on every new post and every computer
 * read. Ends the row when the link or its computer changed.
 */
async function resolveSender<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<
  | { readonly end: WorkEnd }
  | { readonly target: Extract<ChannelTarget, { ok: true }> }
> {
  const { binding, row } = run;
  let target: ChannelTarget;
  try {
    target = await binding.resolve(row);
  } catch {
    return { end: retry('resolve_failed') };
  }
  if (!target.ok) {
    if (binding.isGateRefusal(target.reason) && !run.pastDeadline) {
      return { end: retry(`gate_${target.reason}`) };
    }
    binding.logger.info(run.event('link_changed'), {
      ...run.logIds(),
      reason: target.reason,
      reservationOutstanding: row.finalKind !== null,
    });
    return { end: complete('link_changed') };
  }
  if (
    target.linkId !== row.linkId ||
    target.desktop.remoteId !== row.remoteId
  ) {
    binding.logger.info(run.event('link_changed'), {
      ...run.logIds(),
      reason:
        target.linkId !== row.linkId ? 'link_differs' : 'computer_differs',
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
async function waitForResultTurn<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  session: ChannelOrchestratorSession,
  deadline: number,
): Promise<ResultWait> {
  const { binding, row } = run;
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
        const claimed = await binding.store.claimResultMessage(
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
      const remaining = deadline - binding.now().getTime();
      if (remaining <= CHANNEL_REPLY_RESULT_POLL_MS) {
        return { kind: 'pending', cause: 'awaiting_result' };
      }
      await run.waitSleep(CHANNEL_REPLY_RESULT_POLL_MS);
    }
  }
  const result = await waitForOrchestratorReply(
    session,
    { chatId: row.chatId, userMessageId: messageId },
    { deadline, now: () => binding.now().getTime(), sleep: run.waitSleep },
  );
  return { kind: 'turn', result };
}

/**
 * The result phase of a row whose acknowledgment is confirmed: one post in
 * the result slot, replay-safe like the final post, under the same consent
 * check and deadline.
 */
async function runResult<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;

  // The result is confirmed: finish with the kind that posted.
  if (row.resultPostedAt !== null && row.resultKind !== null) {
    return run.finishResult(row.resultKind);
  }

  // Reserved but not confirmed: read the conversation before any re-send.
  let carried: ChannelReplyResultKind | null = null;
  if (row.resultKind !== null && row.resultReservedAt !== null) {
    const kind = row.resultKind;
    const reservedAt = row.resultReservedAt.getTime();
    if (
      binding.now().getTime() <
      reservedAt + CHANNEL_REPLY_READBACK_FLOOR_MS
    ) {
      return retry('readback_floor');
    }
    const read = await run.readBack(reservedAt, 'result');
    if ('found' in read && read.found) {
      await run.write(
        binding.store.confirmResult(
          run.key,
          run.token,
          read.ref,
          binding.now(),
        ),
      );
      return run.finishResult(kind);
    }
    const unknownOutcome = `${RESULT_OUTCOME_OF_KIND[kind]}:post_unknown`;
    if ('error' in read && binding.egress.isPermanent(read.error)) {
      binding.logger.warn(run.event('post_unknown'), {
        ...run.logIds(),
        kind: `result_${kind}`,
        error: read.error,
      });
      return complete(unknownOutcome);
    }
    if (!('found' in read)) {
      if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
      if (run.pastDeadline) {
        binding.logger.warn(run.event('post_unknown'), {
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
      binding.logger.warn(run.event('post_unknown'), {
        ...run.logIds(),
        kind: `result_${kind}`,
      });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  // Re-resolve the sender, as for the final post.
  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

  // A carried status re-posts its own text; no result by the deadline says
  // where to look instead.
  if (carried !== null && carried !== 'reply') {
    return run.postResult(carried, binding.copy.status(row, carried), true);
  }
  if (run.pastDeadline) {
    return run.postResult(
      'deadline',
      binding.copy.status(row, 'deadline'),
      false,
    );
  }

  // An offline computer waits for a later attempt.
  if (!target.desktop.online) return retry('open_host_offline');
  if (binding.now().getTime() >= run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }

  // Find the result turn and wait for it.
  const waited = await run.withSession(
    {
      userId: target.userId,
      relayDeviceId: target.desktop.relayDeviceId,
      online: target.desktop.online,
    },
    (session, deadline) => waitForResultTurn(run, session, deadline),
  );
  if (waited.kind === 'refused') {
    binding.logger.info(run.event('open_refused'), {
      ...run.logIds(),
      code: waited.code,
    });
    return retry(openRefusalCause(waited.code));
  }
  if (waited.kind === 'failed') return retry(waited.cause);
  if (waited.result.kind === 'pending') return retry(waited.result.cause);

  // Act on the result turn.
  const existing = carried === 'reply';
  const result = waited.result.result;
  binding.logger.info(run.event('result_turn_state'), {
    ...run.logIds(),
    state: result.state,
    openMs: run.openMs,
  });
  switch (result.state) {
    case 'completed': {
      const raw = finalAnswerText(result.reply);
      const handoff = binding.findHandoff(result.reply);
      // A leading status marker never posts raw: guidance and row kind can
      // disagree (an in-flight legacy row after the desktop switched).
      const answer = raw === null ? null : plainAnswer(raw);
      if (raw !== null && answer === null) {
        if (existing) return retry('result_unreadable');
        await run.clearPendingMark();
        return complete('result_not_needed');
      }
      if (answer !== null || handoff !== null) {
        return run.postResult(
          'reply',
          replyText(run, answer, handoff),
          existing,
        );
      }
      if (existing) return retry('result_unreadable');
      return run.postResult(
        'turn_stopped',
        binding.copy.status(row, 'turn_stopped'),
        false,
      );
    }
    case 'failed':
    case 'cancelled':
      if (existing) return retry('result_unreadable');
      return run.postResult(
        'turn_stopped',
        binding.copy.status(row, 'turn_stopped'),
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

async function runClaimedSafely<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd | 'ended'> {
  try {
    return await runClaimed(run);
  } catch (error) {
    if (error instanceof RunEndedError) return 'ended';
    return retry(
      error instanceof CredentialMissingError ? 'bot_token_missing' : 'error',
    );
  }
}

async function releaseQuietly<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<void> {
  try {
    await run.binding.store.release(run.key, run.token);
  } catch {
    run.binding.logger.warn(run.event('release_failed'), run.logIds());
  }
}

async function completeRun<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  outcome: string,
  tracking?: TrackingEnd,
): Promise<'ack' | 'nack'> {
  const { binding } = run;
  let written: ChannelClaimedWrite;
  try {
    written = await binding.store.complete(
      run.key,
      run.token,
      outcome,
      binding.now(),
      tracking,
    );
  } catch {
    binding.logger.error(run.event('complete_failed'), {
      ...run.logIds(),
      outcome,
    });
    await releaseQuietly(run);
    return 'nack';
  }
  if (written === 'claim_lost') {
    binding.logger.warn(run.event('claim_lost'), run.logIds());
    return 'nack';
  }
  // Every outcome but `install_disabled`, which has no credential to call with.
  if (outcome !== 'install_disabled') {
    await run.releaseStatus();
    await run.releasePendingMark();
  }
  const now = binding.now().getTime();
  binding.logger.info(run.event('completed'), {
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
export async function handleChannelReplyJob<K, N, C, T extends ChannelTarget>(
  key: K | null,
  context: ChannelReplyContext,
  binding: ChannelReplyBinding<K, N, C, T>,
): Promise<'ack' | 'nack'> {
  try {
    return await handleJob(key, context, binding);
  } catch {
    binding.logger.error(`${binding.logPrefix}.unexpected_error`, {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'nack';
  }
}

async function handleJob<K, N, C, T extends ChannelTarget>(
  key: K | null,
  context: ChannelReplyContext,
  binding: ChannelReplyBinding<K, N, C, T>,
): Promise<'ack' | 'nack'> {
  const event = (name: string): string => `${binding.logPrefix}.${name}`;
  // The job and the row.
  if (key === null) {
    binding.logger.warn(event('malformed_job'), {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'ack';
  }
  const ids = {
    ...binding.logIds(key),
    deliveryAttempt: context.deliveryAttempt,
  };
  let row: ChannelReplyRow<N> | null;
  try {
    row = await binding.store.load(key);
  } catch {
    binding.logger.warn(event('load_failed'), ids);
    return 'nack';
  }
  if (row === null || row.replyCompletedAt !== null) {
    binding.logger.info(event('skipped'), {
      ...ids,
      state: row === null ? 'missing' : 'settled',
    });
    return 'ack';
  }

  // The claim. A copy that meets a live claim nacks; it never acks an
  // unfinished row, because after a crash it may be the only copy left.
  if (context.signal.aborted) return 'nack';
  const token = binding.newToken();
  let claimed: ChannelReplyClaimResult;
  try {
    claimed = await binding.store.claim(
      key,
      token,
      CHANNEL_REPLY_CLAIM_LEASE_MS,
    );
  } catch {
    binding.logger.warn(event('claim_failed'), ids);
    return 'nack';
  }
  if (!claimed.ok) {
    if (claimed.reason === 'completed') return 'ack';
    binding.logger.info(event('claim_held'), ids);
    return 'nack';
  }
  // Reload under the claim: another copy may have written after the read.
  try {
    row = await binding.store.load(key);
  } catch {
    row = null;
  }
  if (row === null || row.replyCompletedAt !== null) {
    await binding.store.release(key, token).catch(() => undefined);
    return row === null ? 'nack' : 'ack';
  }

  // The work timeout; everything below runs inside it.
  const run = new ReplyRun(key, row, token, claimed.attempts, context, binding);
  try {
    return await runAndSettle(run);
  } finally {
    run.dispose();
  }
}

async function runAndSettle<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<'ack' | 'nack'> {
  const { binding, context } = run;
  const stop = stopSignal(context.signal, CHANNEL_REPLY_WORK_TIMEOUT_MS);
  const end = await Promise.race([runClaimedSafely(run), stop.promise]);
  stop.cancel();
  if (end === 'timeout' || end === 'aborted') {
    run.stop();
    binding.logger.warn(run.event('stopped'), { ...run.logIds(), cause: end });
    await releaseQuietly(run);
    return 'nack';
  }
  if (end === 'ended') {
    binding.logger.warn(run.event('claim_lost'), run.logIds());
    return 'nack';
  }
  if (end.kind === 'complete') {
    return completeRun(run, end.outcome, end.tracking);
  }
  // A tracked row that keeps retrying past the delivery cutoff parks: the
  // waker, not Pub/Sub's backoff, brings it back.
  if (
    end.kind === 'park' ||
    (run.tracking &&
      (context.deliveryAttempt ?? 0) >= CHANNEL_REPLY_ATTEMPT_CUTOFF)
  ) {
    return parkRun(run, end.cause);
  }
  binding.logger.info(run.event('retrying'), {
    ...run.logIds(),
    cause: end.cause,
    pastDeadline: run.pastDeadline,
  });
  await releaseQuietly(run);
  return 'nack';
}

// ---------------------------------------------------------------------------
// Work tracking
// ---------------------------------------------------------------------------

async function parkRun<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  cause: string,
): Promise<'ack' | 'nack'> {
  const { binding } = run;
  let written: ChannelClaimedWrite;
  try {
    written = await run.trackingStore.park(run.key, run.token);
  } catch {
    binding.logger.warn(run.event('park_failed'), run.logIds());
    await releaseQuietly(run);
    return 'nack';
  }
  if (written === 'claim_lost') {
    binding.logger.warn(run.event('claim_lost'), run.logIds());
    return 'nack';
  }
  binding.logger.info(run.event('parked'), {
    ...run.logIds(),
    cause,
    postCount: run.postCount,
  });
  return 'ack';
}

type CardEdit = 'edited' | 'refused' | 'failed';

/**
 * Edits the card's status line. `refused` when it can never be edited (no
 * card ref, or a permanent edit error); `failed` when this attempt didn't
 * land (the card can't be read, or a transient error), and is tried again
 * later. `line` is already app text.
 *
 * CAN-10212: the card is rebuilt from the base the worker posted, so an
 * edit makes no read: a Slack read-back spends the workspace's one
 * `conversations.replies` call a minute that the agent's thread read needs.
 * Only a row with no stored base reads the card back.
 */
async function editCard<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  line: string,
): Promise<CardEdit> {
  const { binding, row } = run;
  const ref = row.finalMessageRef;
  if (ref === null) return 'refused';
  const base = row.finalCardBase ?? (await readCardBase(run));
  if (base === null) return 'failed';
  const text = binding.copy.cardText(base, line);
  const result = await run.platformCall(
    () =>
      binding.egress.editPosted(
        run.credential,
        row.target,
        ref,
        text,
        run.author,
      ),
    retryAfterOf,
  );
  if (result.ok) return 'edited';
  if (binding.egress.isPermanentEdit(result.error)) return 'refused';
  await run.storeRetryAfter(result.retryAfterMs);
  return 'failed';
}

/** The card's base from the app's copy of it; null when it can't be read. */
async function readCardBase<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<string | null> {
  const { binding, row } = run;
  const read = await run.readBack(
    (row.finalReservedAt ?? row.sentAt).getTime(),
    'final',
  );
  if (!('found' in read) || !read.found || read.text === undefined) {
    if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
    return null;
  }
  return binding.copy.cardBase(read.text, run.cardEditedAt !== null);
}

/** Edits the card and records it; best effort for an end line. */
async function editCardAndMark<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  line: string,
  updateId: bigint | null,
): Promise<CardEdit> {
  const edited = await editCard(run, line);
  if (edited === 'edited') {
    const now = run.binding.now();
    await run.write(
      run.trackingStore.markCardEdited(run.key, run.token, updateId, now),
    );
    run.cardEditedAt = now;
  }
  return edited;
}

/** Ends tracking: the card's last line, the mark cleared, the row completed. */
async function endTracking<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  state: TrackingEnd,
  outcome: string,
  cardLine: string | null,
): Promise<WorkEnd> {
  if (cardLine !== null) await editCardAndMark(run, cardLine, null);
  await run.clearPendingMark();
  run.binding.logger.info(run.event('tracking_ended'), {
    ...run.logIds(),
    state,
    postCount: run.postCount,
  });
  return complete(outcome, state);
}

type UpdatePost =
  | { readonly kind: 'posted' }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'end'; readonly end: WorkEnd };

function updateSlot(
  update: ChannelUpdateRow,
): 'update:expired' | `update:${number}` {
  return update.messageId.startsWith('expired:')
    ? 'update:expired'
    : `update:${update.seq}`;
}

/** A tracking line's text. */
function line<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  kind: ChannelTrackingLine,
): string {
  return run.binding.copy.trackingLine(kind);
}

/**
 * One update's post, replay-safe like the result post: reserved (only while
 * tracking is active, unless `anyState`), confirmed after, and read back by
 * a later run when its delivery is unknown.
 */
async function postUpdate<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  text: string,
  failedOutcome: 'tracking_done' | 'tracking_expired',
  anyState = false,
): Promise<UpdatePost> {
  const { binding } = run;
  const tracking = run.trackingStore;
  const now = binding.now();
  const reserved = await tracking.reserveUpdate(
    run.key,
    run.token,
    update.id,
    now,
    anyState,
  );
  if (reserved === 'claim_lost') throw new RunEndedError();
  if (reserved === 'stopped') return { kind: 'stopped' };
  if (reserved === 'already') {
    return { kind: 'end', end: retry('update_reserved') };
  }
  if (
    binding.now().getTime() - now.getTime() >
    CHANNEL_REPLY_SEND_START_MAX_MS
  ) {
    return { kind: 'end', end: retry('reserve_slow') };
  }
  const result = await run.post(text, updateSlot(update));
  if (result.ok) {
    await run.write(
      tracking.confirmUpdate(
        run.key,
        run.token,
        update.id,
        result.ref,
        binding.now(),
      ),
    );
    run.postCount += 1;
    return { kind: 'posted' };
  }
  if (binding.egress.isUnknownDelivery(result.error)) {
    binding.logger.warn(run.event('post_unknown'), {
      ...run.logIds(),
      kind: 'update',
      seq: update.seq,
      error: result.error,
    });
    return { kind: 'end', end: retry('post_unknown') };
  }
  await run.write(tracking.clearUpdate(run.key, run.token, update.id, now));
  if (binding.egress.isPermanent(result.error)) {
    binding.logger.error(run.event('post_failed'), {
      ...run.logIds(),
      kind: 'update',
      seq: update.seq,
      error: result.error,
    });
    const expired = failedOutcome === 'tracking_expired';
    return {
      kind: 'end',
      end: await endTracking(
        run,
        expired ? 'expired' : 'done',
        `${failedOutcome}:post_failed`,
        line(run, expired ? 'expired' : 'finished'),
      ),
    };
  }
  await run.storeRetryAfter(result.retryAfterMs);
  return { kind: 'end', end: retry(`post_refused:${result.error}`) };
}

/**
 * An update reserved but not finished: a confirmed post is finished, and an
 * unconfirmed one is read back from the conversation, before anything else.
 * Null when nothing is left to do here (finished, or the read found nothing
 * and the reservation was cleared, so the update is processed again).
 */
async function resolveUnfinishedPost<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
): Promise<WorkEnd | null> {
  const { binding } = run;
  const reservedAt = update.reservedAt;
  if (reservedAt === null) return null;
  const slot = updateSlot(update);
  const expired = slot === 'update:expired';
  // Confirmed but not finished (a crash between the two writes): the post
  // landed and was counted, so only the finish is left.
  if (update.postedAt !== null) return finishLandedPost(run, update, expired);
  if (
    binding.now().getTime() <
    reservedAt.getTime() + CHANNEL_REPLY_READBACK_FLOOR_MS
  ) {
    return retry('readback_floor');
  }
  const read = await run.readBack(reservedAt.getTime(), slot);
  if ('found' in read && read.found) {
    await run.write(
      run.trackingStore.confirmUpdate(
        run.key,
        run.token,
        update.id,
        read.ref,
        binding.now(),
      ),
    );
    run.postCount += 1;
    return finishLandedPost(run, update, expired);
  }
  const unknownOutcome = expired
    ? 'tracking_expired:post_unknown'
    : 'tracking_done:post_unknown';
  const unknownState: TrackingEnd = expired ? 'expired' : 'done';
  const unknownLine = line(run, expired ? 'expired' : 'finished');
  if ('error' in read && binding.egress.isPermanent(read.error)) {
    binding.logger.warn(run.event('post_unknown'), {
      ...run.logIds(),
      kind: 'update',
      seq: update.seq,
      error: read.error,
    });
    return endTracking(run, unknownState, unknownOutcome, unknownLine);
  }
  if (!('found' in read)) {
    if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
    if (run.pastDeadline) {
      binding.logger.warn(run.event('post_unknown'), {
        ...run.logIds(),
        kind: 'update',
        seq: update.seq,
      });
      return endTracking(run, unknownState, unknownOutcome, unknownLine);
    }
    return retry(
      'incomplete' in read ? 'readback_incomplete' : 'readback_unresolved',
    );
  }
  // Not found: nothing landed, so the update is processed again.
  await run.write(
    run.trackingStore.clearUpdate(run.key, run.token, update.id, reservedAt),
  );
  return null;
}

/** An update whose post landed: finished, and tracking ended when it says. */
async function finishLandedPost<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  expired: boolean,
): Promise<WorkEnd | null> {
  await run.write(
    run.trackingStore.finishUpdate(
      run.key,
      run.token,
      update.id,
      expired ? 'expired' : 'post',
      run.binding.now(),
    ),
  );
  if (expired) {
    return endTracking(
      run,
      'expired',
      'tracking_expired',
      line(run, 'expired'),
    );
  }
  await run.clearPendingMark();
  if (update.statusKind === 'done') {
    return endTracking(run, 'done', 'tracking_done', null);
  }
  return null;
}

/** The status a stored update carried, by its kind. */
function lastStatusKind(
  updates: readonly ChannelUpdateRow[],
  exceptId: bigint,
): ChannelUpdateStatusKind | null {
  for (let index = updates.length - 1; index >= 0; index -= 1) {
    const update = updates[index];
    if (update === undefined || update.id === exceptId) continue;
    if (update.completedAt !== null && update.statusKind !== null) {
      return update.statusKind;
    }
  }
  return null;
}

/**
 * The tracked row's run: one bounded pass over its unprocessed updates,
 * under the same consent check as every other post.
 */
async function runTracking<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;
  const tracking = run.trackingStore;

  // Re-resolve the sender: gates every post, edit, read-back and computer
  // read. A changed link ends tracking with no edit.
  const resolved = await resolveSender(run);
  if ('end' in resolved) {
    const end = resolved.end;
    return end.kind === 'complete' ? complete(end.outcome, 'stopped') : end;
  }
  const { target } = resolved;

  // An update post reserved but not finished is resolved first: read back
  // when unconfirmed, finished when confirmed.
  let updates = await tracking.loadUpdates(row.id);
  const unfinished = updates.find(
    (update) => update.reservedAt !== null && update.completedAt === null,
  );
  if (unfinished !== undefined) {
    const end = await resolveUnfinishedPost(run, unfinished);
    if (end !== null) return end;
    updates = await tracking.loadUpdates(row.id);
  }

  // The asker stopped it: the card says so, no post.
  if (row.trackingState === 'stopped') {
    return endTracking(
      run,
      'stopped',
      'tracking_stopped',
      line(run, 'stopped'),
    );
  }
  if (row.trackingState !== 'active') {
    // Ended but not completed (a crash between writes): finish quietly.
    return endTracking(
      run,
      row.trackingState ?? 'done',
      `tracking_${row.trackingState ?? 'done'}`,
      null,
    );
  }

  // Past the limit: one unmentioned post, then the card, even with the
  // computer off.
  if (run.pastDeadline) return expireTracking(run);

  // An offline computer waits for its waker.
  if (!target.desktop.online) return park('open_host_offline');
  if (binding.now().getTime() >= run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }

  // Everything else reads the computer, in one session.
  const worked = await run.withSession(
    {
      userId: target.userId,
      relayDeviceId: target.desktop.relayDeviceId,
      online: target.desktop.online,
    },
    (session, deadline) => trackUpdates(run, session, deadline, updates),
  );
  if (worked.kind === 'refused') {
    binding.logger.info(run.event('open_refused'), {
      ...run.logIds(),
      code: worked.code,
    });
    return park(openRefusalCause(worked.code));
  }
  if (worked.kind === 'failed') return park(worked.cause);
  return worked.result;
}

/** The 72-hour post, keyed `update:expired`, and the card's last line. */
async function expireTracking<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;
  const tracking = run.trackingStore;
  const claimed = await tracking.claimUpdate(
    run.key,
    run.token,
    { id: row.id, chatId: row.chatId },
    `expired:${row.id}`,
  );
  if (claimed.result === 'claim_lost') throw new RunEndedError();
  if (claimed.result === 'claimed' && claimed.update.postedAt === null) {
    await run.write(
      tracking.setUpdateKind(
        run.key,
        run.token,
        claimed.update.id,
        'expired',
        null,
      ),
    );
    const posted = await postUpdate(
      run,
      claimed.update,
      binding.copy.trackingExpiredPost(),
      'tracking_expired',
      true,
    );
    if (posted.kind === 'end') return posted.end;
  }
  if (claimed.result === 'claimed') {
    await run.write(
      tracking.finishUpdate(
        run.key,
        run.token,
        claimed.update.id,
        'expired',
        binding.now(),
      ),
    );
  }
  return endTracking(run, 'expired', 'tracking_expired', line(run, 'expired'));
}

/** The deferred card edit, then up to two updates oldest first. */
async function trackUpdates<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  session: ChannelOrchestratorSession,
  deadline: number,
  initial: readonly ChannelUpdateRow[],
): Promise<WorkEnd> {
  const { binding, row } = run;
  const tracking = run.trackingStore;
  let updates = initial;
  const ack = await session.turnStatus({
    chatId: row.chatId,
    userMessageId: row.userMessageId,
  });
  if (ack.state === 'not_found' || ack.worktreeId === undefined) {
    return park(`ack_${ack.state}`);
  }
  const worktreeId = ack.worktreeId;
  let watchers: TurnWatchers = ack.watchers;
  const boundary = await tracking.nextTrackedBoundary(row.chatId, row.sentAt);

  /** Watcher-fired prompts after the card, cut at a newer tracked request. */
  const readCandidates = async (): Promise<readonly string[] | null> => {
    const following = await session.readFollowing({
      worktreeId,
      chatId: row.chatId,
      userMessageId: row.userMessageId,
    });
    if (following === null) return null;
    const cut =
      boundary === null
        ? -1
        : following.findIndex(
            (message) =>
              message.role === 'user' && message.messageId === boundary,
          );
    return watcherResultCandidates(
      cut < 0 ? following : following.slice(0, cut),
    );
  };

  await applyDeferredCardEdit(run, session, worktreeId, updates);

  let processed = 0;
  for (;;) {
    run.guard();
    const candidates = await readCandidates();
    if (candidates === null) return park('history_unreadable');
    const finished = new Set(
      updates
        .filter((update) => update.completedAt !== null)
        .map((update) => update.messageId),
    );
    let claimed: ChannelUpdateRow | null = null;
    let taken = 0;
    for (const candidate of candidates) {
      if (finished.has(candidate)) continue;
      const claim = await tracking.claimUpdate(
        run.key,
        run.token,
        { id: row.id, chatId: row.chatId },
        candidate,
      );
      if (claim.result === 'claim_lost') throw new RunEndedError();
      if (claim.result === 'claimed') {
        claimed = claim.update;
        break;
      }
      taken += 1;
    }
    if (claimed === null) {
      // Messages another row holds: counted, so a mismatch can be traced.
      if (taken > 0) {
        binding.logger.info(run.event('tracking_candidates_taken'), {
          ...run.logIds(),
          taken,
        });
      }
      if (boundary !== null) {
        return endTracking(
          run,
          'superseded',
          'tracking_superseded',
          line(run, 'superseded'),
        );
      }
      // Unknown is never an end: only a definite "nothing pending".
      if (watchers !== undefined && !watchers.pending) {
        return endTracking(run, 'done', 'tracking_done', line(run, 'finished'));
      }
      return park(processed > 0 ? 'updates_processed' : 'awaiting_update');
    }
    if (processed >= CHANNEL_TRACKING_UPDATES_PER_RUN) {
      return retry('more_updates');
    }

    const update = claimed;
    const result = await waitForOrchestratorReply(
      session,
      { chatId: row.chatId, userMessageId: update.messageId },
      { deadline, now: () => binding.now().getTime(), sleep: run.waitSleep },
    );
    if (
      result.state === 'completed' ||
      result.state === 'failed' ||
      result.state === 'cancelled'
    ) {
      // The freshest facts: this settled read.
      watchers = result.watchers;
    }
    binding.logger.info(run.event('tracking_turn_state'), {
      ...run.logIds(),
      seq: update.seq,
      state: result.state,
    });

    const endsTracking = async (done: boolean): Promise<boolean> => {
      if (done) return true;
      if (watchers === undefined || watchers.pending) return false;
      const next = await readCandidates();
      if (next === null) return false;
      return !next.some(
        (candidate) =>
          candidate !== update.messageId && !finished.has(candidate),
      );
    };

    let end: WorkEnd | null;
    switch (result.state) {
      case 'completed': {
        const answer = finalAnswerText(result.reply);
        if (answer === null) {
          end = await processStoppedTurn(
            run,
            update,
            await endsTracking(false),
          );
        } else {
          end = await processUpdate(run, update, answer, updates, endsTracking);
        }
        break;
      }
      case 'failed':
      case 'cancelled':
        end = await processStoppedTurn(run, update, await endsTracking(false));
        break;
      case 'waiting_on_user':
        if (row.approvalReservedAt === null) await run.postApproval();
        else {
          await editCardAndMark(run, line(run, 'approval'), null);
        }
        // The turn's end pushes the next wake.
        return park('update_waiting_on_user');
      case 'timed_out':
        return retry('update_running');
      case 'unavailable':
        return park(`update_${result.reason}`);
      case 'not_found': {
        const attempts = await tracking.bumpUpdateAttempts(
          run.key,
          run.token,
          update.id,
        );
        if (attempts === 'claim_lost') throw new RunEndedError();
        if (attempts < CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX) {
          return park('update_not_found');
        }
        // One unreadable message never blocks later updates.
        await run.write(
          tracking.finishUpdate(
            run.key,
            run.token,
            update.id,
            'none',
            binding.now(),
          ),
        );
        end = null;
        break;
      }
    }
    if (end !== null) return end;
    processed += 1;
    updates = await tracking.loadUpdates(row.id);
    if (
      binding.now().getTime() >=
      run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS
    ) {
      return retry('more_updates');
    }
  }
}

/**
 * The deferred card edit: the newest update that carried a status, when
 * that status was never applied and the floor has passed. Its line isn't
 * stored, so it is re-read from the transcript; older unapplied statuses are
 * dropped.
 */
async function applyDeferredCardEdit<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  session: ChannelOrchestratorSession,
  worktreeId: string,
  updates: readonly ChannelUpdateRow[],
): Promise<void> {
  const { binding, row } = run;
  if (row.finalMessageRef === null) return;
  let newest: ChannelUpdateRow | null = null;
  for (const update of updates) {
    if (update.completedAt !== null && update.statusKind !== null) {
      newest = update;
    }
  }
  if (newest === null || newest.cardEditedAt !== null) return;
  // A later card line (approval needed, over the cap) supersedes it.
  if (
    run.cardEditedAt !== null &&
    newest.completedAt !== null &&
    run.cardEditedAt.getTime() > newest.completedAt.getTime()
  ) {
    return;
  }
  if (!floorPassed(run)) return;
  const reply = await session.readReply({
    worktreeId,
    chatId: row.chatId,
    userMessageId: newest.messageId,
  });
  const answer = reply === null ? null : finalAnswerText(reply);
  if (answer === null) return;
  const raw = parseChannelUpdateAnswer(answer).status?.line ?? '';
  if (raw === '') return;
  await editCardAndMark(run, binding.copy.statusLine(raw), newest.id);
  binding.logger.info(run.event('tracking_deferred_edit'), {
    ...run.logIds(),
    seq: newest.seq,
  });
}

function floorPassed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): boolean {
  return (
    run.cardEditedAt === null ||
    run.binding.now().getTime() - run.cardEditedAt.getTime() >=
      CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS
  );
}

/** Whether one more post fits: progress posts stop one short of the cap. */
function postFits<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  endsTracking: boolean,
): boolean {
  return (
    run.postCount <
    (endsTracking ? CHANNEL_TRACKING_POST_CAP : CHANNEL_TRACKING_POST_CAP - 1)
  );
}

/** Records an update processed; the first one clears the mark. */
async function finishTrackedUpdate<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  kind: ChannelUpdateKind,
  statusKind: ChannelUpdateStatusKind | null,
  postCount: number,
  endsTracking: boolean,
): Promise<void> {
  const { binding } = run;
  await run.write(
    run.trackingStore.finishUpdate(
      run.key,
      run.token,
      update.id,
      kind,
      binding.now(),
    ),
  );
  await run.clearPendingMark();
  binding.logger.info(run.event('tracking_update'), {
    ...run.logIds(),
    seq: update.seq,
    kind,
    statusKind,
    postCount,
    endsTracking,
  });
}

/** A failed, cancelled or empty update turn. */
async function processStoppedTurn<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  ends: boolean,
): Promise<WorkEnd | null> {
  if (!ends) {
    await finishTrackedUpdate(run, update, 'none', null, run.postCount, false);
    return null;
  }
  // `kind` stays null until the finish: a confirmed post records `post`.
  let kind: ChannelUpdateKind = 'none';
  if (postFits(run, true)) {
    const posted = await postUpdate(
      run,
      update,
      run.binding.copy.trackingTurnStopped(run.row),
      'tracking_done',
    );
    if (posted.kind === 'end') return posted.end;
    if (posted.kind === 'stopped') {
      return endTracking(
        run,
        'stopped',
        'tracking_stopped',
        line(run, 'stopped'),
      );
    }
    kind = 'post';
  }
  await finishTrackedUpdate(run, update, kind, null, run.postCount, true);
  return endTracking(run, 'done', 'tracking_done', line(run, 'finished'));
}

/** One completed update turn's answer. */
async function processUpdate<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  answer: string,
  updates: readonly ChannelUpdateRow[],
  decideEnds: (done: boolean) => Promise<boolean>,
): Promise<WorkEnd | null> {
  const { binding, row } = run;
  const { copy } = binding;
  const parsed = parseChannelUpdateAnswer(answer);
  const statusKind = parsed.status?.kind ?? null;
  // Decided before the post: the cap and the mention depend on it.
  const ends = await decideEnds(statusKind === 'done');
  const rawLine = parsed.status?.line ?? '';
  const statusLine = rawLine === '' ? null : copy.statusLine(rawLine);

  if (parsed.noReply) {
    await finishTrackedUpdate(
      run,
      update,
      'none',
      statusKind,
      run.postCount,
      ends,
    );
    return ends
      ? endTracking(run, 'done', 'tracking_done', line(run, 'finished'))
      : null;
  }

  // The status kind is recorded before any edit or post: the deferred edit
  // and the next update's "previous status" read it, and crash recovery ends
  // tracking on a `done` one (kept even with an empty line). `kind` stays
  // null until the finish records what happened.
  await run.write(
    run.trackingStore.setUpdateKind(
      run.key,
      run.token,
      update.id,
      null,
      statusLine !== null || statusKind === 'done' ? statusKind : null,
    ),
  );

  // The status line edits the card. A progress status inside the floor is
  // applied later by the deferred edit; blocked and done ignore the floor.
  let edit: CardEdit | 'deferred' | 'none' = 'none';
  if (statusLine !== null) {
    if (statusKind === 'progress' && !floorPassed(run)) edit = 'deferred';
    else edit = await editCardAndMark(run, statusLine, update.id);
  }

  // The post: the body; for blocked or done with no body, the line, so the
  // mention lands; the line joins the body when the card can't take it. A
  // progress line alone never posts.
  const urgent = statusKind === 'blocked' || statusKind === 'done';
  const pieces: string[] = [];
  if (
    statusLine !== null &&
    (edit === 'refused' || (urgent && parsed.body === null))
  ) {
    if (parsed.body !== null || urgent) pieces.push(statusLine);
  }
  let truncated = false;
  if (parsed.body !== null) {
    const formatted = copy.render(parsed.body, copy.replyBodyMax);
    if (formatted.body !== '') pieces.push(formatted.body);
    truncated = formatted.truncated;
  }
  if (truncated) pieces.push(copy.truncationNote());

  let kind: ChannelUpdateKind = statusLine === null ? 'none' : 'status';
  if (pieces.length > 0) {
    if (postFits(run, ends)) {
      // The change into blocked takes the attention prefix; done, and any
      // post that ends tracking, take the reply prefix; progress posts and a
      // repeated blocked take neither.
      let prefix = '';
      if (statusKind === 'blocked') {
        if (lastStatusKind(updates, update.id) !== 'blocked') {
          prefix = copy.attentionPrefix(row);
        }
      } else if (statusKind === 'done' || ends) {
        prefix = copy.prefix(row);
      }
      const posted = await postUpdate(
        run,
        update,
        `${prefix}${pieces.join('\n\n')}`,
        'tracking_done',
      );
      if (posted.kind === 'end') return posted.end;
      if (posted.kind === 'stopped') {
        return endTracking(
          run,
          'stopped',
          'tracking_stopped',
          line(run, 'stopped'),
        );
      }
      kind = 'post';
    } else if (statusLine === null) {
      // Over the cap: the body is dropped, and the card points to the app.
      await editCardAndMark(run, line(run, 'over_cap'), null);
    }
  }

  await finishTrackedUpdate(run, update, kind, statusKind, run.postCount, ends);
  if (!ends) return null;
  // After a `done` marker whose line landed, the model's own line stays; one
  // whose edit failed this time gets that line once more, not the generic end.
  const doneLine = statusKind === 'done' ? statusLine : null;
  let endLine: string | null = line(run, 'finished');
  if (doneLine !== null && edit === 'edited') endLine = null;
  else if (doneLine !== null && edit === 'failed') endLine = doneLine;
  return endTracking(run, 'done', 'tracking_done', endLine);
}
