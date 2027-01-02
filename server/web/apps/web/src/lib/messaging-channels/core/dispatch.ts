import 'server-only';
import { createHash } from 'node:crypto';
import type { PublishResult } from '@canopy/pubsub';
import {
  HOSTED_AGENT_SEND_UNQUEUED_REFUSAL,
  HOSTED_BACKGROUND_WORK_REFUSAL,
  HOSTED_BOT_STILL_WORKING_REFUSAL,
  HOSTED_CHAT_BUSY_REFUSAL,
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  HOSTED_SLACK_AMBIENT_TURN,
  SLACK_AMBIENT_UNAVAILABLE_REFUSAL,
  SLACK_ROUTING_UPDATE_REFUSAL,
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
  ChannelAgentThread,
  ChannelAgentThreadStore,
  ChannelBusyStatusReservation,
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

export const CHANNEL_DISPATCH_STALE_AFTER_MS = 5 * 60_000;
export const CHANNEL_DISPATCH_SILENT_AFTER_MS = 60 * 60_000;
export const CHANNEL_DISPATCH_CLAIM_LEASE_MS = 90_000;
export const CHANNEL_DISPATCH_WORK_TIMEOUT_MS = 60_000;
export const CHANNEL_DISPATCH_SEND_TIMEOUT_MS = 20_000;
export const CHANNEL_DISPATCH_CLAIM_POLL_MS = 2_000;
export const CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS = 3_000;
export const CHANNEL_DISPATCH_MAX_ATTEMPTS = 5;
export const CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT = 3;

const STOP_COMMAND = /^stop[.!]?$/i;

export function isChannelStopCommand(text: string): boolean {
  return STOP_COMMAND.test(text.trim());
}

const BOT_BUSY_OUTCOME = 'refused:bot_busy';

export type ChannelSendRefusalClass =
  | 'gate_off'
  | 'gate_unavailable'
  | 'desktop_outdated'
  | 'ambient_unavailable'
  | 'thread_just_closed'
  | 'thread_too_long'
  | 'thread_removed'
  | 'bot_busy'
  | 'other';

function gateRefusalsOf(
  channel: ChannelId,
): { readonly off: string; readonly unavailable: string } | null {
  if (channel === 'test') return null;
  return {
    off: HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[channel],
    unavailable: HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[channel],
  };
}

export function classifyChannelSendRefusal(
  channel: ChannelId,
  reason: string | undefined,
): ChannelSendRefusalClass {
  if (channel === 'slack' && reason === SLACK_ROUTING_UPDATE_REFUSAL)
    return 'desktop_outdated';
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
    case HOSTED_CHAT_BUSY_REFUSAL:
    case HOSTED_BACKGROUND_WORK_REFUSAL:
    case HOSTED_BOT_STILL_WORKING_REFUSAL:
    case HOSTED_AGENT_SEND_UNQUEUED_REFUSAL:
      return 'bot_busy';
    default:
      return 'other';
  }
}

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

export function channelDispatchOutcomes(
  refusals: readonly string[],
): readonly string[] {
  const noticed = [
    ...refusals.map((reason) => `refused:${reason}`),
    'refused:desktop_gate_off',
    'refused:desktop_gate_unavailable',
    'refused:desktop_outdated',
    BOT_BUSY_OUTCOME,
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
  readonly deliveryAttempt: number;
  readonly signal: AbortSignal;
}

export interface ChannelWorkerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface ChannelDispatchJob<K> {
  readonly key: K;
  readonly eventType: string;
}

export interface ChannelDispatchCopy<N> {
  stale(surface: ChannelSurface): string;
  offline(computerName: string, surface: ChannelSurface): string;
  threadRefused(surface: ChannelSurface): string;
  desktopRefused(surface: ChannelSurface): string;
  busy(surface: ChannelSurface): string;
  gaveUp(surface: ChannelSurface): string;
  greeting(row: ChannelDispatchRow<N>, surface: ChannelSurface): string;
  setupNotice(notice: ChannelSetupNotice, surface: ChannelSurface): string;
  compose(
    prepared: string,
    input: {
      readonly kind: ChannelMessageKind;
      readonly threadReply: boolean;
      readonly fileCount: number;
      readonly row: ChannelDispatchRow<N>;
    },
  ): string;
  sessionTitle(prepared: string): string | null;
}

export interface ChannelDispatchBinding<K, N, C, T extends ChannelTarget> {
  readonly channel: ChannelId;
  readonly logPrefix: string;
  readonly errorField: string;
  logIds(key: K): Record<string, unknown>;
  kindOf(eventType: string): ChannelMessageKind | null;
  readonly events: ChannelDispatchEventStore<K, N>;
  readonly dispatches: ChannelDispatchStore<K>;
  readonly notices: ChannelSetupNoticeStore<N>;
  readonly followUps: ChannelFollowUpStore<N>;
  readonly agentThreads?: ChannelAgentThreadStore<N>;
  resolve(row: ChannelDispatchRow<N>): Promise<T>;
  noticeForRefusal(
    target: Extract<T, { ok: false }>,
  ): ChannelSetupNotice | null;
  markConnectionUsed(connectionId: number): Promise<void>;
  openSession(input: ChannelSessionTarget): Promise<ChannelSessionOpenResult>;
  credential(key: K): Promise<C | null>;
  isCredentialRefreshError(error: unknown): boolean;
  readonly egress: ChannelDispatchEgress<C>;
  prepareText(raw: string, credential: C): string;
  isStopCommand(text: string): boolean;
  tab(
    row: ChannelDispatchRow<N>,
    agentChatId?: string,
  ): {
    readonly chatId: string;
    readonly userMessageId: string;
  };
  commandId(key: K): string;
  greetingKey(key: K): string;
  publishReply(key: K): Promise<PublishResult>;
  decryptText(key: K, textEnc: string, keyVersion: string): string;
  readonly copy: ChannelDispatchCopy<N>;
  readonly logger: ChannelWorkerLogger;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  newToken(): string;
}

class ClaimLostError extends Error {
  override readonly name = 'ClaimLostError';
}

type WorkEnd =
  | { readonly kind: 'complete'; readonly outcome: string }
  | {
      readonly kind: 'transient';
      readonly cause: string;
      readonly onFinal?: string;
    }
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

class DispatchRun<K, N, C, T extends ChannelTarget> {
  readonly kind: ChannelMessageKind;
  readonly surface: ChannelSurface;
  stopped = false;
  sendStarted: boolean;
  refusedUnsaved = false;
  resolved: ResolvedTarget | null = null;
  agentThread: ChannelAgentThread | null = null;
  private credentialRead: Promise<C | null> | null = null;

  get silent(): boolean {
    return this.kind === 'ambient';
  }

  constructor(
    readonly key: K,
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

  credential(): Promise<C | null> {
    this.credentialRead ??= this.binding.credential(this.key);
    return this.credentialRead;
  }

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

  private reserveStatus(
    stampedAt: Date,
    oncePerBusySpell: boolean,
  ): Promise<ChannelBusyStatusReservation> {
    const { events } = this.binding;
    if (oncePerBusySpell && events.reserveBusyStatusPost !== undefined)
      return events.reserveBusyStatusPost(this.key, this.token, stampedAt);
    return events.reserveStatusPost(this.key, this.token, stampedAt);
  }

  async postStatus(
    text: string,
    oncePerBusySpell = false,
  ): Promise<PostOutcome | 'suppressed'> {
    const credential = await this.credential();
    if (credential === null) return 'no_token';
    this.guard();
    const stampedAt = this.binding.now();
    const reserved = await this.reserveStatus(stampedAt, oncePerBusySpell);
    if (reserved === 'suppressed') return 'suppressed';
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

  async postGreeting(ownerUserId: number): Promise<WorkEnd> {
    const credential = await this.credential();
    if (credential === null) return complete('refused:not_installed');
    const key = this.binding.greetingKey(this.key);
    const { egress } = this.binding;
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

  async offline(computerName: string): Promise<WorkEnd> {
    const text = this.binding.copy.offline(computerName, this.surface);
    const threads = this.binding.agentThreads;
    if (
      this.silent ||
      threads === undefined ||
      (this.agentThread?.thread ?? null) === null
    )
      return this.status(text, 'offline', 'offline');
    this.guard();
    const notedAt = this.binding.now();
    const reserved = await threads.reserveOfflineNote(this.row.native, notedAt);
    if (!reserved && this.kind === 'follow_up')
      return complete('offline:suppressed');
    let posted: PostOutcome | 'suppressed' = 'transient';
    try {
      posted = await this.postStatus(text);
    } finally {
      if (
        reserved &&
        (posted === 'transient' ||
          posted === 'permanent' ||
          posted === 'no_token')
      )
        await threads.revertOfflineNote(this.row.native, notedAt);
    }
    return this.endAfterPost(posted, 'offline', 'offline');
  }

  async busy(): Promise<WorkEnd> {
    if (this.silent) return complete(BOT_BUSY_OUTCOME);
    const posted = await this.postStatus(
      this.binding.copy.busy(this.surface),
      this.kind === 'follow_up',
    );
    if (posted === 'transient')
      return transient(
        'bot_busy_post_failed',
        `${BOT_BUSY_OUTCOME}:post_failed`,
      );
    return this.endAfterPost(posted, BOT_BUSY_OUTCOME, 'bot_busy');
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
  | {
      readonly kind: 'reply';
      readonly reply: ChannelOrchestratorSendReply;
      readonly tab: { readonly chatId: string; readonly userMessageId: string };
    }
  | { readonly kind: 'refused'; readonly code: ChannelSessionRefusal }
  | { readonly kind: 'failed' };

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
      const agentThread =
        opened.session.takesAgentThreads === true ? run.agentThread : null;
      const thread = agentThread?.thread ?? null;
      const tab = binding.tab(run.row, agentThread?.chatId);
      const reply = await opened.session.send({
        commandId: binding.commandId(run.key),
        chatId: tab.chatId,
        userMessageId: tab.userMessageId,
        text,
        ...(run.kind === 'ambient' ? { turn: HOSTED_SLACK_AMBIENT_TURN } : {}),
        ...(thread === null ? {} : { thread }),
      });
      return { kind: 'reply', reply, tab };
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
  if (binding.egress.isWorkingUnavailable(platformError)) {
    binding.logger.info(run.event('status_failed'), meta);
  } else {
    binding.logger.warn(run.event('status_failed'), meta);
  }
  if (run.stopped) return;
  await addPendingMark(run);
}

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
  } else if (inserted === 'inserted' && !run.stopped) {
    await setWorkingStatus(run, statusTitle);
  }
  if (run.stopped || run.context.signal.aborted) throw new ClaimLostError();
  const published = await binding.publishReply(run.key);
  if (published.status !== 'published') {
    return { kind: 'nack', cause: `reply_publish_${published.status}` };
  }
  return complete('dispatched');
}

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
  await binding.followUps.stopConversation(row.native, binding.now());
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

async function runClaimed<K, N, C, T extends ChannelTarget>(
  run: AnyRun<K, N, C, T>,
): Promise<WorkEnd> {
  const { binding } = run;
  if (await binding.dispatches.hasMapping(run.key)) {
    return recordAndHandOff(run, null);
  }

  if (run.kind === 'follow_up' && !run.sendStarted) {
    const eligible = await binding.followUps.isEligible(run.row.native);
    if (!eligible) return complete('follow_up_ineligible');
  }
  if (run.kind === 'ambient' && !run.sendStarted) {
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
      if (settled.kind === 'retry') {
        return transient('ambient_owner_unsettled', 'ambient_ineligible');
      }
      run.row = { ...run.row, native: settled.row };
    }
  }
  const { row } = run;

  if (run.kind === 'mention' && !run.sendStarted) {
    const stopped = await stopCommand(run);
    if (stopped !== null) return stopped;
  }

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

  if (!run.sendStarted) {
    const age = binding.now().getTime() - row.eventTime.getTime();
    if (age > CHANNEL_DISPATCH_STALE_AFTER_MS) {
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

  if (isRefusal(target)) {
    const refusal = target;
    const outcome = `refused:${refusal.reason}`;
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
    if (run.kind === 'follow_up') return complete('follow_up_ineligible');
    if (run.silent) return complete('ambient_ineligible');
    if (row.fileCount === 0) return run.postGreeting(resolved.userId);
  }
  const text = binding.copy.compose(prepared, {
    kind: run.kind,
    threadReply: run.kind === 'mention' && !isRoot,
    fileCount: row.fileCount,
    row,
  });
  const statusTitle =
    run.kind === 'direct_message' && isRoot
      ? binding.copy.sessionTitle(prepared)
      : null;

  run.agentThread =
    (await binding.agentThreads?.find(row.native, run.kind, resolved.userId)) ??
    null;

  if (!resolved.online) return run.offline(resolved.name);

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
        return run.offline(resolved.name);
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
      const { tab } = sent;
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
        case 'desktop_outdated':
          return run.status(
            binding.copy.setupNotice({ kind: 'update' }, run.surface),
            'refused:desktop_outdated',
            'desktop_outdated',
          );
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
        case 'bot_busy':
          run.refusedUnsaved = run.row.dispatchSendStartedAt === null;
          binding.logger.info(run.event('send_rejected'), {
            ...run.logIds(),
            refusal,
            ...reasonFingerprint(reply.reason ?? ''),
            messageKind: run.kind,
          });
          return run.busy();
        case 'other': {
          const meta = {
            ...run.logIds(),
            refusal,
            ...reasonFingerprint(reply.reason ?? ''),
          };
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
    !run.refusedUnsaved &&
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
  const kind = binding.kindOf(row.eventType);
  if (kind === null) {
    binding.logger.warn(event('unsupported_event'), ids);
    return 'ack';
  }
  if (job.eventType !== row.eventType) {
    binding.logger.warn(event('event_type_mismatch'), ids);
  }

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
