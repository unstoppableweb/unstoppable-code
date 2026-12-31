import type { AgentProviderType } from '@canopy/agent-transcript';

export interface ChatRetryTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ChatRetryAccountRouting = 'ai_credits' | 'native' | 'unknown';

export type ChatRetryTurnOutcome =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'interrupted';

export interface ChatRetryNonRetryableFailure {
  readonly kind: 'non_retryable_failure';
  readonly detail?: string;
}

export interface ChatRetryFailurePolicyPort {
  outcome(event: unknown): ChatRetryTurnOutcome | null;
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

export interface ChatRetryHostFactsPort {
  isRetryEligible(target: ChatRetryTarget): boolean;
  accountRouting(target: ChatRetryTarget): ChatRetryAccountRouting;
  isBusy(target: ChatRetryTarget): boolean;
}

export interface ChatRetryPreferencesPort {
  autoRetryTransientErrors(): Promise<boolean>;
}

export interface ChatRetryLatestInput<Prompt> {
  readonly visible: boolean;
  provider(fallback: AgentProviderType): AgentProviderType;
  readonly terminalBacked: boolean;
  readonly mustContinue?: boolean;
  resumePrompt(): Prompt;
}

export interface ChatRetryChatReadsPort<Prompt> {
  latestInput(
    target: ChatRetryTarget,
  ): Promise<ChatRetryLatestInput<Prompt> | null>;
}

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
  readonly delaysMs: readonly number[];
  readonly maxAttempts: number;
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
  noteTurnEvent(
    target: ChatRetryTarget,
    provider: AgentProviderType,
    event: unknown,
  ): ChatRetryNonRetryableFailure | null;
  snapshot(): ChatRetrySnapshotEntry[];
  hasActive(target: ChatRetryTarget): boolean;
  hasWaiting(matches: (target: ChatRetryTarget) => boolean): boolean;
  awaitsOutcomeOf(target: ChatRetryTarget, userMessageId: string): boolean;
  cancelForTurn(target: ChatRetryTarget, userMessageId: string): boolean;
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
