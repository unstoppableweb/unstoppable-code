import type { DaemonHostChatFeature } from './daemon-host-chat-send';
import {
  chatHasLiveDelegations,
  chatHasNativeBackgroundWork,
} from '@canopy/core-runtime/node/agent/session';
import { clearsLatch } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { replacedSessionId } from '@canopy/core-runtime/node/chat/state/services/provider-event-reducer';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  createMainHostedPeer,
  pairedSendsWait,
  readUnansweredClaim,
  type LostClaimRun,
  type MainHostedPeer,
  type OfferedMainHostedSend,
} from './daemon-chat-main-hosted-peer';
import {
  isAiCreditsRoutingStatusEventData,
  type AiCreditsRoutingStatusEventData,
  type ApprovalMode,
  type ChatSendMessageRequest,
  type OrgMemoryUsedEventData,
} from '@canopy/desktop-shared/types';
import { CANOPY_SESSION_RESTART_EVENT_TYPE } from '@canopy/agent-transcript/types';
import { noteChatRoute } from '../account-proxy/chat-route-marks';
import { hasUserSuppliedProviderCredential } from '../agents/user-supplied-credential';
import { runPairedChatSend } from './agent-chat-send-attempt';
import { heldAsyncAnswer } from './daemon-async-question-answer';
import { MainHostedInputs } from './daemon-chat-main-hosted-inputs';
import {
  MainHostedStopUnconfirmedError,
  STOP_ASK_LIMIT,
  STOP_END_READ_MS,
  answerStopInTime,
} from './main-hosted-stop-answer';
import { observeMainHostedInput } from './daemon-chat-main-hosted-input-route';
import { readStoredSessionRules } from './daemon-chat-session-rule-route';
import { getChatApprovalStateRevision } from '../approvals/rule-revisions';
import { deviceSteerMissed } from '../lib/chat-send-refusals';
import { markMainHostedRecreation } from '../lib/chat-turn-cancel';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { ProviderEventIngestResult } from '../services/provider-event-admission';
import type { MainHostedOwedHistoryClient } from './daemon-chat-owed-history-route';
import type {
  MainHostedTurnOutcome,
  MainHostedTurnTarget,
  MainHostedTurnClaimFields,
  MainHostedProviderFrame,
  MainHostedInputDelivery,
  MainHostedDroppedKind,
  MainHostedChatEvent,
} from './main-hosted-turn-types';
import {
  unsentPrompts,
  unconfirmedPrompts,
  droppedPrompts,
  withdrawnPrompts,
  stoppedPrompts,
  MAX_UNSENT_PROMPTS,
  cleaning,
  stopRetries,
  forgetStopRetry,
  type UnsentPrompt,
  sentHere,
  claimedBefore,
  sentPrompts,
  MAX_SENT_PROMPTS,
  remember,
  rememberUnsent,
  unsentMainHostedPrompt,
  isMainHostedPromptSent,
  chatKey,
  turnKey,
  runsHere,
  noteKey,
  openedPaired,
  queuedPaired,
  MainHostedPromptNotSentError,
  deliveredInstructions,
  deliveredKey,
  MAX_DELIVERED_INSTRUCTIONS,
  SEND_AS_NEW,
} from './main-hosted-prompts';
import {
  type TerminalParams,
  ORG_MEMORY,
  type MainHostedOrgMemoryRefusal,
  type MainHostedOrgMemoryParams,
  type MainHostedOrgMemorySave,
  orgMemoryRefusal,
  OPERATION,
  mainHostedUnserved,
  planTurnReplaced,
  type InstalledClient,
  installedClient,
  isRetryableForwardError,
  MAX_FORWARD_TRIES,
  MAX_END_WAIT_MS,
  END_RESEND,
  sendWhileLeased,
  MAIN_HOSTED_PROMPT_START_WAIT_MS,
  forwardRetryDelay,
  sendTerminalChange,
  type MainHostedClaim,
} from './electron-daemon-main-hosted-client';
import {
  isRecord,
  REPLY_PATCH_TYPE,
  peerMaySend,
  frameType,
  DAEMON_WRITTEN_TYPES,
  droppedFrameKind,
  frameWithoutHostFields,
  goesBeforePrompt,
  isAgentReply,
  tookPrompt,
} from './main-hosted-frames';
import { isScopeDeleting, type MainHostedRunFacts } from './main-hosted-wake';
import { noteStoppedSend } from './stopped-send-ends';
import {
  isMainHostedSendLeft,
  isChatTurnBusy,
  isMainHostedSendUnsettled,
  refused,
} from './daemon-chat-main-hosted-bridge';
import {
  isPersonsOwnInput,
  mainHostedRetries,
  type TurnAccounts,
  retrySendOf,
} from './main-hosted-retries';
import { randomUUID } from 'node:crypto';
import { getAnsweredMessageId } from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';

export class MainHostedForwardAbortedError extends Error {
  constructor(
    readonly mutationId: string,
    readonly reason: unknown,
    message = 'The turn stopped: the daemon did not take its output.',
  ) {
    super(message);
    this.name = 'MainHostedForwardAbortedError';
  }
}

const MESSAGE_RUNS_AGAIN = new Error('This message was sent again.');

const CONNECTION_LOST = 'The connection to the background service was lost.';

export async function reconcileMainHostedPrompt(
  target: MainHostedTurnTarget,
): Promise<'paired_retry' | 'usage_retry' | undefined> {
  const key = turnKey(target, target.userMessageId);
  const probe = unconfirmedPrompts.get(key);
  if (!probe) return;
  const bridge = probe.params.inspect?.remoteBridge;
  const current = target.remoteBridge ?? turns.get(key)?.target.remoteBridge;
  if (bridge?.controllerDeviceId !== current?.controllerDeviceId) return;
  const paired = probe.staged && bridge && current;
  if (
    bridge?.bridgeId !== current?.bridgeId ||
    bridge?.ownerInstance !== current?.ownerInstance
  )
    return paired ? 'paired_retry' : undefined;
  const state = await readUnansweredClaim(probe).catch(
    () => 'unknown' as const,
  );
  if (unconfirmedPrompts.get(key) !== probe) return;
  if (state === 'unknown' || state === 'waiting') return;
  if (state === 'unclaimed') {
    if (
      probe.retryUsageResume &&
      !stoppedPrompts.has(key) &&
      !stopRetries.has(key)
    )
      return 'usage_retry';
    return paired ? 'paired_retry' : undefined;
  }
  unconfirmedPrompts.delete(key);
  if (state === 'accepted') remember(sentPrompts, key, MAX_SENT_PROMPTS);
  else {
    if (state === 'hidden' || state === 'withdrawn')
      remember(droppedPrompts, key, MAX_UNSENT_PROMPTS);
    else
      rememberUnsent(key, {
        claimed: state !== 'never_ran',
        stopped: stoppedPrompts.has(key),
      });
    if (state === 'hidden' && paired) return 'paired_retry';
    if (
      (state === 'never_ran' || state === 'withdrawn') &&
      probe.startNow &&
      !stoppedPrompts.has(key)
    )
      remember(withdrawnPrompts, key, MAX_UNSENT_PROMPTS);
  }
}

export async function isMainHostedPromptQueued(
  target: MainHostedTurnTarget,
): Promise<boolean> {
  const key = turnKey(target, target.userMessageId);
  const probe = unconfirmedPrompts.get(key);
  if (!probe?.behind || probe.startNow || stoppedPrompts.has(key)) return false;
  const state = await readUnansweredClaim(probe).catch(
    () => 'unknown' as const,
  );
  return (
    (state === 'waiting' || state === 'accepted') &&
    unconfirmedPrompts.get(key) === probe &&
    !stoppedPrompts.has(key)
  );
}

export const pairedTurns = new Map<string, MainHostedTurn>();

export const MAX_TURNS = 512;

function notePairedTurn(turn: MainHostedTurn): void {
  const key = turnKey(turn.target, turn.target.userMessageId);
  pairedTurns.delete(key);
  pairedTurns.set(key, turn);
  const [oldest] = pairedTurns.keys();
  if (pairedTurns.size > MAX_TURNS && oldest !== undefined)
    pairedTurns.delete(oldest);
}

const refusedAsNeverHandedOver = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.code === 'core.chat.turn.launch.refused' &&
  isRecord(error.payload.details) &&
  error.payload.details.promptNotHandedOver === true;

const refusedRestartLine = (
  frame: MainHostedProviderFrame,
  error: unknown,
): boolean =>
  frameType(frame.data) === CANOPY_SESSION_RESTART_EVENT_TYPE &&
  error instanceof CanopyOperationError &&
  error.payload.code === 'core.chat.providerEvent.frameKindUnserved';

function answerWasLost(error: unknown): boolean {
  return (
    error instanceof CanopyOutcomeUnknownError ||
    (error instanceof CanopyOperationError &&
      error.runtimeCause instanceof CanopyOutcomeUnknownError)
  );
}

export const remoteTurns = new Map<string, 'saved' | 'lost'>();
const MAX_REMOTE_TURNS = 4096;

const STOP_AFTER_END_MS = 250;

export const tails = new Map<string, Promise<unknown>>();

export const ACCEPTANCE_RESEND = { delaysMs: [1_000, 4_000, 15_000, 60_000] };

function mayDeliverLater(error: unknown): boolean {
  if (error instanceof MainHostedForwardAbortedError) return false;
  return (
    !(error instanceof CanopyOperationError) ||
    isRetryableForwardError(error) ||
    error.payload.code === 'core.chat.ingest.turnNotHeld'
  );
}

export const announcedStarts = new Set<string>();

const MAX_ANNOUNCED_STARTS = 512;

export const startsBeingTold = new Set<string>();

export const lastRuns = new Map<
  string,
  { readonly userMessageId: string; readonly turnRunId: string }
>();

function noteLastRun(target: MainHostedTurnTarget, turnRunId: string): void {
  const chat = chatKey(target);
  lastRuns.delete(chat);
  lastRuns.set(chat, { userMessageId: target.userMessageId, turnRunId });
  const [oldest] = lastRuns.keys();
  if (lastRuns.size > MAX_TURNS && oldest !== undefined)
    lastRuns.delete(oldest);
}

export const START_NOTICE_RETRY = { delaysMs: [1_000, 5_000, 30_000] };

const later = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

type Inputs = MainHostedTurn['inputs'];

export interface HeldWake {
  readonly turnRunId: string;
  readonly client: InstalledClient;
  readonly lifetime: AbortController;
  readonly late?: string;
  readonly endedUnanswered?: boolean;
}

interface WakeOrigin extends HeldWake {
  readonly requests: readonly ChatSendMessageRequest[] | undefined;
  readonly remote: boolean;
  readonly isRetry: boolean;
  readonly ownLogin: 'claude' | 'codex' | undefined;
  readonly accounts: Promise<TurnAccounts> | undefined;
}

interface OpenedTurn {
  readonly alreadyAccepted: boolean;
  readonly staged?: true;
  readonly approvalMode?: ApprovalMode;
}

export class MainHostedTurn {
  readonly inputs: MainHostedInputs;
  endsWithReload = false;
  readonly dropped = new Map<MainHostedDroppedKind, number>();
  private readonly lostTypes = new Set<string>();
  private saving: Promise<void> | undefined;
  private opened: Promise<OpenedTurn> | undefined;
  private left = false;
  private claimed: Promise<MainHostedClaim> | undefined;
  private claimSent = false;
  private agentRemoteInput = false;
  private replayed = false;
  private runOpened = false;
  private openFailure: unknown;
  private claimFailure: unknown;
  private claimAnswered = false;
  private settled: Promise<void> | undefined;
  private aborter: ((error: Error) => void | Promise<void>) | undefined;
  private failure: MainHostedForwardAbortedError | undefined;
  private notHandedOver = false;
  private promptIsSaved = false;
  private listHolds = 0;
  private forgetDeferred = false;
  private errorFrameStored = false;
  private handedOffMark = false;
  private endOutcome: MainHostedTurnOutcome | undefined;
  private stopped: Promise<void> | undefined;
  private carriesOn = false;
  private clearsMark = false;
  private markedBefore = false;
  private mayBeStored = false;
  private answerUnrun = false;
  private answer: ReturnType<typeof heldAsyncAnswer>;
  private stored = false;
  private unclaimedReplay = false;
  private usageResume = false;
  private mayGoAgain = false;
  private provedUnsent = false;
  private heldBack = false;
  private sentBefore = false;

  private get earlierTryMayHaveSent(): boolean {
    return this.sentBefore && !this.unclaimedReplay;
  }

  private queued = false;
  private saidQueued: boolean | undefined;
  private sent = false;
  private dispatchHandOver: 'untracked' | 'pending' | 'started' | 'dropped' =
    'untracked';

  private get handOver(): 'untracked' | 'pending' | 'started' | 'dropped' {
    if (this.prompt === 'left') return 'started';
    if (
      this.dispatchHandOver === 'untracked' &&
      this.prompt === 'held' &&
      !this.sentBefore
    )
      return 'pending';
    return this.dispatchHandOver;
  }

  private stopConfirmed = false;
  private stopRequested = false;
  private withdrawWaiting = false;
  private press?: string;
  private stopResult: Promise<void> | undefined;
  readonly preparation = new AbortController();

  get promptSent(): boolean {
    return this.sent;
  }

  get promptMayHaveLeft(): boolean {
    return this.dispatchHandOver === 'started' && this.prompt !== 'held';
  }

  get endedByStop(): boolean {
    return this.stopConfirmed;
  }
  private remotelySteered = false;
  private remotelyAnswered = false;
  private readonly followUps = new Set<string>();
  private readonly pendingReplies = new Set<Promise<unknown>>();
  private readonly requests = new Map<string, ChatSendMessageRequest>();
  private prompt: 'unknown' | 'held' | 'leaving' | 'left' = 'unknown';
  private wentToGoneSession = false;
  private promptHandedOff = false;
  private acceptance: MainHostedProviderFrame | undefined;
  private acceptanceTaken = false;
  private claimedInstructions: ReadonlySet<string> = new Set();

  private noteEnded: () => void = () => undefined;
  readonly ended = new Promise<void>((resolve) => {
    this.noteEnded = resolve;
  });

  private noteCleanedUp: () => void = () => undefined;
  readonly cleanedUp = new Promise<void>((resolve) => {
    this.noteCleanedUp = resolve;
  });

  private readonly lifetime: AbortController;
  readonly isRetry: boolean;
  wake: MainHostedTurn | undefined;
  private readonly client: InstalledClient;
  private unwatchConnection: () => void = () => undefined;
  private endStart: (sent: boolean) => void = () => undefined;
  readonly started = new Promise<boolean>((resolve) => {
    this.endStart = resolve;
  });
  private stoppedOffer = false;
  private byPerson = false;
  private stopping: Promise<boolean> | undefined;
  private waitsInQueue = false;
  private toldBefore = false;
  private takenOut = false;
  private wasDecided = false;
  private ownLogin: 'claude' | 'codex' | undefined;
  private startAccounts = mainHostedRetries()?.readAccounts();
  private resolveDecided: () => void = () => undefined;
  readonly decided = new Promise<void>((resolve) => {
    this.resolveDecided = resolve;
  });

  constructor(
    readonly target: MainHostedTurnTarget,
    private readonly peer?: MainHostedPeer,
    private readonly offer?: OfferedMainHostedSend,
    private readonly origin?: WakeOrigin,
  ) {
    this.lifetime = origin?.lifetime ?? new AbortController();
    this.carriesOn = origin !== undefined;
    const retry = retrySendOf(target);
    this.isRetry = retry !== undefined || origin?.isRetry === true;
    if (origin) {
      this.ownLogin = origin.ownLogin;
      this.startAccounts = origin.accounts;
    }
    void this.started.then((sent) => {
      if (sent) retry?.noteSent();
    });
    this.client = origin
      ? origin.client
      : peer
        ? {
            ...installedClient,
            ...createMainHostedPeer(target, peer, this.lifetime.signal, offer),
          }
        : installedClient;
    this.inputs = new MainHostedInputs(
      (outcome) => settleAndForgetMainHostedTurn(this, outcome),
      !!this.client.observeInputDelivery && !origin,
      () => readStoredSessionRules(target),
      () => getChatApprovalStateRevision(target),
      async (showsSubscription) => {
        const { matchTurnPayer } =
          await import('../services/main-hosted-send-checks');
        return matchTurnPayer(target, showsSubscription);
      },
      (sessionGone) => {
        if (!sessionGone) this.promptHandedOff = true;
        if (this.prompt === 'leaving') {
          this.prompt = sessionGone ? 'held' : 'left';
          this.wentToGoneSession = sessionGone;
        }
      },
      (begun) => {
        if (begun) this.limitEndRead();
        else this.dropEndReadLimit();
      },
      () => this.stopBeforePrompt(),
    );
  }

  private endAsked = false;
  private owedEnd: (() => Promise<void>) | undefined;
  private endReadOver = false;
  private endReadTimer: NodeJS.Timeout | undefined;
  private completed = false;

  private limitEndRead(): void {
    this.endReadTimer ??= setTimeout(
      () => this.stopEndRead(),
      STOP_END_READ_MS,
    );
    this.endReadTimer.unref?.();
  }

  private dropEndReadLimit(): void {
    clearTimeout(this.endReadTimer);
    this.endReadTimer = undefined;
    this.endReadOver = false;
  }

  private stopEndRead(): void {
    this.endReadOver = true;
    if (!this.endAsked) return;
    void this.askStop(true, false).catch(() => undefined);
  }

  private async askStop(
    runningOnly: boolean,
    withdrawWaiting: boolean,
  ): Promise<boolean | undefined> {
    const asked = this.client.confirmStop?.(runningOnly, withdrawWaiting);
    if (!asked) return undefined;
    const reply = answerStopInTime(
      asked,
      () => this.inputs.harnessStopped,
      STOP_ASK_LIMIT.ms,
    );
    this.pendingReplies.add(reply);
    try {
      return await reply;
    } finally {
      this.pendingReplies.delete(reply);
    }
  }

  async waitForSetup<T>(setup: Promise<T>): Promise<T> {
    const { signal } = this.preparation;
    signal.throwIfAborted();
    let abort = (): void => {};
    const cancelled = new Promise<void>((resolve) => {
      abort = resolve;
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([
        setup,
        cancelled.then((): never => {
          signal.throwIfAborted();
          throw new Error('The setup was stopped.');
        }),
      ]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  get isWake(): boolean {
    return this.origin !== undefined;
  }

  get lateMessage(): string | undefined {
    return this.origin?.late;
  }

  get answersMessage(): boolean {
    return !this.isWake || this.lateMessage !== undefined;
  }

  get wakeRunId(): string | undefined {
    return this.origin?.turnRunId;
  }

  get key(): string {
    const { target, origin } = this;
    return turnKey(
      target,
      origin && !origin.late
        ? `wake:${origin.turnRunId}`
        : target.userMessageId,
    );
  }

  wakeBasis(): MainHostedRunFacts | undefined {
    return this.client.wakeBasis?.();
  }

  wakeClient(signal: AbortSignal, late?: string): InstalledClient {
    return this.peer
      ? {
          ...installedClient,
          ...createMainHostedPeer(this.wakeTarget(late), this.peer, signal),
        }
      : installedClient;
  }

  private wakeTarget(late = this.target.userMessageId): MainHostedTurnTarget {
    const { projectId, worktreeId, chatId } = this.target;
    return { projectId, worktreeId, chatId, userMessageId: late };
  }

  startWake(
    held: HeldWake,
    prepare: (turn: MainHostedTurn) => void,
    ...bound: Parameters<Inputs['bind']>
  ): MainHostedTurn {
    const wake = new MainHostedTurn(
      this.wakeTarget(held.late),
      this.peer,
      undefined,
      {
        ...held,
        requests: this.inputRequests,
        remote: this.mayHoldRemoteInput,
        isRetry: this.isRetry,
        ownLogin: this.ownLogin,
        accounts: this.startAccounts,
      },
    );
    prepare(wake);
    wake.beginHeld(held.turnRunId, bound);
    if (held.late && !held.endedUnanswered)
      mainHostedRetries()?.turnOpened(wake.target);
    return wake;
  }

  private beginHeld(
    turnRunId: string,
    bound: Parameters<Inputs['bind']>,
  ): void {
    this.opened = Promise.resolve({ alreadyAccepted: true });
    this.claimed = Promise.resolve({ turnRunId });
    noteLastRun(this.target, turnRunId);
    this.left = true;
    this.runOpened = true;
    this.promptIsSaved = true;
    this.claimAnswered = true;
    this.promptHandedOff = true;
    turns.set(this.key, this);
    this.inputs.claim(this.claimed);
    this.inputs.bind(...bound);
    this.noteDecided();
    this.watchConnection();
  }

  get hasLeft(): boolean {
    return this.left;
  }

  releaseUnopened(): void {
    const key = turnKey(this.target, this.target.userMessageId);
    if (this.left) return;
    this.noteStoppedUnsent();
    this.lifetime.abort();
    if (turns.get(key) === this) turns.delete(key);
    this.endStart(false);
    this.noteDecided();
  }

  noteForgotten(): void {
    this.endStart(false);
  }

  private unsentStop: (() => void) | undefined;
  private unsentStopNoted = false;

  onUnsentStop(note: () => void): void {
    this.unsentStop = note;
  }

  noteStoppedUnsent(): void {
    if (!this.byPerson || this.left || this.offer || this.unsentStopNoted)
      return;
    this.unsentStopNoted = true;
    if (this.unsentStop) this.unsentStop();
    else noteStoppedSend(this.target, 'returned', true);
  }

  get waitsAsTold(): boolean {
    return this.toldBefore;
  }

  isFrom(offer: OfferedMainHostedSend): boolean {
    return this.offer?.receipt.attemptRef === offer.receipt.attemptRef;
  }

  async hasLeftChat(): Promise<boolean> {
    try {
      return (await this.peer?.isInChat?.(this.target)) === false;
    } catch {
      return false;
    }
  }

  get offered(): boolean {
    return this.offer !== undefined;
  }

  get offerStopped(): boolean {
    return this.stoppedOffer;
  }

  get lostClaimRun(): LostClaimRun | undefined {
    return this.client.lostClaimRun?.();
  }

  giveUpOffer(stopped: boolean): void {
    this.client.giveUpOffer?.(stopped);
  }

  get stopAsked(): boolean {
    return this.stopRequested || this.byPerson;
  }

  get promptTaken(): boolean {
    return this.acceptance !== undefined;
  }

  get endsElsewhere(): boolean {
    return this.hasEnded || this.endsWithReload || this.inputs.awaitingStop;
  }

  get isDecided(): boolean {
    return this.wasDecided;
  }

  noteDecided(): void {
    this.wasDecided = true;
    this.resolveDecided();
  }

  async stopOffer(): Promise<boolean> {
    this.byPerson = true;
    if (this.offer) this.stoppedOffer = true;
    if (this.sent) return false;
    const saving = this.client.noteStop?.().finally(() => {
      if (this.stopping === saving) this.stopping = undefined;
    });
    this.stopping = saving;
    const held = await saving;
    return held === true && !this.sent;
  }

  get stopSaving(): Promise<boolean> | undefined {
    return this.stopping;
  }

  throwIfAborted(): void {
    if (this.failure) throw this.failure;
  }

  bindAbort(abort: (error: Error) => void | Promise<void>): void {
    this.aborter = abort;
  }

  open(
    request: ChatSendMessageRequest,
    guarded = false,
    hostFeature?: DaemonHostChatFeature,
    stopped = false,
  ): Promise<OpenedTurn> {
    this.preparation.signal.throwIfAborted();
    if (request.remoteInput === true && !this.target.remoteBridge)
      this.agentRemoteInput = true;
    const plain = clearsLatch(buildUserMessage(request, 0));
    this.carriesOn =
      this.target.remoteBridge === undefined &&
      (!plain ||
        request.resumesInterruptedTurn === true ||
        (hostFeature !== undefined && hostFeature !== 'managed-delegation'));
    this.clearsMark = this.carriesOn && plain;
    if (!this.opened && isMainHostedPromptSent(this.target)) {
      this.lifetime.abort();
      this.left = true;
      this.opened = Promise.resolve({ alreadyAccepted: true });
      this.promptIsSaved = true;
    }
    if (this.offer && !this.opened) this.promptIsSaved = true;
    if (this.target.remoteBridge && !this.opened && !this.offer)
      notePairedTurn(this);
    const send = (): ReturnType<InstalledClient['open']> => {
      this.preparation.signal.throwIfAborted();
      retrySendOf(this.target)?.assertWanted();
      this.left = true;
      return this.client.open(this.target, request, {
        ...(guarded && { guarded: true }),
        ...(hostFeature && { hostFeature }),
        ...(stopped && { stopped: true }),
        idempotencyKey: `chat-send:${this.target.chatId}:${this.target.userMessageId}`,
      });
    };
    if (!this.opened) {
      this.requests.set(request.userMessageId, request);
      this.answer = heldAsyncAnswer(request);
    } else if (this.offer && !this.claimed)
      this.requests.set(request.userMessageId, request);
    if (this.offer) {
      this.left = true;
      this.opened ??= (
        this.clearsMark ? this.readMarkBefore() : Promise.resolve()
      ).then(() => {
        this.mayBeStored = true;
        return { alreadyAccepted: false };
      });
    }
    this.opened ??= (
      this.clearsMark ? this.readMarkBefore().then(send) : send()
    ).then(
      (result) => {
        this.mayBeStored = result.notSent !== 'dropped';
        this.promptIsSaved = this.mayBeStored;
        const key = turnKey(this.target, this.target.userMessageId);
        forgetStopRetry(key);
        if (
          this.target.remoteBridge &&
          result.staged &&
          !result.alreadyAccepted
        ) {
          for (const [owner, opening] of cleaning)
            if (opening === key) owner.abort();
          unconfirmedPrompts.delete(key);
          droppedPrompts.delete(key);
        }
        this.usageResume = hostFeature === 'usage-resume';
        if (this.usageResume && (result.unclaimed || result.alreadyAccepted))
          unconfirmedPrompts.delete(key);
        if (result.alreadyAccepted || stopped) this.lifetime.abort();
        if (result.notSent) {
          this.lifetime.abort();
          throw new MainHostedPromptNotSentError(
            SEND_AS_NEW,
            result.notSent === 'saved',
          );
        }
        this.replayed = !!this.target.remoteBridge && result.replayed === true;
        this.sentBefore = result.replayed === true;
        this.unclaimedReplay = result.unclaimed === true;
        if (result.alreadyAccepted && !stopped && !sentHere.has(key))
          remember(claimedBefore, key, MAX_UNSENT_PROMPTS);
        this.queued = !result.alreadyAccepted && !!result.queued;
        this.saidQueued = result.alreadyAccepted ? undefined : result.queued;
        this.heldBack =
          !result.alreadyAccepted &&
          (!!result.staged || this.queued) &&
          !result.replayed;
        this.stored =
          !result.alreadyAccepted &&
          !stopped &&
          !result.staged &&
          !this.heldBack;
        return result;
      },
      (error: unknown) => {
        this.openFailure = error;
        this.mayBeStored = answerWasLost(error);
        this.waitsInQueue = isMainHostedSendLeft(error);
        this.lifetime.abort();
        throw error;
      },
    );
    return this.opened;
  }

  get promptStored(): boolean {
    return this.stored || this.claimed !== undefined;
  }

  get promptHeldBack(): boolean {
    return this.heldBack && this.claimed === undefined;
  }

  get promptQueued(): boolean {
    return this.queued;
  }

  get queuedAtSend(): boolean | undefined {
    return this.saidQueued;
  }

  notePromptSent(sessionDisposed = false): void {
    if (sessionDisposed && (this.answer || this.offer)) {
      if (this.prompt !== 'left' && !this.sent) {
        this.prompt = 'held';
        this.dispatchHandOver = 'dropped';
      }
      return;
    }
    this.answer?.handedOver();
    this.sent = true;
    const key = turnKey(this.target, this.target.userMessageId);
    unconfirmedPrompts.delete(key);
    remember(sentHere, key, MAX_UNSENT_PROMPTS);
    remember(sentPrompts, key, MAX_SENT_PROMPTS);
    this.endStart(true);
  }

  get promptSaved(): boolean {
    return this.promptIsSaved;
  }

  keepListed(): () => void {
    this.listHolds += 1;
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.listHolds -= 1;
      if (this.listHolds === 0 && this.forgetDeferred) {
        this.forgetDeferred = false;
        forgetMainHostedTurn(this);
      }
    };
  }

  deferForget(): boolean {
    if (this.listHolds === 0) return false;
    this.forgetDeferred = true;
    return true;
  }

  get errorStored(): boolean {
    return this.errorFrameStored;
  }

  markHandedOff(): void {
    this.handedOffMark = true;
  }

  get ranOnOwnLogin(): 'claude' | 'codex' | undefined {
    return this.ownLogin;
  }

  get accountsAtStart(): Promise<TurnAccounts> | undefined {
    return this.startAccounts;
  }

  private noteRoute(data: AiCreditsRoutingStatusEventData): void {
    noteChatRoute(this.target, data);
    this.startAccounts = mainHostedRetries()?.readAccounts();
    const { provider, active, accountProxyRouted } = data;
    this.ownLogin =
      !active &&
      accountProxyRouted !== true &&
      (provider === 'claude' || provider === 'codex') &&
      !hasUserSuppliedProviderCredential(provider, this.target.projectId)
        ? provider
        : undefined;
  }

  get handedOff(): boolean {
    return this.handedOffMark || this.inputs.active;
  }

  get endedAs(): MainHostedTurnOutcome | undefined {
    return this.endOutcome;
  }

  claim(fields: MainHostedTurnClaimFields = {}): Promise<MainHostedClaim> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.settled)
      return Promise.reject(mainHostedUnserved('core.chat.turn.launch'));
    if (!this.claimed) {
      this.claimSent = true;
      this.claimedInstructions = new Set(
        fields.consumedPendingSystemInstructionIds,
      );
      const idempotencyKey = `chat-turn:${this.target.chatId}:${this.target.userMessageId}:main_hosted`;
      const attempt = (): Promise<MainHostedClaim> =>
        this.client.claim(this.target, fields, { idempotencyKey });
      this.claimed = attempt()
        .catch((error: unknown) => {
          if (!isRetryableForwardError(error)) throw error;
          return attempt();
        })
        .then((run) => {
          if (this.replayed && runsHere.has(run.turnRunId))
            throw refused('already_hosted');
          noteKey(runsHere, run.turnRunId);
          noteLastRun(this.target, run.turnRunId);
          this.runOpened = true;
          if (this.target.remoteBridge)
            noteKey(
              openedPaired,
              turnKey(this.target, this.target.userMessageId),
            );
          return run;
        })
        .catch((error: unknown) => {
          this.claimFailure = error;
          this.claimed = undefined;
          this.provedUnsent =
            refusedAsNeverHandedOver(error) ||
            error instanceof MainHostedPromptNotSentError;
          this.waitsInQueue = isMainHostedSendLeft(error);
          this.takenOut = isChatTurnBusy(error);
          const waits = this.waitsInQueue || this.takenOut;
          if (waits) this.stored = false;
          this.abort(idempotencyKey, error, !waits && !this.offer);
          throw error;
        });
      this.inputs.claim(this.claimed);
      void this.claimed.then(
        () => {
          this.claimAnswered = true;
          this.noteDecided();
          this.watchConnection();
        },
        () => undefined,
      );
    }
    return this.claimed;
  }

  private watchConnection(): void {
    const connection = this.client.connectionSignal?.();
    if (!connection || this.settled) return;
    const lost = (): void => {
      if (this.settled || this.failure || this.inputs.agentDone) return;
      logMainProcessWarn(
        '[chat] A main-hosted turn stopped: its daemon connection closed or lost its lease.',
      );
      this.abort(
        `chat-turn:${this.target.chatId}:${this.target.userMessageId}:connection`,
        new CanopyOperationError({
          kind: 'unavailable',
          message: CONNECTION_LOST,
          details: { reason: 'connection_lost' },
          retry: { kind: 'never' },
        }),
        true,
        CONNECTION_LOST,
      );
    };
    if (connection.aborted) return lost();
    connection.addEventListener('abort', lost, { once: true });
    this.unwatchConnection = (): void =>
      connection.removeEventListener('abort', lost);
  }

  trackHandOver(): void {
    if (this.dispatchHandOver === 'untracked')
      this.dispatchHandOver = 'pending';
  }

  notePromptHandedOver(): void {
    this.dispatchHandOver = 'started';
  }

  async promptStart(): Promise<void> {
    const { client, claimed } = this;
    if (!client.promptStart || !claimed || this.settled || this.failure) return;
    const deadlineAt = new Date(
      Date.now() + MAIN_HOSTED_PROMPT_START_WAIT_MS,
    ).toISOString();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MAIN_HOSTED_PROMPT_START_WAIT_MS);
      timer.unref?.();
    });
    const word = (async (): Promise<void> => {
      const { turnRunId } = await claimed;
      const { chatId, userMessageId } = this.target;
      await client.promptStart?.(
        this.target,
        { turnRunId },
        {
          deadlineAt,
          idempotencyKey: `chat-turn-prompt:${chatId}:${userMessageId}:${turnRunId}`,
        },
      );
    })().catch(() => undefined);
    try {
      await Promise.race([word, late, this.ended]);
    } finally {
      clearTimeout(timer);
    }
  }

  claimedRun(): Promise<{ turnRunId: string }> {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.claimed)
      return Promise.reject(mainHostedUnserved('core.chat.turn.launch'));
    return this.claimed;
  }

  noteRemoteAnswer(): void {
    this.remotelyAnswered = true;
  }

  get mayHoldRemoteInput(): boolean {
    return (
      this.origin?.remote === true ||
      this.retriesRemoteInput ||
      this.target.remoteBridge !== undefined ||
      this.agentRemoteInput ||
      this.remotelySteered ||
      this.remotelyAnswered ||
      this.inputs.tookRemoteInput ||
      this.inputs.tookUnknownInput
    );
  }

  runsMessage(userMessageId: string): boolean {
    return (
      userMessageId === this.target.userMessageId ||
      this.followUps.has(userMessageId)
    );
  }

  get inputRequests(): readonly ChatSendMessageRequest[] | undefined {
    if (this.inputs.tookUnknownInput) return undefined;
    if (this.origin && !this.origin.requests) return undefined;
    const requests = [...(this.origin?.requests ?? [])];
    const first = this.origin ? [] : [this.target.userMessageId];
    for (const id of [...first, ...this.inputs.steered]) {
      const request = this.requests.get(id);
      if (!request) return undefined;
      requests.push(request);
    }
    return requests;
  }

  get repeatableInputs(): readonly ChatSendMessageRequest[] | undefined {
    if (!this.answersMessage || this.stopAsked || this.mayHoldRemoteInput)
      return undefined;
    const requests = this.inputRequests;
    return requests?.every((request) =>
      isPersonsOwnInput(request, this.isRetry),
    )
      ? requests
      : undefined;
  }

  get isReplay(): boolean {
    return this.replayed;
  }

  get wasOpened(): boolean {
    return this.runOpened;
  }

  get openError(): unknown {
    return this.openFailure;
  }

  get claimError(): unknown {
    return this.claimFailure;
  }

  get hasEnded(): boolean {
    return this.settled !== undefined;
  }

  get isClaimed(): boolean {
    if (this.settled) return false;
    return this.claimed !== undefined;
  }

  get isClaimConfirmed(): boolean {
    return this.isClaimed && this.claimAnswered;
  }

  get isStarting(): boolean {
    return !(
      this.hasEnded ||
      this.claimAnswered ||
      this.queued ||
      this.lifetime.signal.aborted ||
      (this.left && !this.promptIsSaved)
    );
  }

  async untilOpened(): Promise<void> {
    await this.opened?.catch(() => undefined);
  }

  runBegan(): void {
    if (this.prompt === 'unknown') this.prompt = 'held';
  }

  promptLeaves(): void {
    if (!this.isClaimed) {
      this.throwIfAborted();
      throw new MainHostedPromptNotSentError(
        'The turn ended before its prompt was sent.',
      );
    }
    this.prompt =
      this.prompt === 'leaving' || this.prompt === 'left' ? 'left' : 'leaving';
  }

  private sayPromptTaken(): void {
    const { chatId, userMessageId } = this.target;
    const acceptance: MainHostedProviderFrame = {
      data: {
        type: 'canopy_user_prompt_accepted',
        canopy_turn_user_message_id: userMessageId,
      },
      mutationId: `${chatId}:${userMessageId}:prompt-accepted:${randomUUID()}`,
      turnUserMessageId: userMessageId,
    };
    this.acceptance = acceptance;
    this.noteInstructionsDelivered();
    void this.forward(acceptance)
      .catch((error: unknown) => this.resend(acceptance, error))
      .then(
        ({ outcome }) => {
          if (outcome !== 'not-applied') this.acceptanceTaken = true;
        },
        (error: unknown) => {
          if (error instanceof MainHostedForwardAbortedError) return;
          logMainProcessWarn(
            "[chat] The daemon did not take a main-hosted turn's accepted prompt.",
            error,
          );
        },
      );
  }

  private noteInstructionsDelivered(): void {
    const carried =
      this.requests.get(this.target.userMessageId)?.pendingSystemInstructions ??
      [];
    for (const instruction of carried)
      if (this.claimedInstructions.has(instruction.id))
        remember(
          deliveredInstructions,
          deliveredKey(this.target, instruction),
          MAX_DELIVERED_INSTRUCTIONS,
        );
  }

  private async resend(
    acceptance: MainHostedProviderFrame,
    lost: unknown,
  ): Promise<ProviderEventIngestResult> {
    let error = lost;
    for (const delay of ACCEPTANCE_RESEND.delaysMs) {
      if (!mayDeliverLater(error)) break;
      await later(delay);
      const connection = new AbortController();
      try {
        return await this.ingest(
          await this.shaped(acceptance),
          this.peer
            ? createMainHostedPeer(this.target, this.peer, connection.signal)
            : this.client,
        );
      } catch (cause) {
        error = cause;
      } finally {
        connection.abort();
      }
    }
    throw error;
  }

  forward(
    frame: MainHostedProviderFrame,
    maySend?: () => boolean,
  ): Promise<ProviderEventIngestResult> {
    if (isAiCreditsRoutingStatusEventData(frame.data)) {
      this.noteRoute(frame.data);
      frame.onCommitQueued?.();
      return Promise.resolve({ outcome: 'applied' });
    }
    const dropped = droppedFrameKind(
      frame,
      frame === this.acceptance ? this.target.userMessageId : undefined,
    );
    if (dropped !== undefined) return this.drop(frame, dropped);
    if (this.failure) {
      frame.onCommitQueued?.();
      return Promise.reject(this.failure);
    }
    if (this.settled) return this.drop(frame, 'after_end');
    if (!this.claimed) return this.drop(frame, 'before_claim');
    if (!this.promptHandedOff && !goesBeforePrompt(frame))
      return this.drop(frame, 'before_handoff');
    if (this.isEarlierReply(frame)) return this.drop(frame, 'earlier_reply');
    if (
      this.promptHandedOff &&
      !this.acceptance &&
      tookPrompt(frame, this.target.userMessageId)
    )
      this.sayPromptTaken();
    const sent = this.ordered(
      async () => {
        const result = await this.send(frame, maySend).catch(
          (error: unknown) => {
            if (!refusedRestartLine(frame, error)) throw error;
            return this.countDropped(frame, 'host_only');
          },
        );
        if (frameType(frame.data) === 'error') this.errorFrameStored = true;
        return result;
      },
      frame.mutationId,
      frame !== this.acceptance,
    );
    frame.onCommitQueued?.();
    return sent;
  }

  planReviewWrite<T>(
    mutationId: string,
    isCurrent: () => boolean,
    write: (
      client: InstalledClient,
      input: { readonly turnRunId: string },
    ) => Promise<T>,
  ): Promise<T | undefined> {
    const claimed = this.claimed;
    if (!claimed || this.settled || this.failure)
      return Promise.reject(planTurnReplaced());
    return this.ordered(
      async () => {
        this.throwIfAborted();
        const { turnRunId } = await claimed;
        if (!isCurrent()) return undefined;
        const attempt = (): Promise<T> => write(this.client, { turnRunId });
        return attempt().catch((error: unknown) => {
          if (!isRetryableForwardError(error)) throw error;
          return attempt();
        });
      },
      mutationId,
      false,
    );
  }

  private isEarlierReply(frame: MainHostedProviderFrame): boolean {
    const answered = getAnsweredMessageId(frame.data);
    return (
      answered !== undefined &&
      answered !== this.target.userMessageId &&
      !this.acceptance &&
      !this.requests.has(answered) &&
      !this.inputs.steered.has(answered) &&
      !this.inputs.tookUnknownInput &&
      !goesBeforePrompt(frame)
    );
  }

  private drop(
    frame: MainHostedProviderFrame,
    kind: MainHostedDroppedKind,
  ): Promise<ProviderEventIngestResult> {
    const answer = this.countDropped(frame, kind);
    frame.onCommitQueued?.();
    return Promise.resolve(answer);
  }

  private countDropped(
    frame: MainHostedProviderFrame,
    kind: MainHostedDroppedKind,
  ): ProviderEventIngestResult {
    this.dropped.set(kind, (this.dropped.get(kind) ?? 0) + 1);
    const type = frameType(frame.data) ?? 'untyped';
    if (!DAEMON_WRITTEN_TYPES.has(type) && !this.lostTypes.has(type)) {
      this.lostTypes.add(type);
      const name = /^[\w.]{1,64}$/.test(type) ? type : 'unknown';
      logMainProcessWarn(
        `[chat] A main-hosted turn's ${name} record was not saved: ${kind}.`,
      );
    }
    return { outcome: 'not-applied' };
  }

  saveOrgMemory(
    data: OrgMemoryUsedEventData,
  ): Promise<MainHostedOrgMemorySave> {
    const { projectId, worktreeId, chatId, userMessageId } = this.target;
    if (data.localChatId !== chatId || data.localMessageId !== userMessageId)
      return Promise.resolve({ outcome: 'not-applied' });
    const { organizationExternalId, searchId, facts } = data;
    if (!organizationExternalId)
      return Promise.resolve(
        this.orgMemoryRefused('core.chat.turn.orgMemory.orgNotAllowed'),
      );
    const params: MainHostedOrgMemoryParams = {
      projectId,
      worktreeId,
      chatId,
      userMessageId,
      organizationExternalId,
      ...(searchId === undefined ? {} : { searchId }),
      facts,
    };
    const save = async (): Promise<MainHostedOrgMemorySave> => {
      this.throwIfAborted();
      if (!this.claimed) throw mainHostedUnserved('core.chat.turn.launch');
      await this.claimed;
      const attempt = async (): Promise<MainHostedOrgMemorySave> => {
        if (!this.client.recordOrgMemory) throw mainHostedUnserved(ORG_MEMORY);
        const { outcome } = await this.client.recordOrgMemory(params);
        return outcome === 'applied' || outcome === 'duplicate'
          ? { outcome: 'applied' }
          : { outcome: 'not-applied' };
      };
      try {
        return await attempt().catch((error: unknown) => {
          if (!isRetryableForwardError(error)) throw error;
          return attempt();
        });
      } catch (error) {
        const refusal = orgMemoryRefusal(error);
        if (!refusal) throw error;
        return this.orgMemoryRefused(refusal);
      }
    };
    const saved = save();
    const done = saved.then(
      () => undefined,
      () => undefined,
    );
    this.saving = Promise.all([this.saving, done]).then(() => undefined);
    return saved;
  }

  withOwedHistory<T>(
    work: (
      client: MainHostedOwedHistoryClient,
      turnRunId: string,
    ) => Promise<T>,
  ): Promise<T> {
    const operation = 'core.chat.turn.owedHistory';
    const { owedHistory } = this.client;
    if (!owedHistory || this.settled)
      return Promise.reject(mainHostedUnserved(operation));
    const call = async (): Promise<T> => {
      const { turnRunId } = await this.claimedRun();
      return work(owedHistory, turnRunId);
    };
    return this.ordered(
      () =>
        call().catch((error: unknown) => {
          if (!isRetryableForwardError(error)) throw error;
          return call();
        }),
      operation,
      false,
    );
  }

  private orgMemoryRefused(
    refusal: MainHostedOrgMemoryRefusal,
  ): MainHostedOrgMemorySave {
    logMainProcessWarn(
      `[org-memory] The daemon did not record a disclosure: ${refusal}`,
    );
    return { outcome: 'not-applied', refusal };
  }

  private ordered<T>(
    work: () => Promise<T>,
    mutationId: string,
    fatal: boolean,
  ): Promise<T> {
    const chat = chatKey(this.target);
    const previous = tails.get(chat) ?? Promise.resolve();
    const sent = previous.then(work).catch((error: unknown) => {
      if (!fatal) throw error;
      throw this.abort(mutationId, error);
    });
    const done = sent.catch(() => undefined);
    tails.set(chat, done);
    void done.then(() => {
      if (tails.get(chat) === done) tails.delete(chat);
    });
    return sent;
  }

  terminalChange(params: TerminalParams): Promise<boolean> {
    const rollback = params.input.action === 'restore' && !this.claimed;
    if (this.settled && !rollback) return Promise.resolve(false);
    const claimed = this.claimed;
    return this.ordered(
      async () => {
        if (!rollback) this.throwIfAborted();
        const run = await claimed;
        return sendTerminalChange(
          this.client,
          run ? { ...params, turnRunId: run.turnRunId } : params,
        );
      },
      params.mutationId,
      !!claimed,
    );
  }

  private announceStart(startedAt: string): void {
    const { projectId, worktreeId, chatId, userMessageId } = this.target;
    const key = turnKey(this.target, userMessageId);
    if (announcedStarts.has(key) || startsBeingTold.has(key)) return;
    startsBeingTold.add(key);
    const tell = async (): Promise<void> => {
      const { notifyCanonicalChatStarted } =
        await import('../services/active-chat-input');
      const told = await notifyCanonicalChatStarted(
        { projectId, worktreeId, chatId },
        userMessageId,
        startedAt,
      );
      if (!told) throw new Error('The chat could not be read.');
      remember(announcedStarts, key, MAX_ANNOUNCED_STARTS);
    };
    void (async (): Promise<void> => {
      for (const delay of START_NOTICE_RETRY.delaysMs) {
        try {
          return await tell();
        } catch {
          await later(delay);
        }
      }
      await tell();
    })()
      .catch((error: unknown) =>
        logMainProcessWarn(
          "[chat] The watchers were not told of a main-hosted chat's start.",
          error,
        ),
      )
      .finally(() => startsBeingTold.delete(key));
  }

  private async shaped(
    frame: MainHostedProviderFrame,
  ): Promise<MainHostedProviderFrame & { readonly turnRunId: string }> {
    if (!this.claimed) throw mainHostedUnserved('core.chat.turn.launch');
    const { turnRunId } = await this.claimed;
    return {
      ...frameWithoutHostFields(frame),
      turnRunId,
      turnUserMessageId: frame.turnUserMessageId ?? this.target.userMessageId,
    };
  }

  private async ingest(
    frame: MainHostedProviderFrame & { readonly turnRunId: string },
    client: Pick<InstalledClient, 'ingest'>,
  ): Promise<ProviderEventIngestResult> {
    const answer = await client.ingest(this.target, frame, {
      idempotencyKey: frame.mutationId,
    });
    if (
      answer.outcome === 'applied' &&
      this.promptHandedOff &&
      !this.acceptance &&
      isAgentReply(frame.data)
    )
      this.noteInstructionsDelivered();
    if (answer.newChatStartedAt !== undefined)
      this.announceStart(answer.newChatStartedAt);
    return answer.pickup === undefined
      ? { outcome: answer.outcome }
      : { outcome: answer.outcome, pickup: answer.pickup };
  }

  private async send(
    frame: MainHostedProviderFrame,
    maySend?: () => boolean,
  ): Promise<ProviderEventIngestResult> {
    this.throwIfAborted();
    if (!this.claimed) throw mainHostedUnserved('core.chat.turn.launch');
    if (frameType(frame.data) === REPLY_PATCH_TYPE && !peerMaySend(frame))
      throw mainHostedUnserved(OPERATION);
    const shaped = await this.shaped(frame);
    if (maySend?.() === false) return { outcome: 'not-applied' };
    const attempt = async (): Promise<ProviderEventIngestResult> => {
      const client = this.client;
      if (
        isRecord(shaped.data) &&
        shaped.data.type === 'canopy_input_delivery'
      ) {
        if (!client.observeInputDelivery) {
          this.dropped.set(
            'input_delivery',
            (this.dropped.get('input_delivery') ?? 0) + 1,
          );
          return { outcome: 'not-applied' };
        }
        return observeMainHostedInput(
          client.observeInputDelivery.bind(client),
          this.target,
          shaped.turnRunId,
          shaped,
        );
      }
      return this.ingest(shaped, client);
    };
    let failure: unknown;
    try {
      return await attempt();
    } catch (error) {
      if (!isRetryableForwardError(error)) throw error;
      failure = error;
    }
    let replayed: ProviderEventIngestResult | undefined;
    for (let tries = 2; replayed === undefined; tries += 1) {
      const delayMs = forwardRetryDelay(failure);
      if (delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        this.throwIfAborted();
      }
      try {
        replayed = await attempt();
      } catch (error) {
        if (
          tries >= MAX_FORWARD_TRIES ||
          !isRetryableForwardError(error) ||
          forwardRetryDelay(error) === undefined
        )
          throw error;
        failure = error;
      }
    }
    return replayed.outcome === 'not-applied' &&
      frameType(frame.data) !== 'canopy_input_delivery' &&
      replacedSessionId(frame.data) === undefined
      ? { ...replayed, outcome: 'applied' }
      : replayed;
  }

  private abort(
    mutationId: string,
    error: unknown,
    stopsHarness = true,
    message?: string,
  ): MainHostedForwardAbortedError {
    if (this.failure) return this.failure;
    this.failure = new MainHostedForwardAbortedError(
      mutationId,
      error,
      message,
    );
    const started = !this.replayed || this.runOpened;
    const stop = stopsHarness && started ? this.aborter : undefined;
    this.outputLost = !this.stopAsked && !this.inputs.awaitingStop;
    if (stop) markMainHostedRecreation(this.target);
    this.stopped = Promise.resolve(stop?.(this.failure)).catch(() => undefined);
    void settleAndForgetMainHostedTurn(this, 'failed').catch(() => undefined);
    return this.failure;
  }

  private outputLost = false;

  get lostItsOutput(): boolean {
    return this.outputLost;
  }

  get harnessStopped(): Promise<void> | undefined {
    return this.stopped;
  }

  letResumeGoAgain(): void {
    this.mayGoAgain = true;
  }

  markPromptNotHandedOver(): void {
    this.notHandedOver = true;
  }

  stopFromWindow(
    runningOnly: boolean,
    withdrawWaiting: boolean,
    stopHarness: () => Promise<void>,
    press?: string,
  ): Promise<void> {
    if (press) this.press = press;
    if (!runningOnly && this.endAsked) this.stopEndRead();
    if (!this.stopResult) {
      const retry = this.stopRequested;
      if (!runningOnly) {
        this.stopRequested = true;
        this.withdrawWaiting = withdrawWaiting;
      }
      const key = turnKey(this.target, this.target.userMessageId);
      if (!this.isWake) {
        remember(stoppedPrompts, key, MAX_UNSENT_PROMPTS);
        withdrawnPrompts.delete(key);
      }
      const stop = async (): Promise<void> => {
        if (!this.left && !this.claimed && !runningOnly) {
          this.preparation.abort();
          this.stopConfirmed = true;
          this.releaseUnopened();
        } else if (
          runningOnly ||
          (retry && this.settled && !this.inputs.awaitingStop)
        ) {
          this.stopConfirmed =
            (await this.askStop(runningOnly, withdrawWaiting)) === true;
        } else if (this.sent && (!this.settled || this.inputs.awaitingStop)) {
          await this.inputs.stopFromWindow(stopHarness);
        } else {
          const alreadyClosed = this.lifetime.signal.aborted;
          if (!this.endAsked) this.limitEndRead();
          const ended = this.settle('cancelled');
          this.preparation.abort();
          await ended;
          if (alreadyClosed && !this.stopConfirmed)
            this.stopConfirmed =
              (await this.askStop(false, this.withdrawWaiting)) === true;
        }
        if (!this.stopConfirmed && !this.completed)
          throw new MainHostedStopUnconfirmedError(false);
        if (stopRetries.get(key)?.confirm === this.client.confirmStop)
          forgetStopRetry(key);
      };
      this.stopResult = stop().catch((error: unknown) => {
        this.stopResult = undefined;
        throw error;
      });
    }
    return answerStopInTime(this.stopResult, () => this.inputs.harnessStopped);
  }

  private stopBeforePrompt(): Promise<boolean> | undefined {
    if (this.sent || !this.isClaimed) return undefined;
    this.stopRequested = true;
    remember(
      stoppedPrompts,
      turnKey(this.target, this.target.userMessageId),
      MAX_UNSENT_PROMPTS,
    );
    const ended = this.settle('cancelled');
    this.preparation.abort();
    return ended.then(() => this.stopConfirmed);
  }

  private get lostItsSession(): boolean {
    return (
      this.handOver === 'dropped' &&
      !this.sent &&
      !this.earlierTryMayHaveSent &&
      !this.stopRequested &&
      !this.byPerson &&
      !this.stoppedOffer
    );
  }

  private tellRetriesOfEnd(outcome: MainHostedTurnOutcome): void {
    if (this.settled || !this.sent || !this.answersMessage) return;
    mainHostedRetries()?.turnEnded(
      this.target,
      this.stopRequested && outcome !== 'completed' ? 'cancelled' : outcome,
    );
  }

  settle(outcome: MainHostedTurnOutcome): Promise<void> {
    if (this.isClaimed) keepBackgroundInputs(this);
    this.client.endClaimWait?.();
    this.noteEnded();
    this.tellRetriesOfEnd(outcome);
    this.settled ??= (async (): Promise<void> => {
      const neverHandedOver = this.sent
        ? this.wentToGoneSession && this.prompt === 'held'
        : this.handOver === 'pending' ||
          (this.notHandedOver &&
            this.handOver !== 'started' &&
            this.handOver !== 'dropped');
      const dropped = this.handOver === 'dropped' && !this.sent;
      const mayTakeBack = this.lostItsSession && outcome !== 'completed';
      this.inputs.quiesce();
      if (this.target.remoteBridge && !this.opened && !this.claimSent) {
        this.endOutcome = 'withdrawn';
        return;
      }
      if (!this.claimed) await this.opened?.catch(() => undefined);
      const key = turnKey(this.target, this.target.userMessageId);
      const turnRunId = this.claimed
        ? await this.claimed.then(
            ({ turnRunId: id }) => id,
            () => undefined,
          )
        : undefined;
      const lostClaim =
        turnRunId === undefined ? this.client.unansweredClaim?.() : undefined;
      const unconfirmed =
        this.offer || this.waitsInQueue || this.takenOut
          ? undefined
          : (lostClaim ??
            (turnRunId === undefined &&
            !this.provedUnsent &&
            (this.promptStored || this.promptHeldBack)
              ? this.client.withdrawalProbe?.()
              : undefined));
      const how: UnsentPrompt = {
        claimed: this.claimed !== undefined,
        stopped: outcome === 'cancelled' || this.stopRequested,
        ...(this.press !== undefined && { pressed: true as const }),
      };
      const maybeSent =
        this.promptMayHaveLeft ||
        (this.earlierTryMayHaveSent && !this.provedUnsent);
      let unsent: 'in_chat' | 'dropped' | undefined;
      const noteUnsent = (): void => {
        if (unsent === 'in_chat')
          rememberUnsent(key, maybeSent ? { ...how, maybeSent: true } : how);
        else if (unsent) remember(droppedPrompts, key, MAX_UNSENT_PROMPTS);
      };
      if (!this.sent && outcome !== 'completed') {
        if (unconfirmed) {
          unconfirmedPrompts.set(key, {
            ...unconfirmed,
            startNow: unconfirmed.startNow && outcome !== 'cancelled',
            retryUsageResume:
              this.usageResume &&
              this.unclaimedReplay &&
              !this.queued &&
              !this.claimSent &&
              !how.stopped,
          });
          const oldest = unconfirmedPrompts.keys().next().value;
          if (
            unconfirmedPrompts.size > MAX_UNSENT_PROMPTS &&
            oldest !== undefined
          )
            unconfirmedPrompts.delete(oldest);
        } else if (this.offer) {
          if (turnRunId !== undefined) unsent = 'in_chat';
        } else if (this.promptStored) unsent = 'in_chat';
        else if (this.promptHeldBack && !this.target.remoteBridge)
          unsent = 'dropped';
      }
      if (turnRunId !== undefined) noteUnsent();
      await tails.get(chatKey(this.target));
      if (this.saving) await this.saving;
      const unclaimed: MainHostedTurnOutcome =
        this.stopRequested || outcome === 'cancelled'
          ? 'cancelled'
          : 'withdrawn';
      const takenBack = mayTakeBack && this.lostItsSession;
      const stoppedSince = mayTakeBack && !takenBack;
      const withdrawn = takenBack && !(this.offer && outcome === 'failed');
      const end = {
        ...(turnRunId === undefined &&
          this.withdrawWaiting && { withdrawWaiting: true as const }),
        ...(turnRunId !== undefined ? { turnRunId } : {}),
        outcome:
          turnRunId === undefined
            ? unclaimed
            : this.stopRequested && outcome !== 'completed'
              ? ('cancelled' as const)
              : this.failure
                ? ('failed' as const)
                : withdrawn
                  ? ('withdrawn' as const)
                  : stoppedSince
                    ? ('cancelled' as const)
                    : outcome,
        ...(turnRunId !== undefined &&
          neverHandedOver &&
          (this.earlierTryMayHaveSent
            ? { turnHandedNothingOver: true as const }
            : { promptNotHandedOver: true as const })),
        ...(turnRunId !== undefined &&
          takenBack && { promptNotHandedOver: true as const }),
        ...(turnRunId !== undefined &&
          dropped &&
          !takenBack && { turnHandedNothingOver: true as const }),
      };
      const meta = {
        idempotencyKey: `chat-turn:${this.target.chatId}:${this.origin?.turnRunId ?? this.target.userMessageId}:${turnRunId === undefined ? 'withdraw' : 'settle'}`,
      };
      this.answerUnrun =
        turnRunId !== undefined &&
        ((neverHandedOver && !this.earlierTryMayHaveSent) || takenBack) &&
        end.outcome !== 'cancelled' &&
        (this.offer !== undefined ||
          this.requests.get(this.target.userMessageId)?.asyncQuestionId !==
            undefined);
      const attempt = (): ReturnType<InstalledClient['settle']> =>
        this.client.settle(this.target, end, meta);
      const endBy = Date.now() + MAX_END_WAIT_MS;
      const settleEnd = async (
        retried: boolean,
      ): ReturnType<InstalledClient['settle']> => {
        try {
          return await attempt();
        } catch (error) {
          if (turnRunId !== undefined && isScopeDeleting(error))
            this.owedEnd = async (): Promise<void> => {
              await later(END_RESEND.minMs);
              const taken = await sendWhileLeased(
                this.client,
                () => {
                  this.lifetime.signal.throwIfAborted();
                  const again = turns.get(this.key);
                  return again === undefined || again === this
                    ? attempt()
                    : Promise.reject(MESSAGE_RUNS_AGAIN);
                },
                END_RESEND,
                (refusal) =>
                  refusal === MESSAGE_RUNS_AGAIN || isScopeDeleting(refusal),
              );
              if (!taken) return;
              if (this.sent && taken.disposition !== 'not_found')
                sentPrompts.delete(key);
              this.endOutcome = end.outcome;
              if (end.outcome !== 'cancelled' || taken.disposition !== 'ended')
                return;
              this.stopConfirmed = true;
              if (stopRetries.get(key)?.confirm === this.client.confirmStop)
                forgetStopRetry(key);
            };
          if (!isRetryableForwardError(error)) throw error;
          if (retried) {
            const delayMs =
              turnRunId === undefined ? undefined : forwardRetryDelay(error);
            if (delayMs === undefined || Date.now() + delayMs >= endBy)
              throw error;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, delayMs).unref?.();
            });
          }
          return settleEnd(true);
        }
      };
      const ended = settleEnd(false);
      if (turnRunId !== undefined) {
        this.endAsked = true;
        if (this.endReadOver)
          this.endReadTimer = setTimeout(
            () => this.stopEndRead(),
            STOP_AFTER_END_MS,
          );
      }
      const { disposition, waits, held, unsure, told } = await ended.catch(
        (error: unknown) => {
          if (!isMainHostedSendUnsettled(error)) noteUnsent();
          throw error;
        },
      );
      if (told) this.toldBefore = true;
      if (waits || told || this.waitsInQueue) unconfirmedPrompts.delete(key);
      if (waits || unsure || this.waitsInQueue) {
        unsentPrompts.delete(key);
        droppedPrompts.delete(key);
      } else noteUnsent();
      const stoppedHere =
        waits === true ||
        held === true ||
        this.waitsInQueue ||
        this.takenOut ||
        (this.offer !== undefined && turnRunId === undefined);
      this.stopConfirmed =
        end.outcome === 'cancelled' && (disposition === 'ended' || stoppedHere);
      this.completed =
        this.sent && end.outcome === 'completed' && disposition !== 'not_found';
      if (this.stopRequested && !this.sent && end.outcome !== 'cancelled')
        this.stopConfirmed =
          stoppedHere ||
          (await this.askStop(false, this.withdrawWaiting)) === true;
      if (
        unconfirmed &&
        !waits &&
        !held &&
        (disposition === 'ended' || this.stopConfirmed)
      ) {
        unconfirmedPrompts.delete(key);
        const inQueue =
          this.queued && this.client.withdrawalProbe?.()?.opened !== true;
        if (this.promptHeldBack || inQueue) {
          if (inQueue || !this.target.remoteBridge)
            remember(droppedPrompts, key, MAX_UNSENT_PROMPTS);
        } else rememberUnsent(key, how);
      }
      if (
        turnRunId === undefined &&
        disposition === 'ended' &&
        unsentPrompts.get(key)?.maybeSent
      )
        rememberUnsent(key, how);
      if (this.sent && disposition !== 'not_found') sentPrompts.delete(key);
      if (
        !this.sent &&
        outcome !== 'cancelled' &&
        !this.stopRequested &&
        disposition === 'ended' &&
        (turnRunId === undefined
          ? !lostClaim || lostClaim.startNow
          : this.usageResume &&
            this.mayGoAgain &&
            neverHandedOver &&
            !this.earlierTryMayHaveSent)
      )
        remember(withdrawnPrompts, key, MAX_UNSENT_PROMPTS);
      this.endOutcome = end.outcome;
    })().finally(() => {
      clearTimeout(this.endReadTimer);
      this.unwatchConnection();
      this.inputs.release();
      const { confirmStop, finishCleanup } = this.client;
      if (
        confirmStop &&
        !this.stopConfirmed &&
        !this.completed &&
        (this.stopRequested || this.client.unansweredClaim?.())
      ) {
        const key = turnKey(this.target, this.target.userMessageId);
        stopRetries.set(key, {
          chat: chatKey(this.target),
          press: this.press,
          confirm: confirmStop,
        });
        const oldest = stopRetries.keys().next().value;
        if (oldest !== undefined && stopRetries.size > MAX_UNSENT_PROMPTS)
          forgetStopRetry(oldest);
      }
      const lifetime = this.lifetime;
      const release = (): void => {
        this.noteCleanedUp();
        if (this.pendingReplies.size === 0) lifetime.abort();
        else
          void Promise.allSettled(this.pendingReplies).then(() =>
            lifetime.abort(),
          );
      };
      const { owedEnd } = this;
      if (owedEnd) {
        cleaning.set(lifetime, turnKey(this.target, this.target.userMessageId));
        void owedEnd().finally(() => {
          cleaning.delete(lifetime);
          release();
        });
      } else if (!finishCleanup || this.sent) release();
      else {
        cleaning.set(lifetime, turnKey(this.target, this.target.userMessageId));
        finishCleanup(() => {
          cleaning.delete(lifetime);
          release();
        });
      }
    });
    return this.settled;
  }

  private withoutClaimedInstructions({
    kind,
    remoteBridge,
    request,
  }: MainHostedInputDelivery): ChatSendMessageRequest {
    if (
      kind !== 'steer' ||
      (remoteBridge && pairedSendsWait()) ||
      !this.promptHandedOff ||
      this.acceptanceTaken ||
      this.claimedInstructions.size === 0
    )
      return request;
    const left = request.pendingSystemInstructions?.filter(
      ({ id }) => !this.claimedInstructions.has(id),
    );
    if (left?.length) return { ...request, pendingSystemInstructions: left };
    return {
      ...request,
      pendingSystemInstructions: remoteBridge
        ? undefined
        : [{ id: 'none-beside-the-running-turn', text: '' }],
    };
  }

  deliverInput(
    input: MainHostedInputDelivery,
  ): Promise<boolean | 'turn_ended'> {
    const { remoteBridge, request } = input;
    return remoteBridge && pairedSendsWait()
      ? runPairedChatSend(request, () => this.deliver(input))
      : this.deliver(input);
  }

  private async deliver(
    input: MainHostedInputDelivery,
  ): Promise<boolean | 'turn_ended'> {
    const missed = deviceSteerMissed(input.request);
    const assertDeliverable = (): void => {
      if (missed && !this.isClaimed) throw missed;
    };
    assertDeliverable();
    const settlement = (): Promise<void> | undefined => this.settled;
    if (!this.claimed || settlement()) return false;
    if (input.kind === 'steer' && !this.client.observeInputDelivery)
      return false;
    if (input.remoteBridge || input.request.remoteInput)
      this.inputs.remote.add(input.request.userMessageId);
    if (input.localComposer?.billing?.displayed === 'subscription')
      this.inputs.shownSubscription.add(input.request.userMessageId);
    const { request } = input;
    if (unconfirmedPrompts.has(turnKey(request, request.userMessageId)))
      await reconcileMainHostedPrompt({
        ...request,
        remoteBridge: input.remoteBridge,
      });
    if (isMainHostedPromptSent(request)) return true;
    const blocked = unsentMainHostedPrompt(request);
    if (blocked) throw blocked;
    if (input.kind === 'steer' && input.remoteBridge)
      this.remotelySteered = true;
    this.requests.set(input.request.userMessageId, input.request);
    const { turnRunId } = await this.claimed;
    const { projectId, worktreeId, chatId, userMessageId } = this.target;
    const reply = this.client.deliverInput(
      {
        projectId,
        worktreeId,
        chatId,
        userMessageId,
        ...(input.remoteBridge && { remoteBridge: input.remoteBridge }),
      },
      {
        ...input,
        request: this.withoutClaimedInstructions(input),
        turnRunId,
        ...(this.followUps.has(request.userMessageId) && { taken: true }),
        ...(missed && { assertDeliverable }),
      },
      {
        idempotencyKey: `chat-input:${this.target.chatId}:${input.request.userMessageId}:${input.kind}`,
      },
    );
    const localQueue = input.kind === 'queue_pickup' && !input.remoteBridge;
    if (localQueue) this.pendingReplies.add(reply);
    const answer = await reply.finally(() => this.pendingReplies.delete(reply));
    if (localQueue && answer.outcome === 'turn_ended') {
      await settlement();
      return 'turn_ended';
    }
    if (answer.outcome !== 'accepted') return false;
    if (input.remoteBridge)
      noteKey(queuedPaired, turnKey(this.target, input.request.userMessageId));
    this.followUps.add(input.request.userMessageId);
    return true;
  }

  private get retriesRemoteInput(): boolean {
    const last = remoteTurns.get(chatKey(this.target));
    return this.clearsMark
      ? this.markedBefore || last !== undefined
      : this.carriesOn && last === 'lost';
  }

  private async readMarkBefore(): Promise<void> {
    const { readTurnOrigin } =
      await import('../remote-control/host/remote-turn');
    this.markedBefore = (await readTurnOrigin(this.target)) !== 'local';
  }

  leaveRemoteMark(): void {
    if (this.answerUnrun) return;
    if (!this.claimed && !(this.clearsMark && this.mayBeStored)) return;
    const chat = chatKey(this.target);
    const lost =
      this.clearsMark || (this.carriesOn && remoteTurns.get(chat) === 'lost');
    const remote = this.mayHoldRemoteInput;
    remoteTurns.delete(chat);
    if (!remote) return;
    remoteTurns.set(chat, lost ? 'lost' : 'saved');
    const [oldest] = remoteTurns.keys();
    if (remoteTurns.size > MAX_REMOTE_TURNS && oldest !== undefined)
      remoteTurns.delete(oldest);
  }
}

const wakeSaving = (
  turn: MainHostedTurn,
  data: unknown,
): MainHostedTurn | undefined => {
  const named = isRecord(data) ? data.canopy_turn_user_message_id : undefined;
  return typeof named !== 'string' || named === turn.wake?.lateMessage
    ? turn.wake
    : undefined;
};

export function createMainHostedChatEventSink(
  turn: MainHostedTurn,
): (event: MainHostedChatEvent) => Promise<ProviderEventIngestResult> {
  const { chatId, userMessageId } = turn.target;
  return (event) => {
    const wake = wakeSaving(turn, event.data);
    const run = wake?.wakeRunId ?? userMessageId;
    return (wake ?? turn).forward({
      data: event.data,
      source: event.source ?? 'provider',
      mutationId:
        event.sequenceNamespace === undefined
          ? `${chatId}:${run}:provider:${event.sequence}`
          : `${chatId}:${run}:provider:${event.sequenceNamespace}:${event.sequence}`,
      ...(event.providerType ? { providerType: event.providerType } : {}),
      ...(event.turnUserMessageId
        ? { turnUserMessageId: event.turnUserMessageId }
        : {}),
      ...(event.botTurnOpeningMessageId && (!wake || wake.lateMessage)
        ? { botTurnOpeningMessageId: event.botTurnOpeningMessageId }
        : {}),
      ...(event.onCommitQueued ? { onCommitQueued: event.onCommitQueued } : {}),
    });
  };
}

export const turns = new Map<string, MainHostedTurn>();

type TurnInputs = readonly ChatSendMessageRequest[] | undefined;

export const backgroundInputs = new Map<string, TurnInputs>();

export function withBackgroundInputs(
  chat: string,
  inputs: TurnInputs,
): TurnInputs {
  if (!backgroundInputs.has(chat)) return inputs;
  const earlier = backgroundInputs.get(chat);
  return earlier && inputs && [...earlier, ...inputs];
}

function keepBackgroundInputs({ target, inputRequests }: MainHostedTurn): void {
  const { projectId, worktreeId, chatId } = target;
  const chat = chatKey(target);
  let working = true;
  try {
    working =
      chatHasNativeBackgroundWork(projectId, worktreeId, chatId) ||
      chatHasLiveDelegations(projectId, worktreeId, chatId);
  } catch {}
  if (working)
    backgroundInputs.set(chat, withBackgroundInputs(chat, inputRequests));
  else backgroundInputs.delete(chat);
}

export function forgetMainHostedTurn(turn: MainHostedTurn): void {
  if (turn.deferForget()) return;
  turn.noteStoppedUnsent();
  const forget = (): void => {
    const { stopSaving } = turn;
    if (stopSaving) {
      void Promise.allSettled([stopSaving]).then(forget);
      return;
    }
    if (turns.get(turn.key) === turn) {
      turn.leaveRemoteMark();
      turns.delete(turn.key);
    }
    turn.noteForgotten();
    turn.noteDecided();
  };
  const { harnessStopped } = turn;
  if (harnessStopped) void harnessStopped.then(forget);
  else forget();
}

export async function settleAndForgetMainHostedTurn(
  turn: MainHostedTurn,
  outcome: MainHostedTurnOutcome,
): Promise<boolean> {
  try {
    await turn.settle(outcome);
    return turn.endedByStop;
  } finally {
    forgetMainHostedTurn(turn);
  }
}
