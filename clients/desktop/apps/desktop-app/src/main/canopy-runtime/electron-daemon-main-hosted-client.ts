import type { DaemonHostChatFeature } from './daemon-host-chat-send';
import type {
  CoreChatPlanReview,
  CoreChatPlanReviewOpenResult,
  CoreChatPlanReviewWithdrawResult,
} from '@canopy/protocol/canopy-core';
import type {
  MainHostedClaimProbe,
  createMainHostedPeer,
} from './daemon-chat-main-hosted-peer';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatSendMessageRequest,
  ApprovalMode,
} from '@canopy/desktop-shared/types';
import type { ObserveMainHostedInput } from './daemon-chat-main-hosted-input-route';
import type { MemorySearchFact } from '@canopy/protocol/memory';
import type { MainHostedOwedHistoryClient } from './daemon-chat-owed-history-route';
import type {
  MainHostedTurnOutcome,
  MainHostedTurnTarget,
  MainHostedTurnClaimFields,
  MainHostedProviderFrame,
  MainHostedIngestOutcome,
  MainHostedInputDelivery,
} from './main-hosted-turn-types';
import { isMainHostedSendUnsettled } from './daemon-chat-main-hosted-bridge';

export const TERMINAL = 'core.chat.inputDelivery.terminal';

type TerminalChange =
  | {
      readonly action: 'retain';
      readonly text: string;
      readonly nativeAutomationRunInputId?: string;
      readonly agentSend?: ChatSendMessageRequest;
    }
  | { readonly action: 'claim' }
  | { readonly action: 'restore'; readonly claimMutationId: string }
  | { readonly action: 'cancel'; readonly attemptId: string };

export type MainHostedTerminalInput =
  | ({ inputId?: string; mutationId?: string } & TerminalChange)
  | { action: 'observe'; attemptId: string };

export type TerminalParams = {
  scope: { projectId: string; worktreeId: string };
  chatId: string;
  inputId: string;
  turnRunId?: string;
  mutationId: string;
  input: TerminalChange;
  _meta: { idempotencyKey: string };
};

export const ORG_MEMORY = 'core.chat.turn.orgMemory.record';

const ORG_MEMORY_REFUSALS = [
  'core.chat.turn.orgMemory.notTurnHost',
  'core.chat.turn.orgMemory.turnEnded',
  'core.chat.turn.orgMemory.orgNotAllowed',
  'core.chat.turn.orgMemory.invalidFacts',
  'core.chat.turn.orgMemory.messageNotFound',
  'core.chat.turn.orgMemory.custodyUnavailable',
] as const;

export type MainHostedOrgMemoryRefusal = (typeof ORG_MEMORY_REFUSALS)[number];

export interface MainHostedOrgMemoryParams {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly organizationExternalId: string;
  readonly searchId?: string;
  readonly facts: MemorySearchFact[];
}

export type MainHostedOrgMemorySave =
  | { readonly outcome: 'applied' }
  | {
      readonly outcome: 'not-applied';
      readonly refusal?: MainHostedOrgMemoryRefusal;
    };

export function orgMemoryRefusal(
  error: unknown,
): MainHostedOrgMemoryRefusal | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { code } = error.payload;
  return ORG_MEMORY_REFUSALS.find((refusal) => refusal === code);
}

export interface MainHostedClaim {
  readonly turnRunId: string;
  readonly stricterMode?: ApprovalMode;
}

export interface MainHostedTurnDaemonClient {
  open(
    target: MainHostedTurnTarget,
    request: ChatSendMessageRequest,
    meta: {
      readonly idempotencyKey: string;
      readonly guarded?: true;
      readonly hostFeature?: DaemonHostChatFeature;
      readonly stopped?: true;
    },
  ): Promise<{
    readonly alreadyAccepted: boolean;
    readonly staged?: true;
    readonly queued?: boolean;
    readonly replayed?: true;
    readonly unclaimed?: true;
    readonly notSent?: 'saved' | 'dropped';
    readonly approvalMode?: ApprovalMode;
  }>;
  claim(
    target: MainHostedTurnTarget,
    fields: MainHostedTurnClaimFields,
    meta: { readonly idempotencyKey: string },
  ): Promise<MainHostedClaim>;
  ingest(
    target: MainHostedTurnTarget,
    frame: MainHostedProviderFrame & { readonly turnRunId: string },
    meta: { readonly idempotencyKey: string },
  ): Promise<{
    readonly outcome: MainHostedIngestOutcome;
    readonly pickup?: 'accepted' | 'already-accepted' | 'rejected';
    readonly newChatStartedAt?: string;
  }>;
  promptStart(
    target: MainHostedTurnTarget,
    turn: { readonly turnRunId: string },
    meta: { readonly idempotencyKey: string; readonly deadlineAt: string },
  ): Promise<{ readonly disposition: 'read' | 'skipped' }>;
  settle(
    target: MainHostedTurnTarget,
    turn: {
      readonly turnRunId?: string;
      readonly outcome: MainHostedTurnOutcome;
      readonly withdrawWaiting?: true;
      readonly promptNotHandedOver?: true;
      readonly turnHandedNothingOver?: true;
    },
    meta: { readonly idempotencyKey: string },
  ): Promise<{
    readonly disposition: 'ended' | 'already_settled' | 'not_found';
    readonly waits?: true;
    readonly held?: true;
    readonly unsure?: true;
    readonly told?: true;
  }>;
  readonly observeInputDelivery: ObserveMainHostedInput;
  deliverInput(
    target: MainHostedTurnTarget,
    input: MainHostedInputDelivery & { readonly turnRunId: string },
    meta: { readonly idempotencyKey: string },
  ): Promise<{ readonly outcome: 'accepted' | 'rejected' | 'turn_ended' }>;
  terminalInput(
    params: TerminalParams,
    meta: { readonly idempotencyKey: string },
  ): Promise<{ readonly outcome: 'applied' | 'not-applied' }>;
  openPlanReview(
    target: MainHostedTurnTarget,
    input: { readonly turnRunId: string; readonly review: CoreChatPlanReview },
    meta: { readonly idempotencyKey: string },
  ): Promise<CoreChatPlanReviewOpenResult>;
  withdrawPlanReview(
    target: MainHostedTurnTarget,
    input: { readonly turnRunId: string; readonly withdrawalId: string },
    meta: { readonly idempotencyKey: string },
  ): Promise<CoreChatPlanReviewWithdrawResult>;
  recordOrgMemory(
    params: MainHostedOrgMemoryParams,
  ): Promise<{ readonly outcome: 'applied' | 'duplicate' | 'not-applied' }>;
}

export const OPERATION = 'core.chat.providerEvent.ingest';

export function mainHostedUnserved(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This chat cannot run its tools here yet.',
    details: { reason: 'main_hosted_unserved', operation },
    retry: { kind: 'never' },
  });
}

export function planTurnReplaced(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.ingest.turnNotHeld',
    message: 'The plan turn has been superseded.',
    retry: { kind: 'never' },
  });
}

export const UNSERVED_CLIENT: InstalledClient = {
  open: () => Promise.reject(mainHostedUnserved('core.chat.message.send')),
  claim: () => Promise.reject(mainHostedUnserved('core.chat.turn.launch')),
  ingest: () => Promise.reject(mainHostedUnserved(OPERATION)),
  settle: () =>
    Promise.reject(mainHostedUnserved('core.chat.turn.endInProcess')),
  deliverInput: () =>
    Promise.reject(mainHostedUnserved('core.chat.message.send')),
  terminalInput: () => Promise.reject(mainHostedUnserved(TERMINAL)),
};

type PendingOps =
  | 'observeInputDelivery'
  | 'promptStart'
  | 'recordOrgMemory'
  | 'openPlanReview'
  | 'withdrawPlanReview';
export type InstalledClient = Omit<MainHostedTurnDaemonClient, PendingOps> &
  Partial<Pick<MainHostedTurnDaemonClient, PendingOps>> & {
    readonly owedHistory?: MainHostedOwedHistoryClient;
    unansweredClaim?(): MainHostedClaimProbe | undefined;
    withdrawalProbe?(): MainHostedClaimProbe | undefined;
    confirmStop?(
      this: void,
      runningOnly: boolean,
      withdrawWaiting: boolean,
    ): Promise<boolean>;
    finishCleanup?(this: void, release: () => void): void;
  } & Partial<
    Pick<
      ReturnType<typeof createMainHostedPeer>,
      | 'sendPaired'
      | 'queueHostSend'
      | 'noteStop'
      | 'endClaimWait'
      | 'giveUpOffer'
      | 'lostClaimRun'
      | 'connectionSignal'
      | 'wakeBasis'
      | 'askWake'
    >
  >;

export let installedClient: InstalledClient = UNSERVED_CLIENT;

export function installMainHostedTurnDaemonClient(
  client: InstalledClient | undefined,
): void {
  installedClient = client ?? UNSERVED_CLIENT;
}

export function isRetryableForwardError(error: unknown): boolean {
  if (isMainHostedSendUnsettled(error)) return false;
  if (error instanceof CanopyOutcomeUnknownError) return true;
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable'
  );
}

export const MAX_FORWARD_TRIES = 4;

const MAX_FORWARD_DELAY_MS = 2_000;

export const MAX_END_WAIT_MS = 30_000;

export const MAIN_HOSTED_PROMPT_START_WAIT_MS = 27_000;

export function forwardRetryDelay(error: unknown): number | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { retry } = error.payload;
  return retry.kind === 'same_idempotency_key' && retry.delayMs !== undefined
    ? Math.min(retry.delayMs, MAX_FORWARD_DELAY_MS)
    : undefined;
}

export interface ResendDelays {
  readonly minMs: number;
  readonly maxMs: number;
}

export const END_RESEND: ResendDelays = { minMs: 1_000, maxMs: 10_000 };

export const later = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export async function sendWhileLeased<T>(
  client: Pick<InstalledClient, 'connectionSignal'>,
  once: () => Promise<T>,
  { minMs, maxMs }: ResendDelays,
  passes: (error: unknown) => boolean = () => false,
): Promise<T | undefined> {
  let delay = minMs;
  for (;;) {
    if (client.connectionSignal) {
      const lease = client.connectionSignal();
      if (!lease || lease.aborted) return undefined;
    }
    try {
      return await once();
    } catch (error) {
      if (!isRetryableForwardError(error) && !passes(error)) return undefined;
      await later(Math.min(forwardRetryDelay(error) ?? delay, maxMs));
      delay = Math.min(delay * 2, maxMs);
    }
  }
}

export async function sendTerminalChange(
  client: InstalledClient,
  params: TerminalParams,
): Promise<boolean> {
  const attempt = (): ReturnType<MainHostedTurnDaemonClient['terminalInput']> =>
    client.terminalInput(params, params._meta);
  const answer = await attempt().catch((error: unknown) => {
    if (!isRetryableForwardError(error)) throw error;
    return attempt();
  });
  if (params.input.action === 'claim' && answer.outcome !== 'applied')
    throw mainHostedUnserved(TERMINAL);
  return answer.outcome === 'applied';
}
