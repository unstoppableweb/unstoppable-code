// ---------------------------------------------------------------------------
// The channel core's dispatch worker (CAN-7607, generalized by CAN-9003).
// One job names one recorded message by its key: a mention of the bot, a
// follow-up in a live conversation (CAN-7832) or a direct message (CAN-8124).
// This is the one place that decides whether a message may run on a paired
// computer: it claims the row, resolves the sender's link, sends the text to
// the linked computer's Orchestrator, records where it went and hands off to
// the reply worker with an IDs-only reply job.
//
// Trust boundary:
// - Only the row's own sender reaches the resolver, so a message runs only
//   on its sender's linked computer. A job names an event, never a sender.
// - The tab is derived from the conversation's address only (the binding's
//   `tab`).
//
// Exactly once: the turn can only start through the derived `chatId` and
// `userMessageId`, which the computer dedupes on, so every retry resends the
// same IDs. A row with a mapping skips the resend. The reply job is
// published only after the mapping commits, and completion only after the
// publish. Every write after the claim checks the claim token.
//
// Follow-ups: the row's stored type decides, never the job attribute. A
// follow-up re-checks its eligibility under the claim and records `source`
// `follow_up`. A mention whose whole text is "stop" closes the sender's
// follow-up window in that thread and gets the stop mark, with no send.
//
// Ambient messages (CAN-9801): another person's message for an owner's agent.
// It re-checks its eligibility under the claim (a channel whose stores can't
// tell never sends one), is sent as an ambient turn, and nothing but its
// reply is ever posted for it: no mark, status, notice or greeting. Before
// anything reads its owner, the channel may settle whose agent it goes to
// (CAN-9802: the first tagged person who is a member of the conversation),
// or that nobody's does.
//
// Direct messages: handled like a mention, with no eligibility check and no
// stop command ("stop" is ordinary text). Only the sender is in a DM, so its
// statuses, notices and greeting are in-thread messages under the per-event
// status reservation; a DM notice is never suppressed by an earlier one.
//
// The pending signal: a mention or a DM gets the conversation's "working"
// status on its first handoff, and the pending mark only when that call
// fails. A resend sets neither: the reply worker may already have posted and
// cleared them. A follow-up gets nothing here (CAN-9846): most end with the
// bot staying silent, so the reply worker adds its mark only once the turn
// decided to reply.
//
// No silent dead ends: a resolved sender always sees something (the mark and
// a reply, a greeting, a setup notice or a private status), apart from the
// exceptions the goldens name. Follow-ups add silent exits: an ineligible
// follow-up, a stale one and a resolver refusal post nothing, since the
// sender didn't address the bot. Logs carry IDs, outcomes and classes only:
// never text, tokens, app user or conversation IDs, session titles, refusal
// prose or names.
//
// The adapter's calls arrive through the binding (`ChannelDispatchBinding`),
// already bound to the event's credential; the core never imports an app's
// SDK, and the binding never decides policy.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { PublishResult } from '@canopy/pubsub';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  HOSTED_SLACK_AMBIENT_TURN,
  SLACK_AMBIENT_UNAVAILABLE_REFUSAL,
  SLACK_THREAD_JUST_CLOSED_REFUSAL,
  SLACK_THREAD_REMOVED_REFUSAL,
  SLACK_THREAD_TOO_LONG_REFUSAL,
} from '@canopy/protocol/remote-control/channels';
import {
  CHANNEL_RATE_LIMITED,
  type ChannelCallResult,
  type ChannelDispatchEgress,
  type ChannelId,
  type ChannelMessageKind,
  type ChannelSurface,
} from './contract';
import type {
  ChannelOrchestratorSendReply,
  ChannelSessionOpenResult,
  ChannelSessionRefusal,
  ChannelSessionTarget,
} from './orchestrator-session';
import type {
  ChannelDispatchClaimResult,
  ChannelDispatchEventStore,
  ChannelDispatchInsert,
  ChannelDispatchRow,
  ChannelDispatchStore,
  ChannelFollowUpStore,
  ChannelMappingInsertResult,
  ChannelSetupNotice,
  ChannelSetupNoticeKind,
  ChannelSetupNoticeStore,
  ChannelTarget,
} from './ports';

/** A message older than this after its event time is stale and not sent. */
export const CHANNEL_DISPATCH_STALE_AFTER_MS = 5 * 60_000;
/** A stale message older than this posts nothing (a backlog after an outage). */
export const CHANNEL_DISPATCH_SILENT_AFTER_MS = 60 * 60_000;
/** How long a claim holds. */
export const CHANNEL_DISPATCH_CLAIM_LEASE_MS = 90_000;
/** The work after the claim; below the lease. */
export const CHANNEL_DISPATCH_WORK_TIMEOUT_MS = 60_000;
/** The session open and the send together. */
export const CHANNEL_DISPATCH_SEND_TIMEOUT_MS = 20_000;
/** How often a copy that met a live claim checks it again. */
export const CHANNEL_DISPATCH_CLAIM_POLL_MS = 2_000;
/** The longest in-handler wait on a rate limit. */
export const CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS = 3_000;
/** The subscription's dead-letter limit. */
export const CHANNEL_DISPATCH_MAX_ATTEMPTS = 5;
/** From this attempt, an unreachable computer reads as "needs an update". */
export const CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT = 3;

/** The whole message text that stops follow-ups (CAN-7832). */
const STOP_COMMAND = /^stop[.!]?$/i;

/** Whether a prepared message text is the stop command. */
export function isChannelStopCommand(text: string): boolean {
  return STOP_COMMAND.test(text.trim());
}

export type ChannelSendRefusalClass =
  | 'gate_off'
  | 'gate_unavailable'
  | 'ambient_unavailable'
  | 'thread_just_closed'
  | 'thread_too_long'
  | 'thread_removed'
  | 'other';

/**
 * One channel's gate refusals: the texts its computer sends when that
 * channel's listening is off or its flag is. Slack's are the strings it
 * shipped with; the test adapter has none.
 */
function gateRefusalsOf(
  channel: ChannelId,
): { readonly off: string; readonly unavailable: string } | null {
  if (channel === 'test') return null;
  return {
    off: HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[channel],
    unavailable: HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[channel],
  };
}

/**
 * The class of a computer's `rejected` reason for a session of `channel`.
 * The strings are a contract with the desktop
 * (`@canopy/protocol/remote-control/channels`): that channel's own gate
 * refusals (CAN-9004), never another channel's (CAN-9039), and the thread
 * refusals, named for Slack, that every channel's tab shares.
 */
export function classifyChannelSendRefusal(
  channel: ChannelId,
  reason: string | undefined,
): ChannelSendRefusalClass {
  const gate = gateRefusalsOf(channel);
  if (gate !== null && reason === gate.off) return 'gate_off';
  if (gate !== null && reason === gate.unavailable) return 'gate_unavailable';
  switch (reason) {
    case SLACK_AMBIENT_UNAVAILABLE_REFUSAL:
      return 'ambient_unavailable';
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
 * Every outcome the dispatch worker writes, for a channel whose resolver
 * refuses with `refusals`; each fits `dispatch_outcome` (48).
 */
export function channelDispatchOutcomes(
  refusals: readonly string[],
): readonly string[] {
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
    'ambient_ineligible',
    'refused:ambient_unavailable',
    'stopped',
  ];
}

export interface ChannelDispatchContext {
  /** Pub/Sub's delivery attempt; 1 when the subscription doesn't report it. */
  readonly deliveryAttempt: number;
  /** Fires on shutdown: waiters and in-flight work release and nack. */
  readonly signal: AbortSignal;
}

export interface ChannelWorkerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** What a dispatch job names: the event's key and the published type. */
export interface ChannelDispatchJob<K> {
  readonly key: K;
  readonly eventType: string;
}

/** The text the core posts, worded by the channel. */
export interface ChannelDispatchCopy<N> {
  stale(surface: ChannelSurface): string;
  offline(computerName: string, surface: ChannelSurface): string;
  threadRefused(surface: ChannelSurface): string;
  desktopRefused(surface: ChannelSurface): string;
  gaveUp(surface: ChannelSurface): string;
  /** A greeting for a message with nothing in it; the same line on a retry. */
  greeting(row: ChannelDispatchRow<N>, surface: ChannelSurface): string;
  setupNotice(notice: ChannelSetupNotice, surface: ChannelSurface): string;
  /**
   * The text sent to the Orchestrator: the context notes (a reply inside a
   * thread, attached files) and the kind's framing (follow-up, DM).
   */
  compose(
    prepared: string,
    input: {
      readonly kind: ChannelMessageKind;
      readonly threadReply: boolean;
      readonly fileCount: number;
      /** The row, for an ambient message's owner (CAN-9801). */
      readonly row: ChannelDispatchRow<N>;
    },
  ): string;
  /** A DM's session title from its first message; null sends none. */
  sessionTitle(prepared: string): string | null;
}

/**
 * Everything channel-specific the dispatch worker needs: the stores over the
 * channel's tables, its resolver, the adapter's calls and its copy. `K` is
 * the event key, `N` the channel's own row, `C` the realm's credential and
 * `T` the resolver's answer.
 */
export interface ChannelDispatchBinding<K, N, C, T extends ChannelTarget> {
  /** The channel, whose own gate refusals a computer's reason is read as. */
  readonly channel: ChannelId;
  /** The log line prefix, such as `slack_dispatch`. */
  readonly logPrefix: string;
  /** The log field an app error code is written under. */
  readonly errorField: string;
  logIds(key: K): Record<string, unknown>;
  /** The kind a stored type dispatches as, or null when unsupported. */
  kindOf(eventType: string): ChannelMessageKind | null;
  readonly events: ChannelDispatchEventStore<K, N>;
  readonly dispatches: ChannelDispatchStore<K>;
  readonly notices: ChannelSetupNoticeStore<N>;
  readonly followUps: ChannelFollowUpStore<N>;
  /** Resolves the row's own sender, and nobody else. */
  resolve(row: ChannelDispatchRow<N>): Promise<T>;
  /** The setup notice for a resolver refusal, or null when none is sent. */
  noticeForRefusal(
    target: Extract<T, { ok: false }>,
  ): ChannelSetupNotice | null;
  /** Stamps the connection's last use; a failure never fails the dispatch. */
  markConnectionUsed(connectionId: number): Promise<void>;
  openSession(input: ChannelSessionTarget): Promise<ChannelSessionOpenResult>;
  /** The realm's credential; null when the install is gone or disabled. */
  credential(key: K): Promise<C | null>;
  /** Whether a credential read failed on a refresh, for the retry cause. */
  isCredentialRefreshError(error: unknown): boolean;
  readonly egress: ChannelDispatchEgress<C>;
  /** The text as the Orchestrator reads it: the bot's own mention removed. */
  prepareText(raw: string, credential: C): string;
  isStopCommand(text: string): boolean;
  /** The tab and message IDs the computer dedupes on. */
  tab(row: ChannelDispatchRow<N>): {
    readonly chatId: string;
    readonly userMessageId: string;
  };
  commandId(key: K): string;
  /** The key a greeting is tagged with, which a retry reads back. */
  greetingKey(key: K): string;
  publishReply(key: K): Promise<PublishResult>;
  decryptText(key: K, textEnc: string, keyVersion: string): string;
  readonly copy: ChannelDispatchCopy<N>;
  readonly logger: ChannelWorkerLogger;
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
class DispatchRun<K, N, C, T extends ChannelTarget> {
  /** From the row's stored type. */
  readonly kind: ChannelMessageKind;
  /** Where the sender reads what this run posts. */
  readonly surface: ChannelSurface;
  /** Set when the handler stopped waiting: late work must not post. */
  stopped = false;
  sendStarted: boolean;
  resolved: ResolvedTarget | null = null;
  private credentialRead: Promise<C | null> | null = null;

  /**
   * An ambient message (CAN-9801): its sender isn't the computer's owner, so
   * nothing but a useful reply is ever posted for it: no status, notice,
   * greeting or mark.
   */
  get silent(): boolean {
    return this.kind === 'ambient';
  }

  constructor(
    readonly key: K,
    /**
     * Replaced only by the ambient owner settlement (CAN-9802), before
     * anything reads the owner.
     */
    public row: ChannelDispatchRow<N>,
    kind: ChannelMessageKind,
    readonly token: string,
    readonly attempt: number,
    readonly finalAttempt: boolean,
    readonly context: ChannelDispatchContext,
    readonly binding: ChannelDispatchBinding<K, N, C, T>,
  ) {
    this.kind = kind;
    this.surface = kind === 'direct_message' ? 'dm' : 'thread';
    this.sendStarted = row.dispatchSendStartedAt !== null;
  }

  event(name: string): string {
    return `${this.binding.logPrefix}.${name}`;
  }

  guard(): void {
    if (this.stopped || this.context.signal.aborted) throw new ClaimLostError();
  }

  /** The event's credential, read once; throws to a transient end. */
  credential(): Promise<C | null> {
    this.credentialRead ??= this.binding.credential(this.key);
    return this.credentialRead;
  }

  /**
   * One app call, retried once in the handler after a short rate limit. A
   * call made under a committed reservation skips the stop guard: this run
   * owns that post, and a retry would find it reserved and stay silent.
   */
  async platformCall(
    call: () => Promise<ChannelCallResult>,
    reserved = false,
  ): Promise<ChannelCallResult> {
    if (!reserved) this.guard();
    const first = await call();
    if (
      first.ok ||
      first.error !== CHANNEL_RATE_LIMITED ||
      first.retryAfterMs === undefined ||
      first.retryAfterMs > CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS
    ) {
      return first;
    }
    await this.binding.sleep(first.retryAfterMs, this.context.signal);
    if (!reserved) this.guard();
    return call();
  }

  private classifyFailure(
    result: ChannelCallResult,
  ): 'posted' | 'permanent' | 'unknown' | 'transient' {
    if (result.ok) return 'posted';
    return this.binding.egress.classifyFailure(result.error);
  }

  /** A post only the sender sees, under a committed reservation. */
  private postReserved(
    credential: C,
    text: string,
  ): Promise<ChannelCallResult> {
    return this.platformCall(
      () =>
        this.binding.egress.postPrivate(
          credential,
          this.row.target,
          text,
          this.surface,
        ),
      true,
    );
  }

  /** A status, at most once per event (`statusPostedAt`). */
  async postStatus(text: string): Promise<PostOutcome> {
    const credential = await this.credential();
    if (credential === null) return 'no_token';
    this.guard();
    const stampedAt = this.binding.now();
    const reserved = await this.binding.events.reserveStatusPost(
      this.key,
      this.token,
      stampedAt,
    );
    if (reserved === 'claim_lost') throw new ClaimLostError();
    if (reserved === 'already_posted') return 'already';
    const outcome = this.classifyFailure(
      await this.postReserved(credential, text),
    );
    if (outcome === 'transient' || outcome === 'permanent') {
      await this.binding.events.clearStatusPost(
        this.key,
        this.token,
        stampedAt,
      );
    }
    return outcome;
  }

  /**
   * A setup notice, at most one per sender per 24 hours in a group. In a DM
   * it is a status under the per-event reservation and never suppressed: an
   * unlinked sender would otherwise hear nothing in a one-on-one conversation.
   */
  async postNotice(
    text: string,
    reason: string,
  ): Promise<PostOutcome | 'suppressed'> {
    if (this.kind === 'direct_message') return this.postStatus(text);
    const credential = await this.credential();
    if (credential === null) return 'no_token';
    this.guard();
    const sentAt = this.binding.now();
    const reservation = await this.binding.notices.reserve(
      this.row.native,
      reason,
      sentAt,
    );
    if (!reservation.reserved) return 'suppressed';
    const outcome = this.classifyFailure(
      await this.postReserved(credential, text),
    );
    if (outcome === 'transient' || outcome === 'permanent') {
      await this.binding.notices.revert(
        this.row.native,
        sentAt,
        reservation.previous,
      );
    }
    return outcome;
  }

  /**
   * The greeting, exactly once: tagged with a key a retry reads back. Only
   * a linked sender is greeted, so it speaks for their agent (CAN-9800).
   */
  async postGreeting(ownerUserId: number): Promise<WorkEnd> {
    const credential = await this.credential();
    if (credential === null) return complete('refused:not_installed');
    const key = this.binding.greetingKey(this.key);
    const { egress } = this.binding;
    // On the first claim nothing can have posted it yet.
    if (this.attempt > 1) {
      this.guard();
      let found = await egress.findKeyed(credential, this.row.target, key);
      if (
        typeof found === 'object' &&
        found.error === CHANNEL_RATE_LIMITED &&
        found.retryAfterMs !== undefined &&
        found.retryAfterMs <= CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS
      ) {
        await this.binding.sleep(found.retryAfterMs, this.context.signal);
        this.guard();
        found = await egress.findKeyed(credential, this.row.target, key);
      }
      if (found === 'found') return complete('greeting');
      if (typeof found === 'object') {
        if (egress.classifyFailure(found.error) === 'permanent') {
          this.binding.logger.error(this.event('post_failed'), {
            ...this.logIds(),
            post: 'greeting_read',
            [this.binding.errorField]: found.error,
          });
          return complete('greeting:post_failed');
        }
        return transient('greeting_read_failed', 'greeting:post_failed');
      }
    }
    const result = await this.platformCall(() =>
      egress.postKeyed(
        credential,
        this.row.target,
        this.binding.copy.greeting(this.row, this.surface),
        key,
        { userId: ownerUserId, agent: { kind: 'orchestrator' } },
      ),
    );
    const outcome = this.classifyFailure(result);
    if (outcome === 'posted') return complete('greeting');
    if (outcome === 'permanent') {
      this.binding.logger.error(this.event('post_failed'), {
        ...this.logIds(),
        post: 'greeting',
        [this.binding.errorField]: result.ok ? undefined : result.error,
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
      ...this.binding.logIds(this.key),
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
        this.binding.logger.error(this.event('post_failed'), {
          ...this.logIds(),
          post: postKind,
        });
        return complete(`${outcome}:post_failed`);
      case 'unknown':
        this.binding.logger.warn(this.event('post_unknown'), {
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
    if (this.silent) return complete(outcome);
    return this.endAfterPost(await this.postStatus(text), outcome, postKind);
  }

  async notice(
    notice: ChannelSetupNotice,
    reason: string,
    outcome: string,
  ): Promise<WorkEnd> {
    if (this.silent) return complete(outcome);
    return this.endAfterPost(
      await this.postNotice(
        this.binding.copy.setupNotice(notice, this.surface),
        reason,
      ),
      outcome,
      'setup_notice',
    );
  }
}

type AnyRun<K, N, C, T extends ChannelTarget> = DispatchRun<K, N, C, T>;

/** Narrows a resolver answer to its refusal, keeping the channel's reasons. */
export function isRefusal<T extends ChannelTarget>(
  target: T,
): target is Extract<T, { ok: false }> {
  return !target.ok;
}

type OpenRefusalAction =
  | { readonly kind: 'offline' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'unreachable' }
  | {
      readonly kind: 'notice';
      readonly notice: Exclude<ChannelSetupNoticeKind, 'paused'>;
      readonly outcome: string;
    }
  | { readonly kind: 'hard_failure' };

/** Exhaustive: a new admission code fails to compile until it has a row. */
function openRefusalAction(code: ChannelSessionRefusal): OpenRefusalAction {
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
  | { readonly kind: 'reply'; readonly reply: ChannelOrchestratorSendReply }
  | { readonly kind: 'refused'; readonly code: ChannelSessionRefusal }
  | { readonly kind: 'failed' };

/**
 * Opens the session and sends, bounded by the send timeout. `release` runs
 * exactly once on every path, including an open that settles late. An open
 * that settles after the timeout never sends: the attempt already ended.
 */
async function sendWithTimeout<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  target: ResolvedTarget,
  text: string,
): Promise<SendAttempt> {
  const { binding } = run;
  let timedOut = false;
  const attempt = (async (): Promise<SendAttempt> => {
    const opened = await binding.openSession({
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
      const tab = binding.tab(run.row);
      const reply = await opened.session.send({
        commandId: binding.commandId(run.key),
        chatId: tab.chatId,
        userMessageId: tab.userMessageId,
        text,
        ...(run.kind === 'ambient' ? { turn: HOSTED_SLACK_AMBIENT_TURN } : {}),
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
    }, CHANNEL_DISPATCH_SEND_TIMEOUT_MS);
  });
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A failed stamp is logged and never fails the dispatch. */
async function markConnectionUsed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  connectionId: number,
): Promise<void> {
  try {
    await run.binding.markConnectionUsed(connectionId);
  } catch (error) {
    run.binding.logger.warn(run.event('last_used_failed'), {
      ...run.logIds(),
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

/** Adds the pending mark: one try; a failure is logged, never fatal. */
async function addPendingMark<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<void> {
  const { binding } = run;
  try {
    const credential = await run.credential();
    if (credential !== null && !run.stopped) {
      const marked = await binding.egress.mark(
        credential,
        run.row.target,
        'pending',
      );
      if (!marked.ok) {
        binding.logger.warn(run.event('reaction_failed'), {
          ...run.logIds(),
          [binding.errorField]: marked.error,
        });
      }
    }
  } catch {
    binding.logger.warn(run.event('reaction_failed'), {
      ...run.logIds(),
      [binding.errorField]: 'token_unavailable',
    });
  }
}

/**
 * Sets the conversation's "working" status: one try, never retried. Any
 * failure, a timeout or a rate limit included, is logged with its error code
 * only and falls back to the pending mark. A call that timed out may still
 * have landed; the reply worker clears both.
 */
async function setWorkingStatus<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  title: string | null,
): Promise<void> {
  const { binding } = run;
  let platformError: string;
  try {
    const credential = await run.credential();
    if (credential === null || run.stopped) return;
    const result = await binding.egress.setWorking(
      credential,
      run.row.target,
      title,
    );
    if (result.ok) return;
    platformError = result.error;
  } catch {
    platformError = 'status_threw';
  }
  const meta = { ...run.logIds(), [binding.errorField]: platformError };
  // Expected when the app or its plan has no such status.
  if (binding.egress.isWorkingUnavailable(platformError)) {
    binding.logger.info(run.event('status_failed'), meta);
  } else {
    binding.logger.warn(run.event('status_failed'), meta);
  }
  if (run.stopped) return;
  await addPendingMark(run);
}

/**
 * Records the mapping, sets the pending signal, publishes the reply job.
 * `statusTitle` names a DM's new session; null sends none.
 */
async function recordAndHandOff<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  mapping: ChannelDispatchInsert | null,
  statusTitle: string | null = null,
): Promise<WorkEnd> {
  const { binding } = run;
  let inserted: ChannelMappingInsertResult | null = null;
  if (mapping !== null) {
    inserted = await binding.dispatches.insertMapping(
      run.key,
      run.token,
      mapping,
    );
    if (inserted === 'claim_lost') throw new ClaimLostError();
    if (inserted === 'duplicate_message') return complete('duplicate_message');
  }
  if (run.kind === 'follow_up' || run.silent) {
    // No mark or status: a follow-up may end in silence, and gets its mark
    // from the reply worker once its turn decided to reply (CAN-9846). An
    // ambient message never gets one: its sender didn't ask this agent.
  } else if (inserted === 'inserted' && !run.stopped) {
    // Only the first handoff: on a resend the reply worker may already have
    // posted, and a late status or mark would never be cleared.
    await setWorkingStatus(run, statusTitle);
  }
  if (run.stopped || run.context.signal.aborted) throw new ClaimLostError();
  const published = await binding.publishReply(run.key);
  if (published.status !== 'published') {
    return { kind: 'nack', cause: `reply_publish_${published.status}` };
  }
  return complete('dispatched');
}

/**
 * A mention whose whole text is "stop". Best effort on the credential and
 * the text: when either is unavailable it answers null and the message is
 * handled exactly as before. The answer never says whether there was a
 * conversation to stop.
 */
async function stopCommand<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd | null> {
  const { binding, row } = run;
  if (row.textEnc === null || row.keyVersion === null) return null;
  let credential: C | null;
  let text: string;
  try {
    credential = await run.credential();
    if (credential === null) return null;
    text = binding.prepareText(
      binding.decryptText(run.key, row.textEnc, row.keyVersion),
      credential,
    );
  } catch {
    return null;
  }
  if (!binding.isStopCommand(text)) return null;
  if (run.stopped || run.context.signal.aborted) throw new ClaimLostError();
  // A throw fails the attempt for a retry, before the stop mark.
  await binding.followUps.stopConversation(row.native, binding.now());
  // The stop mark: one try; a failure is logged, never fatal.
  try {
    if (!run.stopped) {
      const marked = await binding.egress.mark(
        credential,
        row.target,
        'stopped',
      );
      if (!marked.ok) {
        binding.logger.warn(run.event('reaction_failed'), {
          ...run.logIds(),
          [binding.errorField]: marked.error,
        });
      }
    }
  } catch {
    binding.logger.warn(run.event('reaction_failed'), {
      ...run.logIds(),
      [binding.errorField]: 'reaction_threw',
    });
  }
  return complete('stopped');
}

/** Everything under a held claim. */
async function runClaimed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding } = run;
  // Already sent before a crash: hand off without resending.
  if (await binding.dispatches.hasMapping(run.key)) {
    return recordAndHandOff(run, null);
  }

  // A follow-up re-checks its eligibility: a stop may have landed after the
  // endpoint checked. Once a send started the computer may hold the turn,
  // and its dedupe makes the resend safe. A throw retries.
  if (run.kind === 'follow_up' && !run.sendStarted) {
    const eligible = await binding.followUps.isEligible(run.row.native);
    if (!eligible) return complete('follow_up_ineligible');
  }
  // An ambient message re-checks its claim, the thread's stop and whether
  // someone answered since (CAN-9801). A channel that can't tell never sends
  // one. Then the channel settles whose agent it goes to (CAN-9802), before
  // the resolver, the tab or the mapping read the owner; once a send started
  // the owner is the one written before it.
  if (run.kind === 'ambient' && !run.sendStarted) {
    // A stale ambient message ends silently anyway: before its re-checks
    // and its settlement, which may ask computers for a score (CAN-9803).
    const age = binding.now().getTime() - run.row.eventTime.getTime();
    if (age > CHANNEL_DISPATCH_STALE_AFTER_MS) return complete('stale');
    const isAmbientEligible = binding.followUps.isAmbientEligible;
    const eligible =
      isAmbientEligible !== undefined &&
      (await isAmbientEligible(run.row.native));
    if (!eligible) return complete('ambient_ineligible');
    const settle = binding.followUps.settleAmbientOwner;
    if (settle !== undefined) {
      const settled = await settle(run.row.native, run.token);
      if (settled.kind === 'claim_lost') throw new ClaimLostError();
      if (settled.kind === 'none') return complete('ambient_ineligible');
      // The final attempt ends as any other silent ambient exit.
      if (settled.kind === 'retry') {
        return transient('ambient_owner_unsettled', 'ambient_ineligible');
      }
      run.row = { ...run.row, native: settled.row };
    }
  }
  const { row } = run;

  // A mention that is the stop command: no resolve, no send. A DM that says
  // "stop" is ordinary text.
  if (run.kind === 'mention' && !run.sendStarted) {
    const stopped = await stopCommand(run);
    if (stopped !== null) return stopped;
  }

  // Resolve the row's own sender, and nobody else.
  const target = await binding.resolve(row);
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

  // Stale, unless a send already started: then the computer dedupes.
  if (!run.sendStarted) {
    const age = binding.now().getTime() - row.eventTime.getTime();
    if (age > CHANNEL_DISPATCH_STALE_AFTER_MS) {
      // A follow-up or an ambient message didn't address the bot: a late
      // one stays quiet.
      if (
        run.kind !== 'follow_up' &&
        !run.silent &&
        target.ok &&
        age < CHANNEL_DISPATCH_SILENT_AFTER_MS
      ) {
        return run.status(binding.copy.stale(run.surface), 'stale', 'stale');
      }
      return complete('stale');
    }
  }

  // Refused by the resolver.
  if (isRefusal(target)) {
    const refusal = target;
    const outcome = `refused:${refusal.reason}`;
    // A follow-up gets no setup notice; the next mention does. An ambient
    // message's refusal is its owner's, and never told to its sender.
    const notice =
      run.kind === 'follow_up' || run.silent
        ? null
        : binding.noticeForRefusal(refusal);
    if (notice === null) {
      binding.logger.info(run.event('refused_silently'), {
        ...run.logIds(),
        reason: refusal.reason,
      });
      return complete(outcome);
    }
    return run.notice(notice, refusal.reason, outcome);
  }
  const resolved = run.resolved;
  if (resolved === null) return transient('unresolved');

  // The text.
  const credential = await run.credential();
  if (credential === null) return complete('refused:not_installed');
  let raw = '';
  if (row.textEnc !== null && row.keyVersion !== null) {
    try {
      raw = binding.decryptText(run.key, row.textEnc, row.keyVersion);
    } catch {
      return transient('decrypt_failed');
    }
  }
  const prepared = binding.prepareText(raw, credential);
  const isRoot = row.target.threadId === row.target.messageId;
  if (prepared === '') {
    // The endpoint drops an empty follow-up or ambient message; never greet
    // one.
    if (run.kind === 'follow_up') return complete('follow_up_ineligible');
    if (run.silent) return complete('ambient_ineligible');
    // A file with no text is the request itself. Retention clears the text
    // but keeps the count; such a row is stale long before then, so only a
    // started send reaches here, and the computer dedupes that resend by its
    // message ID.
    if (row.fileCount === 0) return run.postGreeting(resolved.userId);
  }
  const text = binding.copy.compose(prepared, {
    kind: run.kind,
    // A DM's earlier messages are already in its tab, and a follow-up only
    // continues a conversation the tab holds.
    threadReply: run.kind === 'mention' && !isRoot,
    fileCount: row.fileCount,
    row,
  });
  // Only a DM's root names its session; an app ignores a later title anyway.
  // A file-only DM has no text to title it, so the app's default stays.
  const statusTitle =
    run.kind === 'direct_message' && isRoot
      ? binding.copy.sessionTitle(prepared)
      : null;

  // Offline.
  if (!resolved.online) {
    return run.status(
      binding.copy.offline(resolved.name, run.surface),
      'offline',
      'offline',
    );
  }

  // Send.
  if (
    (await binding.events.markSendStarted(
      run.key,
      run.token,
      binding.now(),
    )) === 'claim_lost'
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
          binding.copy.offline(resolved.name, run.surface),
          'offline',
          'offline',
        );
      case 'transient':
        return transient(`open_${sent.code}`);
      case 'unreachable':
        if (run.attempt < CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT) {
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
        binding.logger.error(run.event('open_refused'), {
          ...run.logIds(),
          code: sent.code,
        });
        return run.status(
          binding.copy.gaveUp(run.surface),
          'failed',
          'gave_up',
        );
    }
  }
  const reply = sent.reply;
  switch (reply.outcome) {
    case 'applied':
    case 'already_applied': {
      const tab = binding.tab(row);
      // Stamped after the mapping, so the stamp never delays it.
      const end = await recordAndHandOff(
        run,
        {
          userId: resolved.userId,
          linkId: resolved.linkId,
          remoteId: resolved.remoteId,
          relayDeviceId: resolved.relayDeviceId,
          chatId: tab.chatId,
          userMessageId: tab.userMessageId,
          worktreeId: reply.worktreeId ?? null,
          delivery: reply.delivery ?? null,
          sentAt: binding.now(),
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
        binding.copy.threadRefused(run.surface),
        'send_rejected',
        'thread',
      );
    case 'rejected': {
      const refusal = classifyChannelSendRefusal(binding.channel, reply.reason);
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
        // The computer can't hold an ambient turn to its policy: silent.
        case 'ambient_unavailable':
          return complete('refused:ambient_unavailable');
        case 'thread_just_closed':
          return transient('send_thread_just_closed');
        case 'thread_too_long':
        case 'thread_removed':
          return run.status(
            binding.copy.threadRefused(run.surface),
            'send_rejected',
            'thread',
          );
        case 'other': {
          const meta = {
            ...run.logIds(),
            refusal,
            ...reasonFingerprint(reply.reason ?? ''),
          };
          // An ambient send to a desktop that predates `turn` lands here on
          // every message during a desktop rollout; it ends silently, so it
          // isn't an error (CAN-9801).
          if (run.silent) binding.logger.info(run.event('send_rejected'), meta);
          else binding.logger.error(run.event('send_rejected'), meta);
          return run.status(
            binding.copy.desktopRefused(run.surface),
            'send_rejected',
            'desktop_refused',
          );
        }
      }
    }
    // An outcome this worker doesn't know; the retry resends the same IDs.
    default:
      return transient('send_outcome_unknown');
  }
}

async function runClaimedSafely<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd | 'lost'> {
  try {
    return await runClaimed(run);
  } catch (error) {
    if (error instanceof ClaimLostError) return 'lost';
    return transient(
      run.binding.isCredentialRefreshError(error)
        ? 'bot_token_refresh_failed'
        : 'error',
    );
  }
}

/** Resolves on timeout or abort, whichever comes first. */
export function stopSignal(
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

async function releaseQuietly<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<void> {
  try {
    await run.binding.events.release(run.key, run.token);
  } catch {
    run.binding.logger.warn(run.event('release_failed'), run.logIds());
  }
}

async function completeRun<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  outcome: string,
  startedAt: number,
): Promise<'ack' | 'nack'> {
  const { binding } = run;
  let written: 'ok' | 'claim_lost';
  try {
    written = await binding.events.complete(
      run.key,
      run.token,
      outcome,
      binding.now(),
    );
  } catch {
    binding.logger.error(run.event('complete_failed'), {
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
    binding.logger.error(run.event('possible_orphan_turn'), {
      ...run.logIds(),
      outcome,
    });
  }
  binding.logger.info(run.event('completed'), {
    ...run.logIds(),
    outcome,
    durationMs: binding.now().getTime() - startedAt,
  });
  return 'ack';
}

/** The final attempt's transient end: tell a resolved sender, then complete. */
async function giveUp<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  end: Extract<WorkEnd, { kind: 'transient' }>,
  startedAt: number,
): Promise<'ack' | 'nack'> {
  const { binding } = run;
  binding.logger.error(run.event('giving_up'), {
    ...run.logIds(),
    cause: end.cause,
  });
  if (end.onFinal !== undefined)
    return completeRun(run, end.onFinal, startedAt);
  let outcome = 'failed';
  if (run.resolved !== null && !run.context.signal.aborted && !run.silent) {
    try {
      const posted = await run.postStatus(binding.copy.gaveUp(run.surface));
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
export async function handleChannelDispatchJob<
  K,
  N,
  C,
  T extends ChannelTarget,
>(
  job: ChannelDispatchJob<K> | null,
  context: ChannelDispatchContext,
  binding: ChannelDispatchBinding<K, N, C, T>,
): Promise<'ack' | 'nack'> {
  const event = (name: string): string => `${binding.logPrefix}.${name}`;
  const startedAt = binding.now().getTime();
  // The job.
  if (job === null) {
    binding.logger.warn(event('malformed_job'), {
      deliveryAttempt: context.deliveryAttempt,
    });
    return 'ack';
  }
  const { key } = job;
  const ids = {
    ...binding.logIds(key),
    deliveryAttempt: context.deliveryAttempt,
  };

  // The row.
  let row: ChannelDispatchRow<N> | null;
  try {
    row = await binding.events.load(key);
  } catch {
    binding.logger.warn(event('load_failed'), ids);
    return 'nack';
  }
  if (
    row === null ||
    row.abandonedAt !== null ||
    row.dispatchCompletedAt !== null
  ) {
    binding.logger.info(event('skipped'), {
      ...ids,
      state: row === null ? 'missing' : 'settled',
    });
    return 'ack';
  }
  // The row is the authority on the event type: the endpoint wrote it after
  // every filter.
  const kind = binding.kindOf(row.eventType);
  if (kind === null) {
    binding.logger.warn(event('unsupported_event'), ids);
    return 'ack';
  }
  if (job.eventType !== row.eventType) {
    binding.logger.warn(event('event_type_mismatch'), ids);
  }

  // The claim. A copy that meets a live claim waits; it never acks an
  // uncompleted row, because after a crash it may be the only copy left.
  let claimed: { token: string; attempts: number } | null = null;
  let waitUntil: number | null = null;
  while (claimed === null) {
    if (context.signal.aborted) return 'nack';
    const token = binding.newToken();
    let claim: ChannelDispatchClaimResult;
    try {
      claim = await binding.events.claim(
        key,
        token,
        CHANNEL_DISPATCH_CLAIM_LEASE_MS,
      );
    } catch {
      binding.logger.warn(event('claim_failed'), ids);
      return 'nack';
    }
    if (claim.ok) {
      claimed = { token: claim.token, attempts: claim.attempts };
      break;
    }
    if (claim.reason === 'completed') return 'ack';
    const now = binding.now().getTime();
    waitUntil ??= now + claim.remainingMs + 1_000;
    if (now >= waitUntil) {
      binding.logger.warn(event('claim_held'), ids);
      return 'nack';
    }
    await binding.sleep(
      Math.min(CHANNEL_DISPATCH_CLAIM_POLL_MS, waitUntil - now),
      context.signal,
    );
  }

  // Reload under the claim: another copy may have stamped the send or a
  // status after the first read, even when this copy claimed at once.
  try {
    row = await binding.events.load(key);
  } catch {
    row = null;
  }
  if (row === null) {
    await binding.events.release(key, claimed.token).catch(() => undefined);
    return 'nack';
  }

  const attempt = Math.max(context.deliveryAttempt, claimed.attempts);
  const run = new DispatchRun(
    key,
    row,
    kind,
    claimed.token,
    attempt,
    attempt >= CHANNEL_DISPATCH_MAX_ATTEMPTS,
    context,
    binding,
  );

  const stop = stopSignal(context.signal, CHANNEL_DISPATCH_WORK_TIMEOUT_MS);
  const work = runClaimedSafely(run);
  const end = await Promise.race([work, stop.promise]);
  stop.cancel();
  if (end === 'timeout' || end === 'aborted') {
    run.stopped = true;
    binding.logger.warn(event('stopped'), { ...run.logIds(), cause: end });
    await releaseQuietly(run);
    return 'nack';
  }
  if (end === 'lost') {
    binding.logger.warn(event('claim_lost'), run.logIds());
    return 'nack';
  }
  switch (end.kind) {
    case 'complete':
      return completeRun(run, end.outcome, startedAt);
    case 'nack':
      binding.logger.warn(event('retrying'), {
        ...run.logIds(),
        cause: end.cause,
      });
      await releaseQuietly(run);
      return 'nack';
    case 'transient':
      if (!run.finalAttempt) {
        binding.logger.warn(event('retrying'), {
          ...run.logIds(),
          cause: end.cause,
        });
        await releaseQuietly(run);
        return 'nack';
      }
      return giveUp(run, end, startedAt);
  }
}
