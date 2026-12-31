import type { AgentProviderType } from '@canopy/agent-transcript';

/**
 * The chat transient-retry scheduler's boundary (CAN-7735, CAN-6995 S4r): the
 * host ports a core-plane scheduler reads and writes through. Nothing here
 * imports a host. Electron main supplies the ports today; the daemon's chat
 * host supplies them at S6. Retry entries stay in memory (CAN-6995 Q4).
 */

export interface ChatRetryTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** Who pays for the chat's turns. `unknown` is never evidence of `native`. */
export type ChatRetryAccountRouting = 'ai_credits' | 'native' | 'unknown';

/** A terminal outcome a turn event reports; `null` for a nonterminal event. */
export type ChatRetryTurnOutcome =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'interrupted';

export interface ChatRetryNonRetryableFailure {
  readonly kind: 'non_retryable_failure';
  readonly detail?: string;
}

/**
 * What the host's failure policy decides about one attempt's events. The
 * policy reads the chat's account routing itself, through the same host
 * facts the session owns.
 */
export interface ChatRetryFailurePolicyPort {
  outcome(event: unknown): ChatRetryTurnOutcome | null;
  /** The user message a turn event belongs to, when it names one. */
  turnUserMessageId(event: unknown): string | null;
  isAgentActivity(event: unknown): boolean;
  isTransient(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    events: readonly unknown[],
  ): boolean;
  attention(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    events: readonly unknown[],
  ): ChatRetryNonRetryableFailure | null;
}

/**
 * Facts the live session owns today. S2 moves live-session control to the
 * worker and implements this same port there.
 */
export interface ChatRetryHostFactsPort {
  /** The chat is one automatic retry may run for at all. */
  isRetryEligible(target: ChatRetryTarget): boolean;
  accountRouting(target: ChatRetryTarget): ChatRetryAccountRouting;
  /** A turn is running or messages are queued for the chat. */
  isBusy(target: ChatRetryTarget): boolean;
}

export interface ChatRetryPreferencesPort {
  autoRetryTransientErrors(): Promise<boolean>;
}

/** The chat's latest input as canonical chat state holds it. */
export interface ChatRetryLatestInput<Prompt> {
  readonly visible: boolean;
  /** The provider the input dispatches to, or `fallback` when it names none. */
  provider(fallback: AgentProviderType): AgentProviderType;
  /** The provider runs in a terminal-backed interface, which never retries. */
  readonly terminalBacked: boolean;
  resumePrompt(): Prompt;
}

export interface ChatRetryChatReadsPort<Prompt> {
  latestInput(
    target: ChatRetryTarget,
  ): Promise<ChatRetryLatestInput<Prompt> | null>;
}

/**
 * Re-enters the chat's canonical send. `userMessageId` keys the durable send
 * receipt, so a send whose reply is lost replays instead of running twice.
 * `shouldContinue` turns false once the attempt is superseded.
 */
export interface ChatRetrySendPort<Prompt> {
  send(
    target: ChatRetryTarget,
    prompt: Prompt,
    userMessageId: string,
    shouldContinue: () => boolean,
  ): Promise<void>;
}

export interface ChatRetryState {
  readonly provider: AgentProviderType;
  readonly active: boolean;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
  readonly exhausted: boolean;
}

export interface ChatRetryStatePort {
  emit(target: ChatRetryTarget, state: ChatRetryState): void;
}

/** Cancels a timer that `setTimer` armed. */
export type ChatRetryTimerCancel = () => void;

export interface ChatRetryClockPort {
  now(): number;
  setTimer(run: () => void, delayMs: number): ChatRetryTimerCancel;
}

export interface ChatRetrySchedulerPorts<Prompt> {
  readonly preferences: ChatRetryPreferencesPort;
  readonly hostFacts: ChatRetryHostFactsPort;
  readonly chatReads: ChatRetryChatReadsPort<Prompt>;
  readonly send: ChatRetrySendPort<Prompt>;
  readonly state: ChatRetryStatePort;
  readonly failurePolicy: ChatRetryFailurePolicyPort;
  readonly clock: ChatRetryClockPort;
  newUserMessageId(): string;
}

export interface ChatRetrySchedulerPolicy<Prompt> {
  /** Delay before attempt n is `delaysMs[n - 1]`. */
  readonly delaysMs: readonly number[];
  readonly maxAttempts: number;
  /** Sent once an attempt shows agent activity, instead of the original input. */
  readonly continuePrompt: Prompt;
}

export type ChatRetryActivityListener = (
  target: ChatRetryTarget,
  active: boolean,
  retryUserMessageId?: string,
) => void;

export interface ChatRetrySnapshotEntry extends ChatRetryTarget {
  readonly state: ChatRetryState;
}

export interface ChatTransientRetryScheduler {
  /** Every event of a chat's turn, in order; answers attention for a failure no retry covers. */
  noteTurnEvent(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    event: unknown,
  ): ChatRetryNonRetryableFailure | null;
  snapshot(): ChatRetrySnapshotEntry[];
  hasActive(target: ChatRetryTarget): boolean;
  /** Whether `userMessageId` is the input the chat's retry sent and awaits. */
  awaitsOutcomeOf(target: ChatRetryTarget, userMessageId: string): boolean;
  /**
   * Ends the chat's retry. Answers whether `userMessageId` named the retry's
   * own dispatched input, so the caller knows a stop ended that attempt.
   */
  cancel(
    target: ChatRetryTarget & { readonly userMessageId?: string },
    reason: string,
  ): boolean;
  cancelMatching(
    matches: (target: ChatRetryTarget) => boolean,
    reason: string,
  ): void;
  subscribeActivity(listener: ChatRetryActivityListener): () => void;
  dispose(): void;
}

export type CreateChatTransientRetryScheduler = <Prompt>(
  ports: ChatRetrySchedulerPorts<Prompt>,
  policy: ChatRetrySchedulerPolicy<Prompt>,
) => ChatTransientRetryScheduler;
