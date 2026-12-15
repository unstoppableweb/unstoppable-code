import type { RuntimeState } from '@canopy/agent-transcript/chat-state/project-discovery';
import type {
  ChatActivePlanContext,
  ChatQueueTarget,
  ChatRuntimeState,
  ChatSendAdmittedApproval,
  ChatSendMessageRequest,
  PendingSystemInstruction,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatTurnState } from '@canopy/agent-transcript/turn';
import type {
  ChatAttachmentPromptContext,
  FileReference,
} from '@canopy/agent-transcript/types';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ProjectOwnerContext } from '@canopy/protocol/preferences';
import type {
  ChatTurnPhase,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatInputDeliveryFailure } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { turnEdgesPortState } from './port-state';

// from apps/desktop-app/src/main/agent-messaging/sender-context.ts:AgentSenderRuntimeSource
export interface AgentSenderRuntimeSource {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from apps/desktop-app/src/main/agents/ai-credits-routing.ts:AiCreditsRoutingContext
export interface AiCreditsRoutingContext {
  /** Canopy secret key (`csk_…`) used as the gateway bearer token. */
  cskToken: string;
  /** Stable, non-secret identity of the account that owns the token. */
  accountIdentity: string;
  /** Resolved cloud account email, when known. */
  email: string | null;
  /** True iff the account currently has a usable AI-credit balance. */
  creditsEligible: boolean;
  /** False when the availability loader returned fallback defaults. */
  creditsEligibilityKnown: boolean;
  /** Cloud base URL the proxy routes are appended to. */
  cloudBaseUrl: string;
  /**
   * True iff the token is a guest device credential. The proxy limits a guest
   * to the guest model allowlist, so the Claude route pins its side models.
   */
  guestPrincipal: boolean;
}

// from packages/desktop-shared/src/types.ts:AiCreditsScopeRequest
export type AiCreditsScopeRequest =
  | { kind: 'navigation' }
  | {
      kind: 'work';
      projectId: string;
      worktreeId?: string;
      chatId?: string;
    };

// from apps/desktop-app/src/main/project-discovery/owner-policy.ts:AuthorizedProject (fields read by moved code only)
export interface AuthorizedProjectFields {
  readonly owner: ProjectOwnerContext;
  readonly incarnation: string;
}

// from apps/desktop-app/src/main/model-routing/apply-error.ts:AutoModelRoutingApplyError (instance shape; never constructed by moved code)
export interface AutoModelRoutingApplyError extends Error {
  readonly code: 'auto_model_routing_apply_failed';
  readonly retryable: true;
  readonly cause?: unknown;
}

// from apps/desktop-app/src/main/model-routing/in-progress-error.ts:AutoModelRoutingInProgressError (instance shape; never constructed by moved code)
export interface AutoModelRoutingInProgressError extends Error {
  readonly retryAfterMs: number;
  readonly cause?: unknown;
}

// from apps/desktop-app/src/main/lib/chat-submitted-message.ts:BuildSubmittedMessageTextOptions
export interface BuildSubmittedMessageTextOptions {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  attachmentBaseDir?: string;
  /**
   * Working directory the agent will run in. When provided, file references
   * inside this directory are rewritten as paths relative to it; references
   * outside fall back to absolute paths so the agent can still locate them.
   */
  cwd?: string;
  /**
   * How the user authored this message. When 'voice', a short system
   * instruction is prepended guiding the model to prioritize user intent over
   * surface-level transcription errors.
   */
  inputMode?: 'typed' | 'voice';
  /**
   * Trusted sender when another agent sent this message for the user. For an
   * external MCP agent a short system instruction names it so the model knows
   * the user did not type it; a Canopy chat sender's context arrives in its
   * own hidden sender context instead.
   */
  agentSent?: AgentSentInfo;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

// from apps/desktop-app/src/main/lib/chat-input-delivery-diagnostics.ts:ChatInputDeliveryOutcome
export type ChatInputDeliveryOutcome =
  | 'picked-up'
  | 'rejected-requeued'
  | 'rejected-final'
  | 'withdrawn'
  | 'unknown-timeout'
  | 'unknown-transport'
  | 'unknown-restart'
  | 'history-delivered'
  | 'history-not-delivered';

// from apps/desktop-app/src/main/lib/chat-input-delivery-diagnostics.ts:ChatInputDeliveryOutcomeFacts
export interface ChatInputDeliveryOutcomeFacts {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: 'claude' | 'codex';
  attemptId: string;
  generation: string;
  origin: ChatInputOrigin;
  outcome: ChatInputDeliveryOutcome;
  /** The attempt's `createdAt` (epoch ms); timings are elapsed from it. */
  createdAt: number;
  /** Epoch-ms times of the phases that were observed; omitted phases are not reported. */
  admittedAt?: number;
  pickedUpAt?: number;
  withdrawnAt?: number;
  completedAt?: number;
  uncertainAt?: number;
  /** Untrusted refusal metadata; only its code is used (rejected outcomes). */
  refusal?: unknown;
  /** Untrusted failure metadata; only its code is used (unknown outcomes). */
  failure?: unknown;
  nowMs?: number;
}

// from apps/desktop-app/src/main/lib/chat-input-delivery-diagnostics.ts:ChatInputOrigin
export type ChatInputOrigin = 'typed' | 'watcher' | 'answer' | 'internal';

// from apps/desktop-app/src/main/lib/chat-turn-approval-authority.ts:ChatTurnApprovalAuthority
export interface ChatTurnApprovalAuthority {
  approvalMode: ApprovalMode;
  sessionApprovalRules: ApprovalRule[];
  /**
   * `approvalMode` without an admitted agent send's cap: what the chat itself
   * runs at, so the cap does not outlast this turn.
   */
  chatApprovalMode: ApprovalMode;
}

// from apps/desktop-app/src/main/lib/chat-turn-approval-authority.ts:ChatTurnApprovalTarget
export interface ChatTurnApprovalTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  /** The send's own mode: it can only narrow the chat's. */
  approvalMode?: ApprovalMode;
  /** The send's own rules: only its deny rules apply. */
  sessionApprovalRules?: readonly ApprovalRule[];
  /** What an agent send was admitted against: a limit, never a grant. */
  admittedApproval?: ChatSendAdmittedApproval;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:ChatTurnPhaseInputs
export interface ChatTurnPhaseInputs {
  hasActiveProviderTurn: boolean;
  hasPendingProviderContinuation: boolean;
  hasBackgroundWork: boolean;
  /**
   * The host queue gate is armed for a turn that has not delivered its
   * terminal. A provider can report idle while that turn is still open: before
   * it marks an accepted prompt active, while it waits on an approval or a
   * question, and before its result is committed. The gate covers all three.
   */
  hostGateArmed: boolean;
  reservation?: ChatTurnReservation;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:ChatTurnReservation
export type ChatTurnReservation = {
  /**
   * `dispatch`: an admission is handing a prompt to the provider.
   * `stop`: Stop is unwinding and its untagged terminal releases the gate.
   */
  readonly kind: 'dispatch' | 'stop';
  readonly owner: symbol;
};

// from apps/desktop-app/src/main/services/chat-turn-state-handoff.ts:ChatTurnStateScope
export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from packages/desktop-shared/src/node/agent/provider-turn-evidence.ts:CodexTurnEvidence
export interface CodexTurnEvidence {
  holdsTurn: boolean;
  terminal?: CodexTurnTerminalEvidence;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:CodexTurnRecoveryInputs
export interface CodexTurnRecoveryInputs {
  readonly hostGateArmed: boolean;
  readonly turnUserMessageId?: string;
  readonly hasActiveProviderTurn: boolean;
  readonly hasPendingProviderContinuation: boolean;
  readonly hasPendingUserDecision: boolean;
  readonly dispatchInFlight: boolean;
  /** True only for a recovery operation other than the caller's own reservation. */
  readonly hasRecoveryInFlight: boolean;
  readonly hasReservation: boolean;
  readonly holdsTurn: boolean;
  readonly hasMatchingTerminal: boolean;
  readonly canonicalTurnOpen: boolean;
}

// from packages/desktop-shared/src/node/agent/provider-turn-evidence.ts:CodexTurnTerminalEvidence
export interface CodexTurnTerminalEvidence {
  turnUserMessageId?: string;
  outcome: 'completed' | 'failed' | 'interrupted';
  endedAtMs: number;
}

// from packages/desktop-shared/src/node/agent/providers/claude/claude-delivery-history.ts:DeliveryHistoryVerdict, apps/desktop-app/src/main/codex/delivery-history.ts:DeliveryHistoryVerdict
export type DeliveryHistoryVerdict = 'found' | 'not-found' | 'unreadable';

// from apps/desktop-app/src/main/lib/model-gateway-refusal.ts:ModelGatewayRefusalStage
export type ModelGatewayRefusalStage = 'before-save' | 'session';

// from apps/desktop-app/src/main/lib/model-gateway-refusal.ts:ModelGatewayRefusedError (instance shape; never constructed by moved code)
export interface ModelGatewayRefusedError extends Error {
  readonly code: 'model_gateway_refused';
  readonly stage: ModelGatewayRefusalStage;
}

// from apps/desktop-app/src/main/project-discovery/index.ts:ProjectDiscoveryCaller
export type ProjectDiscoveryCaller =
  | {
      kind: 'project_agent';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | { kind: 'app_advisor'; chatId: string }
  | {
      /**
       * A pipeline or automation run, authorized by the run's owner. An
       * agent-originated run also carries the recording agent's chat (D11),
       * whose own access applies to bot targets.
       */
      kind: 'pipeline';
      owner: ProjectOwnerContext;
      agentOrigin?: AgentSenderRuntimeSource;
    };

// from apps/desktop-app/src/main/agents/session-manager.ts:SessionRecreateReason
export type SessionRecreateReason =
  | 'stop'
  | 'approval'
  | 'plan'
  | 'plugins'
  | 'managed_delegation'
  | 'codex_preferences'
  | 'claude_mods'
  | 'account'
  | 'organization'
  | 'bot_instructions'
  | 'unspecified';

// from apps/desktop-app/src/main/lib/chat-turn-approval-authority.ts:SteeringApprovalRead
export interface SteeringApprovalRead {
  /** Undefined when the chat had a saved mode or the read failed. */
  defaultMode: ApprovalMode | undefined;
  settingsRevision: number;
  chatRevision: number;
}

// from apps/desktop-app/src/main/agents/steering-eligibility-events.ts:SteeringEligibilityListener
export type SteeringEligibilityListener = (sessionKey: string) => void;

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnAdmissionBlocker
export type TurnAdmissionBlocker =
  | { readonly kind: 'receipt-foreground'; readonly turnId: string }
  | { readonly kind: 'committed-foreground'; readonly turnId: string }
  | {
      readonly kind: 'unacknowledged-lifecycle';
      readonly ownership: TurnLifecycleOwnership;
    }
  | { readonly kind: 'dispatch' | 'stop'; readonly owner: TurnOwnershipRecord };

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnAdmissionInputs
export interface TurnAdmissionInputs {
  readonly knowledge: 'unknown' | 'loading' | 'known';
  readonly receipt?: TurnCanonicalView;
  readonly committed?: TurnCanonicalView;
  readonly unacknowledgedLifecycle: readonly TurnLifecycleOwnership[];
  readonly dispatchOwners: readonly TurnOwnershipRecord[];
  readonly stopOwners: readonly TurnOwnershipRecord[];
  /** Exempts only this host reservation, never canonical or lifecycle ownership. */
  readonly callerToken?: symbol;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnAdmissionVerdict
export type TurnAdmissionVerdict =
  | {
      readonly kind: 'allow';
      readonly receiptGeneration: number;
      readonly committedGeneration: number;
    }
  | { readonly kind: 'wait'; readonly reason: 'unknown' | 'loading' }
  | {
      readonly kind: 'blocked';
      readonly blockers: readonly TurnAdmissionBlocker[];
    };

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnCanonicalView
export interface TurnCanonicalView {
  readonly generation: number;
  readonly state: PersistedChatTurnState;
}

// from apps/desktop-app/src/main/lib/turn-session-reuse.ts:TurnHeldForBackgroundWorkError (instance shape; never constructed by moved code)
export interface TurnHeldForBackgroundWorkError extends Error {
  readonly code: 'turn_held_for_background_work';
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnLifecycleOwnership
export interface TurnLifecycleOwnership {
  readonly turnId: string;
  readonly generation: number;
  readonly transition: 'start' | 'binding' | 'end';
  readonly inputIds: readonly string[];
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnOwnershipRecord
export interface TurnOwnershipRecord {
  readonly kind: 'dispatch' | 'stop';
  readonly token: symbol;
  readonly userMessageId?: string;
  readonly turnId?: string;
  readonly operationEpoch: number;
  readonly reason: 'awaiting-start' | 'awaiting-commit';
}

// from apps/desktop-app/src/main/lib/turn-session-reuse.ts:TurnSessionReuseDecision
export type TurnSessionReuseDecision =
  | { kind: 'absent' }
  | { kind: 'reuse' }
  | {
      kind: 'recycle';
      /** Names of the session options that differ; never their values. */
      changedOptions: readonly string[];
      recreateReasons: readonly SessionRecreateReason[];
    };

export interface TurnEdgesPort {
  readonly getAiCreditsRoutingContext: (
    options?: { owner?: WorkOwner; forceRefresh?: boolean } | boolean,
  ) => Promise<AiCreditsRoutingContext | null>;
  readonly readClaudeDeliveryHistory: (query: {
    sessionId: string;
    cwd: string;
    attemptId: string;
    /** The row id; a managed-delegation parent can yield it as the native uuid. */
    rowId: string;
    /** How many attempts the row has (a row-id match is ambiguous when > 1). */
    rowAttemptCount: number;
    /** The attempt was created before the current app process started. */
    previousRun: boolean;
    configDir?: string;
  }) => Promise<DeliveryHistoryVerdict>;
  readonly claimDelegationDelivery: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => boolean;
  readonly isDelegationDeliveryActive: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => boolean;
  readonly releaseDelegationDelivery: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => void;
  readonly retireDelegationDelivery: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => void;
  readonly getCodexTurnEvidence: (key: string) => CodexTurnEvidence;
  readonly observeCodexTurnTerminal: (
    key: string,
    turnUserMessageId?: string,
  ) => void;
  readonly drainCurrentSessionEvents: (target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => Promise<void>;
  readonly buildChatSessionKey: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string;
  readonly subscribeSteeringEligibility: (
    listener: SteeringEligibilityListener,
  ) => () => void;
  readonly resolveAiCreditsScopeOwner: (
    scope: AiCreditsScopeRequest | undefined,
  ) => Promise<WorkOwner | undefined>;
  readonly readCodexDeliveryHistory: (query: {
    threadId: string;
    turnId?: string;
    attemptId: string;
    /** The attempt was created before the current app process started. */
    previousRun: boolean;
    codexHome?: string;
  }) => Promise<DeliveryHistoryVerdict>;
  readonly resolveActivePlanSystemInstruction: (options: {
    projectId: string;
    worktreeId: string;
    activePlan: ChatActivePlanContext | undefined;
  }) => Promise<PendingSystemInstruction | null>;
  readonly withActivePlanInstruction: (
    instructions: readonly PendingSystemInstruction[] | undefined,
    activePlanInstruction: PendingSystemInstruction | null,
  ) => PendingSystemInstruction[] | undefined;
  readonly resolveAgentAttachmentsDir: (
    projectId: string,
    worktreeId: string,
  ) => string;
  readonly isTurnAuthPreflightRefusal: (error: unknown) => boolean;
  readonly chatClaudeConfigDir: (args: {
    projectId: string;
    worktreeId: string;
    cwd: string;
    tab: PersistedChatTab;
  }) => Promise<string>;
  readonly chatInputOrigin: (
    payload:
      | Pick<
          ChatSendMessageRequest,
          | 'asyncQuestionId'
          | 'watcherFired'
          | 'managedDelegationDeliveryId'
          | 'initiationSource'
        >
      | undefined,
  ) => ChatInputOrigin;
  readonly recordChatInputDeliveryOutcome: (
    facts: ChatInputDeliveryOutcomeFacts,
  ) => void;
  readonly unknownDeliveryOutcome: (failure: unknown) => {
    outcome: 'unknown-timeout' | 'unknown-transport' | 'unknown-restart';
    failure: ChatInputDeliveryFailure;
  };
  readonly buildSubmittedMessageText: (
    options: BuildSubmittedMessageTextOptions,
  ) => string;
  readonly readSteeringApproval: (
    target: ChatTurnApprovalTarget,
    tab: Pick<PersistedChatTab, 'approvalMode'>,
  ) => Promise<SteeringApprovalRead>;
  readonly steeringTurnApproval: (
    target: ChatTurnApprovalTarget,
    tab: PersistedChatTab,
    read: SteeringApprovalRead,
  ) => ChatTurnApprovalAuthority | undefined;
  readonly isModelGatewayRefusal: (
    error: unknown,
  ) => error is ModelGatewayRefusedError;
  readonly isModelBlockedByStoredPolicy: (
    modelId: string | undefined,
    owner?: WorkOwner,
  ) => Promise<boolean>;
  readonly applyLiveSessionSettings: <T extends ChatSendMessageRequest>(
    request: T,
  ) => T;
  readonly decideTurnSessionReuse: (
    request: ChatSendMessageRequest,
    options?: { deferRecreateMarkers?: boolean },
  ) => Promise<TurnSessionReuseDecision>;
  readonly holdsForBackgroundWork: (
    target: ChatQueueTarget,
    decision: TurnSessionReuseDecision,
  ) => boolean;
  readonly isTurnHeldForBackgroundWorkError: (
    error: unknown,
  ) => error is TurnHeldForBackgroundWorkError;
  readonly liveSettingsKeepRestrictions: (
    request: ChatSendMessageRequest,
  ) => boolean;
  readonly settingsHeldChanges: (
    decision: TurnSessionReuseDecision,
  ) => SettingsHeldChange[];
  readonly clearActiveTurnUserMessageId: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => void;
  readonly isAutoModelRoutingApplyError: (
    error: unknown,
  ) => error is AutoModelRoutingApplyError;
  readonly isAutoModelRoutingInProgressError: (
    error: unknown,
  ) => error is AutoModelRoutingInProgressError;
  readonly getInheritedPluginDefaultsRevision: (target: {
    projectId: string;
    worktreeId: string;
  }) => number;
  readonly requireAuthorizedProject: (
    projectId: string,
    caller: ProjectDiscoveryCaller,
  ) => Promise<AuthorizedProjectFields>;
  readonly runtimeStateFromEvidence: (
    runtime: ChatRuntimeState | undefined,
  ) => RuntimeState;
  readonly isCurrentTurnBindingFull: (scope: ChatTurnStateScope) => boolean;
  readonly releaseTurnBindingSlot: (
    scope: ChatTurnStateScope,
    inputId: string,
  ) => void;
  readonly reserveTurnBindingSlot: (
    scope: ChatTurnStateScope,
    inputId: string,
  ) => boolean;
  readonly canRecoverCodexTurn: (inputs: CodexTurnRecoveryInputs) => boolean;
  readonly evaluateTurnAdmission: (
    inputs: TurnAdmissionInputs,
  ) => TurnAdmissionVerdict;
  readonly readChatTurnPhase: (
    inputs: ChatTurnPhaseInputs,
    operationOwner?: symbol,
  ) => { turnPhase: ChatTurnPhase; hasForegroundProviderWork: boolean };
  readonly watcherDeliveryAuthorityGeneration: () => number;
}

export const TURN_EDGES_PORT_MEMBERS = [
  'getAiCreditsRoutingContext',
  'readClaudeDeliveryHistory',
  'claimDelegationDelivery',
  'isDelegationDeliveryActive',
  'releaseDelegationDelivery',
  'retireDelegationDelivery',
  'getCodexTurnEvidence',
  'observeCodexTurnTerminal',
  'drainCurrentSessionEvents',
  'buildChatSessionKey',
  'subscribeSteeringEligibility',
  'resolveAiCreditsScopeOwner',
  'readCodexDeliveryHistory',
  'resolveActivePlanSystemInstruction',
  'withActivePlanInstruction',
  'resolveAgentAttachmentsDir',
  'isTurnAuthPreflightRefusal',
  'chatClaudeConfigDir',
  'chatInputOrigin',
  'recordChatInputDeliveryOutcome',
  'unknownDeliveryOutcome',
  'buildSubmittedMessageText',
  'readSteeringApproval',
  'steeringTurnApproval',
  'isModelGatewayRefusal',
  'isModelBlockedByStoredPolicy',
  'applyLiveSessionSettings',
  'decideTurnSessionReuse',
  'holdsForBackgroundWork',
  'isTurnHeldForBackgroundWorkError',
  'liveSettingsKeepRestrictions',
  'settingsHeldChanges',
  'clearActiveTurnUserMessageId',
  'isAutoModelRoutingApplyError',
  'isAutoModelRoutingInProgressError',
  'getInheritedPluginDefaultsRevision',
  'requireAuthorizedProject',
  'runtimeStateFromEvidence',
  'isCurrentTurnBindingFull',
  'releaseTurnBindingSlot',
  'reserveTurnBindingSlot',
  'canRecoverCodexTurn',
  'evaluateTurnAdmission',
  'readChatTurnPhase',
  'watcherDeliveryAuthorityGeneration',
] as const satisfies readonly (keyof TurnEdgesPort)[];

export type TurnEdgesPortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<TurnEdgesPort, typeof TURN_EDGES_PORT_MEMBERS>
>;

export class TurnEdgesPortUnavailableError extends Error {
  readonly code = 'chat_host_turn_edges_port_unavailable';

  constructor() {
    super('No turn edges port is installed for chat');
    this.name = 'TurnEdgesPortUnavailableError';
  }
}

export class TurnEdgesPortConflictError extends Error {
  readonly code = 'chat_host_turn_edges_port_conflict';

  constructor() {
    super('A different turn edges port is already installed for chat');
    this.name = 'TurnEdgesPortConflictError';
  }
}

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installTurnEdgesPort(port: TurnEdgesPort): () => void {
  return installIntoChatSlot(turnEdgesPortState, port, {
    conflict: () => new TurnEdgesPortConflictError(),
  });
}

function installedTurnEdgesPort(): TurnEdgesPort {
  const port = turnEdgesPortState.installed;
  if (port === undefined) throw new TurnEdgesPortUnavailableError();
  return port;
}

export function getAiCreditsRoutingContext(
  options?: { owner?: WorkOwner; forceRefresh?: boolean } | boolean,
): Promise<AiCreditsRoutingContext | null> {
  return installedTurnEdgesPort().getAiCreditsRoutingContext(options);
}

export function readClaudeDeliveryHistory(query: {
  sessionId: string;
  cwd: string;
  attemptId: string;
  /** The row id; a managed-delegation parent can yield it as the native uuid. */
  rowId: string;
  /** How many attempts the row has (a row-id match is ambiguous when > 1). */
  rowAttemptCount: number;
  /** The attempt was created before the current app process started. */
  previousRun: boolean;
  configDir?: string;
}): Promise<DeliveryHistoryVerdict> {
  return installedTurnEdgesPort().readClaudeDeliveryHistory(query);
}

export function claimDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installedTurnEdgesPort().claimDelegationDelivery(target, deliveryId);
}

export function isDelegationDeliveryActive(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installedTurnEdgesPort().isDelegationDeliveryActive(
    target,
    deliveryId,
  );
}

export function releaseDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  return installedTurnEdgesPort().releaseDelegationDelivery(target, deliveryId);
}

export function retireDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  return installedTurnEdgesPort().retireDelegationDelivery(target, deliveryId);
}

export function getCodexTurnEvidence(key: string): CodexTurnEvidence {
  return installedTurnEdgesPort().getCodexTurnEvidence(key);
}

export function observeCodexTurnTerminal(
  key: string,
  turnUserMessageId?: string,
): void {
  return installedTurnEdgesPort().observeCodexTurnTerminal(
    key,
    turnUserMessageId,
  );
}

export function drainCurrentSessionEvents(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<void> {
  return installedTurnEdgesPort().drainCurrentSessionEvents(target);
}

export function buildChatSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return installedTurnEdgesPort().buildChatSessionKey(
    projectId,
    worktreeId,
    chatId,
  );
}

export function subscribeSteeringEligibility(
  listener: SteeringEligibilityListener,
): () => void {
  return installedTurnEdgesPort().subscribeSteeringEligibility(listener);
}

export function resolveAiCreditsScopeOwner(
  scope: AiCreditsScopeRequest | undefined,
): Promise<WorkOwner | undefined> {
  return installedTurnEdgesPort().resolveAiCreditsScopeOwner(scope);
}

export function readCodexDeliveryHistory(query: {
  threadId: string;
  turnId?: string;
  attemptId: string;
  /** The attempt was created before the current app process started. */
  previousRun: boolean;
  codexHome?: string;
}): Promise<DeliveryHistoryVerdict> {
  return installedTurnEdgesPort().readCodexDeliveryHistory(query);
}

export function resolveActivePlanSystemInstruction(options: {
  projectId: string;
  worktreeId: string;
  activePlan: ChatActivePlanContext | undefined;
}): Promise<PendingSystemInstruction | null> {
  return installedTurnEdgesPort().resolveActivePlanSystemInstruction(options);
}

export function withActivePlanInstruction(
  instructions: readonly PendingSystemInstruction[] | undefined,
  activePlanInstruction: PendingSystemInstruction | null,
): PendingSystemInstruction[] | undefined {
  return installedTurnEdgesPort().withActivePlanInstruction(
    instructions,
    activePlanInstruction,
  );
}

export function resolveAgentAttachmentsDir(
  projectId: string,
  worktreeId: string,
): string {
  return installedTurnEdgesPort().resolveAgentAttachmentsDir(
    projectId,
    worktreeId,
  );
}

export function isTurnAuthPreflightRefusal(error: unknown): boolean {
  return installedTurnEdgesPort().isTurnAuthPreflightRefusal(error);
}

export function chatClaudeConfigDir(args: {
  projectId: string;
  worktreeId: string;
  cwd: string;
  tab: PersistedChatTab;
}): Promise<string> {
  return installedTurnEdgesPort().chatClaudeConfigDir(args);
}

export function chatInputOrigin(
  payload:
    | Pick<
        ChatSendMessageRequest,
        | 'asyncQuestionId'
        | 'watcherFired'
        | 'managedDelegationDeliveryId'
        | 'initiationSource'
      >
    | undefined,
): ChatInputOrigin {
  return installedTurnEdgesPort().chatInputOrigin(payload);
}

export function recordChatInputDeliveryOutcome(
  facts: ChatInputDeliveryOutcomeFacts,
): void {
  return installedTurnEdgesPort().recordChatInputDeliveryOutcome(facts);
}

export function unknownDeliveryOutcome(failure: unknown): {
  outcome: 'unknown-timeout' | 'unknown-transport' | 'unknown-restart';
  failure: ChatInputDeliveryFailure;
} {
  return installedTurnEdgesPort().unknownDeliveryOutcome(failure);
}

export function buildSubmittedMessageText(
  options: BuildSubmittedMessageTextOptions,
): string {
  return installedTurnEdgesPort().buildSubmittedMessageText(options);
}

export function readSteeringApproval(
  target: ChatTurnApprovalTarget,
  tab: Pick<PersistedChatTab, 'approvalMode'>,
): Promise<SteeringApprovalRead> {
  return installedTurnEdgesPort().readSteeringApproval(target, tab);
}

export function steeringTurnApproval(
  target: ChatTurnApprovalTarget,
  tab: PersistedChatTab,
  read: SteeringApprovalRead,
): ChatTurnApprovalAuthority | undefined {
  return installedTurnEdgesPort().steeringTurnApproval(target, tab, read);
}

export function isModelGatewayRefusal(
  error: unknown,
): error is ModelGatewayRefusedError {
  return installedTurnEdgesPort().isModelGatewayRefusal(error);
}

export function isModelBlockedByStoredPolicy(
  modelId: string | undefined,
  owner?: WorkOwner,
): Promise<boolean> {
  return installedTurnEdgesPort().isModelBlockedByStoredPolicy(modelId, owner);
}

export function applyLiveSessionSettings<T extends ChatSendMessageRequest>(
  request: T,
): T {
  return installedTurnEdgesPort().applyLiveSessionSettings(request);
}

export function decideTurnSessionReuse(
  request: ChatSendMessageRequest,
  options?: { deferRecreateMarkers?: boolean },
): Promise<TurnSessionReuseDecision> {
  return installedTurnEdgesPort().decideTurnSessionReuse(request, options);
}

export function holdsForBackgroundWork(
  target: ChatQueueTarget,
  decision: TurnSessionReuseDecision,
): boolean {
  return installedTurnEdgesPort().holdsForBackgroundWork(target, decision);
}

export function isTurnHeldForBackgroundWorkError(
  error: unknown,
): error is TurnHeldForBackgroundWorkError {
  return installedTurnEdgesPort().isTurnHeldForBackgroundWorkError(error);
}

export function liveSettingsKeepRestrictions(
  request: ChatSendMessageRequest,
): boolean {
  return installedTurnEdgesPort().liveSettingsKeepRestrictions(request);
}

export function settingsHeldChanges(
  decision: TurnSessionReuseDecision,
): SettingsHeldChange[] {
  return installedTurnEdgesPort().settingsHeldChanges(decision);
}

export function clearActiveTurnUserMessageId(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  return installedTurnEdgesPort().clearActiveTurnUserMessageId(
    projectId,
    worktreeId,
    chatId,
  );
}

export function isAutoModelRoutingApplyError(
  error: unknown,
): error is AutoModelRoutingApplyError {
  return installedTurnEdgesPort().isAutoModelRoutingApplyError(error);
}

export function isAutoModelRoutingInProgressError(
  error: unknown,
): error is AutoModelRoutingInProgressError {
  return installedTurnEdgesPort().isAutoModelRoutingInProgressError(error);
}

export function getInheritedPluginDefaultsRevision(target: {
  projectId: string;
  worktreeId: string;
}): number {
  return installedTurnEdgesPort().getInheritedPluginDefaultsRevision(target);
}

export function requireAuthorizedProject(
  projectId: string,
  caller: ProjectDiscoveryCaller,
): Promise<AuthorizedProjectFields> {
  return installedTurnEdgesPort().requireAuthorizedProject(projectId, caller);
}

export function runtimeStateFromEvidence(
  runtime: ChatRuntimeState | undefined,
): RuntimeState {
  return installedTurnEdgesPort().runtimeStateFromEvidence(runtime);
}

export function isCurrentTurnBindingFull(scope: ChatTurnStateScope): boolean {
  return installedTurnEdgesPort().isCurrentTurnBindingFull(scope);
}

export function releaseTurnBindingSlot(
  scope: ChatTurnStateScope,
  inputId: string,
): void {
  return installedTurnEdgesPort().releaseTurnBindingSlot(scope, inputId);
}

export function reserveTurnBindingSlot(
  scope: ChatTurnStateScope,
  inputId: string,
): boolean {
  return installedTurnEdgesPort().reserveTurnBindingSlot(scope, inputId);
}

export function canRecoverCodexTurn(inputs: CodexTurnRecoveryInputs): boolean {
  return installedTurnEdgesPort().canRecoverCodexTurn(inputs);
}

export function evaluateTurnAdmission(
  inputs: TurnAdmissionInputs,
): TurnAdmissionVerdict {
  return installedTurnEdgesPort().evaluateTurnAdmission(inputs);
}

export function readChatTurnPhase(
  inputs: ChatTurnPhaseInputs,
  operationOwner?: symbol,
): { turnPhase: ChatTurnPhase; hasForegroundProviderWork: boolean } {
  return installedTurnEdgesPort().readChatTurnPhase(inputs, operationOwner);
}

export function watcherDeliveryAuthorityGeneration(): number {
  return installedTurnEdgesPort().watcherDeliveryAuthorityGeneration();
}
