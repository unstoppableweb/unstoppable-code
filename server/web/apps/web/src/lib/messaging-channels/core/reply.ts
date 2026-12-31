import 'server-only';
import { BOT_SILENCE_TOKEN } from '@canopy/agent-transcript/lib/bot-silence';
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
  hasNoReplyMarker,
  isNoReplyAnswer,
  isSilentAnswer,
  parseChannelUpdateAnswer,
  plainAnswer,
} from './turn-reading';

export const CHANNEL_REPLY_WAIT_BUDGET_MS = 45_000;
export const CHANNEL_REPLY_OPEN_TIMEOUT_MS = 20_000;
export const CHANNEL_REPLY_WORK_TIMEOUT_MS = 90_000;
export const CHANNEL_REPLY_CLAIM_LEASE_MS = 150_000;
export const CHANNEL_REPLY_WAIT_WINDOW_MS = 65_000;
export const CHANNEL_REPLY_RESULT_POLL_MS = 10_000;
export const CHANNEL_REPLY_DEADLINE_MS = 2 * 60 * 60_000;
export const CHANNEL_REPLY_ATTEMPT_CUTOFF = 95;
export const CHANNEL_REPLY_EXPIRY_MS = 3 * 60 * 60_000;
export const CHANNEL_REPLY_NOT_FOUND_GRACE_MS = 10 * 60_000;
export const CHANNEL_REPLY_READBACK_FLOOR_MS = 20_000;
export const CHANNEL_REPLY_READBACK_BEFORE_MS = 60_000;
export const CHANNEL_REPLY_READBACK_AFTER_MS = 120_000;
export const CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS = 3_000;
export const CHANNEL_REPLY_CALL_TIMEOUT_MS = 5_000;
const CHANNEL_REPLY_SEND_START_MAX_MS =
  CHANNEL_REPLY_READBACK_FLOOR_MS -
  (2 * CHANNEL_REPLY_CALL_TIMEOUT_MS + CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS);

export const CHANNEL_TRACKING_MAX_MS = 72 * 60 * 60_000;
export const CHANNEL_TRACKING_BACKSTOP_MS = 20 * 60_000;
export const CHANNEL_TRACKING_POST_CAP = 6;
export const CHANNEL_TRACKING_UPDATES_PER_RUN = 2;
export const CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS = 2 * 60_000;
export const CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX = 5;

export interface ChannelReplyContext {
  readonly deliveryAttempt: number | undefined;
  readonly signal: AbortSignal;
}

export interface ChannelReplyHandoff {
  readonly title: string | null;
}

export interface ChannelReplyCopy<N> {
  readonly replyBodyMax: number;
  readonly statusLineMax: number;
  render(markdown: string, budget: number): ChannelRenderedText;
  truncationNote(): string;
  handoffNote(title: string | null): string;
  prefix(row: ChannelReplyRow<N>): string;
  attentionPrefix(row: ChannelReplyRow<N>): string;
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

export interface ChannelReplyBinding<K, N, C, T extends ChannelTarget> {
  readonly channel: ChannelId;
  readonly logPrefix: string;
  readonly errorField: string;
  readonly clearErrorField: string;
  logIds(key: K): Record<string, unknown>;
  readonly store: ChannelReplyStore<K, N>;
  readonly tracking?: ChannelTrackingStore<K>;
  readonly trackingEnabled: boolean;
  resolve(row: ChannelReplyRow<N>): Promise<T>;
  isGateRefusal(reason: string): boolean;
  openSession(input: ChannelSessionTarget): Promise<ChannelSessionOpenResult>;
  credential(row: ChannelReplyRow<N>): Promise<C | null>;
  readonly egress: ChannelReplyEgress<C>;
  postKey(key: K, slot: ChannelPostSlot): string;
  findHandoff(
    reply: readonly RemoteControlChatMessage[],
  ): ChannelReplyHandoff | null;
  readonly dispatchActionToolNames: ReadonlySet<string>;
  readonly copy: ChannelReplyCopy<N>;
  readonly logger: ChannelWorkerLogger;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  newToken(): string;
}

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

class RunEndedError extends Error {
  override readonly name = 'RunEndedError';
}

class CredentialMissingError extends Error {
  override readonly name = 'CredentialMissingError';
}

class TrackingUnavailableError extends Error {
  override readonly name = 'TrackingUnavailableError';
}

type TrackingEnd = Exclude<ChannelTrackingState, 'active'>;

type WorkEnd =
  | {
      readonly kind: 'complete';
      readonly outcome: string;
      readonly tracking?: TrackingEnd;
    }
  | { readonly kind: 'retry'; readonly cause: string }
  | { readonly kind: 'park'; readonly cause: string };

const complete = (outcome: string, tracking?: TrackingEnd): WorkEnd => ({
  kind: 'complete',
  outcome,
  ...(tracking === undefined ? {} : { tracking }),
});
const retry = (cause: string): WorkEnd => ({ kind: 'retry', cause });
const park = (cause: string): WorkEnd => ({ kind: 'park', cause });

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

type ResultWait =
  | { readonly kind: 'turn'; readonly result: ChannelOrchestratorWaitResult }
  | { readonly kind: 'pending'; readonly cause: string };

type TurnWatchers = ChannelTurnStatus['watchers'];

function replyAnswer(answer: string | null): string | null {
  if (answer === null || isNoReplyAnswer(answer)) return answer;
  return (
    plainAnswer(answer) ?? (hasNoReplyMarker(answer) ? BOT_SILENCE_TOKEN : null)
  );
}

export function surfaceOfReply<N>(row: ChannelReplyRow<N>): ChannelSurface {
  return row.source === 'direct_message' ? 'dm' : 'thread';
}

class ReplyRun<K, N, C, T extends ChannelTarget> {
  readonly startedAt: number;
  readonly pastDeadline: boolean;
  private readonly controller = new AbortController();
  private credentialValue: C | null = null;
  private agentValue: ChannelPostAgent = { kind: 'orchestrator' };
  private markCleared = false;
  private markAdded: boolean;
  private resultExpected: boolean;
  private trackingValue: boolean;
  cardEditedAt: Date | null;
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

  get trackingStore(): ChannelTrackingStore<K> {
    const store = this.binding.tracking;
    if (store === undefined) throw new TrackingUnavailableError();
    return store;
  }

  trackingDeadline(): number {
    return (
      (this.row.trackingStartedAt ?? this.row.sentAt).getTime() +
      CHANNEL_TRACKING_MAX_MS
    );
  }

  event(name: string): string {
    return `${this.binding.logPrefix}.${name}`;
  }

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

  async write(write: Promise<ChannelClaimedWrite>): Promise<void> {
    if ((await write) === 'claim_lost') throw new RunEndedError();
  }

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

  get author(): ChannelPostAuthor {
    return { userId: this.row.userId, agent: this.agentValue };
  }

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
    if (binding.egress.isWorkingUnavailable(platformError)) return;
    binding.logger.warn(this.event('status_failed'), {
      ...this.logIds(),
      [binding.errorField]: platformError,
    });
  }

  async finishConfirmed(kind: ChannelReplyFinalKind): Promise<WorkEnd> {
    if (kind === 'reply' && this.trackingValue) {
      await this.releaseStatus();
      return park('card_posted');
    }
    if (kind === 'reply' && this.resultExpected) {
      await this.releaseStatus();
      return retry('awaiting_result');
    }
    if (kind === 'reply' && this.row.source !== 'ambient') {
      await this.clearPendingMark();
    }
    return complete(OUTCOME_OF_KIND[kind]);
  }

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

  async expectResult(): Promise<void> {
    if (this.resultExpected) return;
    await this.write(
      this.binding.store.expectResult(this.key, this.token, this.binding.now()),
    );
    this.resultExpected = true;
  }

  async finishResult(kind: ChannelReplyResultKind): Promise<WorkEnd> {
    if (kind === 'reply') await this.clearPendingMark();
    return complete(RESULT_OUTCOME_OF_KIND[kind]);
  }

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

  private async sendReservedFinal(
    kind: ChannelReplyFinalKind,
    text: string,
    now: Date,
  ): Promise<WorkEnd> {
    const { binding } = this;
    if (
      binding.now().getTime() - now.getTime() >
      CHANNEL_REPLY_SEND_START_MAX_MS
    ) {
      return retry('reserve_slow');
    }
    const result = await this.post(text, 'final');
    const outcome = OUTCOME_OF_KIND[kind];
    if (result.ok) {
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
    await this.write(binding.store.clearApproval(this.key, this.token, now));
    await this.storeRetryAfter(result.retryAfterMs);
  }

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
        } catch {}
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
  return copy.addressOwner?.(run.row, text) ?? text;
}

async function runClaimed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;
  const sentAt = row.sentAt.getTime();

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

  if (row.finalPostedAt !== null && row.finalKind !== null) {
    if (row.finalKind === 'reply' && row.trackingState !== null) {
      return runTracking(run);
    }
    if (row.finalKind === 'reply' && row.resultExpectedAt !== null) {
      return runResult(run);
    }
    return run.finishConfirmed(row.finalKind);
  }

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
      if ('error' in read) await run.storeRetryAfter(read.retryAfterMs);
      if (run.pastDeadline) {
        binding.logger.warn(run.event('post_unknown'), {
          ...run.logIds(),
          kind,
        });
        return complete(unknownOutcome);
      }
      return retry(
        'incomplete' in read ? 'readback_incomplete' : 'readback_unresolved',
      );
    }
    if (kind === 'reply' && run.pastDeadline) {
      binding.logger.warn(run.event('post_unknown'), { ...run.logIds(), kind });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  if (
    row.finalKind === null &&
    binding.now().getTime() >= sentAt + CHANNEL_REPLY_EXPIRY_MS
  ) {
    return complete('expired');
  }

  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

  if (carried !== null && carried !== 'reply') {
    return run.postFinal(carried, binding.copy.status(row, carried), true);
  }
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

  if (!target.desktop.online) return retry('open_host_offline');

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
      const settled = replyAnswer(finalAnswerText(result.reply));
      const handoff = binding.findHandoff(result.reply);
      const armed =
        result.watchers?.armedThisTurn === true ||
        findArmedResultWatcher(result.reply, binding.dispatchActionToolNames);
      const bodyBudget =
        armed && result.watchers !== undefined && binding.trackingEnabled
          ? binding.copy.replyBodyMax - binding.copy.statusLineMax
          : binding.copy.replyBodyMax;
      if (
        row.source === 'follow_up' &&
        settled !== null &&
        isNoReplyAnswer(settled)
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
      const answer =
        settled === null || isSilentAnswer(settled) ? null : settled;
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

async function runResult<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;

  if (row.resultPostedAt !== null && row.resultKind !== null) {
    return run.finishResult(row.resultKind);
  }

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
    if (kind === 'reply' && run.pastDeadline) {
      binding.logger.warn(run.event('post_unknown'), {
        ...run.logIds(),
        kind: `result_${kind}`,
      });
      return complete(unknownOutcome);
    }
    carried = kind;
  }

  const resolved = await resolveSender(run);
  if ('end' in resolved) return resolved.end;
  const { target } = resolved;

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

  if (!target.desktop.online) return retry('open_host_offline');
  if (binding.now().getTime() >= run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }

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
  try {
    row = await binding.store.load(key);
  } catch {
    row = null;
  }
  if (row === null || row.replyCompletedAt !== null) {
    await binding.store.release(key, token).catch(() => undefined);
    return row === null ? 'nack' : 'ack';
  }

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

function line<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  kind: ChannelTrackingLine,
): string {
  return run.binding.copy.trackingLine(kind);
}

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

async function resolveUnfinishedPost<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
): Promise<WorkEnd | null> {
  const { binding } = run;
  const reservedAt = update.reservedAt;
  if (reservedAt === null) return null;
  const slot = updateSlot(update);
  const expired = slot === 'update:expired';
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
  await run.write(
    run.trackingStore.clearUpdate(run.key, run.token, update.id, reservedAt),
  );
  return null;
}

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

async function runTracking<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding, row } = run;
  const tracking = run.trackingStore;

  const resolved = await resolveSender(run);
  if ('end' in resolved) {
    const end = resolved.end;
    return end.kind === 'complete' ? complete(end.outcome, 'stopped') : end;
  }
  const { target } = resolved;

  let updates = await tracking.loadUpdates(row.id);
  const unfinished = updates.find(
    (update) => update.reservedAt !== null && update.completedAt === null,
  );
  if (unfinished !== undefined) {
    const end = await resolveUnfinishedPost(run, unfinished);
    if (end !== null) return end;
    updates = await tracking.loadUpdates(row.id);
  }

  if (row.trackingState === 'stopped') {
    return endTracking(
      run,
      'stopped',
      'tracking_stopped',
      line(run, 'stopped'),
    );
  }
  if (row.trackingState !== 'active') {
    return endTracking(
      run,
      row.trackingState ?? 'done',
      `tracking_${row.trackingState ?? 'done'}`,
      null,
    );
  }

  if (run.pastDeadline) return expireTracking(run);

  if (!target.desktop.online) return park('open_host_offline');
  if (binding.now().getTime() >= run.startedAt + CHANNEL_REPLY_WAIT_WINDOW_MS) {
    return retry('no_time_to_wait');
  }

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

function postFits<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  endsTracking: boolean,
): boolean {
  return (
    run.postCount <
    (endsTracking ? CHANNEL_TRACKING_POST_CAP : CHANNEL_TRACKING_POST_CAP - 1)
  );
}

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

async function processStoppedTurn<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
  update: ChannelUpdateRow,
  ends: boolean,
): Promise<WorkEnd | null> {
  if (!ends) {
    await finishTrackedUpdate(run, update, 'none', null, run.postCount, false);
    return null;
  }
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

  await run.write(
    run.trackingStore.setUpdateKind(
      run.key,
      run.token,
      update.id,
      null,
      statusLine !== null || statusKind === 'done' ? statusKind : null,
    ),
  );

  let edit: CardEdit | 'deferred' | 'none' = 'none';
  if (statusLine !== null) {
    if (statusKind === 'progress' && !floorPassed(run)) edit = 'deferred';
    else edit = await editCardAndMark(run, statusLine, update.id);
  }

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
      await editCardAndMark(run, line(run, 'over_cap'), null);
    }
  }

  await finishTrackedUpdate(run, update, kind, statusKind, run.postCount, ends);
  if (!ends) return null;
  const doneLine = statusKind === 'done' ? statusLine : null;
  let endLine: string | null = line(run, 'finished');
  if (doneLine !== null && edit === 'edited') endLine = null;
  else if (doneLine !== null && edit === 'failed') endLine = doneLine;
  return endTracking(run, 'done', 'tracking_done', endLine);
}
