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

export interface AgentSenderRuntimeSource {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AiCreditsRoutingContext {
  cskToken: string;
  accountIdentity: string;
  email: string | null;
  creditsEligible: boolean;
  creditsEligibilityKnown: boolean;
  cloudBaseUrl: string;
  guestPrincipal: boolean;
}

export type AiCreditsScopeRequest =
  | { kind: 'navigation' }
  | {
      kind: 'work';
      projectId: string;
      worktreeId?: string;
      chatId?: string;
    };

export interface AuthorizedProjectFields {
  readonly owner: ProjectOwnerContext;
  readonly incarnation: string;
}

export interface AutoModelRoutingApplyError extends Error {
  readonly code: 'auto_model_routing_apply_failed';
  readonly retryable: true;
  readonly cause?: unknown;
}

export interface AutoModelRoutingInProgressError extends Error {
  readonly retryAfterMs: number;
  readonly cause?: unknown;
}

export interface BuildSubmittedMessageTextOptions {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  attachmentBaseDir?: string;
  cwd?: string;
  inputMode?: 'typed' | 'voice';
  agentSent?: AgentSentInfo;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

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

export interface ChatInputDeliveryOutcomeFacts {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: 'claude' | 'codex';
  attemptId: string;
  generation: string;
  origin: ChatInputOrigin;
  outcome: ChatInputDeliveryOutcome;
  createdAt: number;
  admittedAt?: number;
  pickedUpAt?: number;
  withdrawnAt?: number;
  completedAt?: number;
  uncertainAt?: number;
  refusal?: unknown;
  failure?: unknown;
  nowMs?: number;
}

export type ChatInputOrigin = 'typed' | 'watcher' | 'answer' | 'internal';

export interface ChatTurnApprovalAuthority {
  approvalMode: ApprovalMode;
  sessionApprovalRules: ApprovalRule[];
  chatApprovalMode: ApprovalMode;
}

export interface ChatTurnApprovalTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: readonly ApprovalRule[];
  admittedApproval?: ChatSendAdmittedApproval;
}

export interface ChatTurnPhaseInputs {
  hasActiveProviderTurn: boolean;
  hasPendingProviderContinuation: boolean;
  hasBackgroundWork: boolean;
  hostGateArmed: boolean;
  reservation?: ChatTurnReservation;
}

export type ChatTurnReservation = {
  readonly kind: 'dispatch' | 'stop';
  readonly owner: symbol;
};

export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface CodexTurnEvidence {
  holdsTurn: boolean;
  terminal?: CodexTurnTerminalEvidence;
}

export interface CodexTurnRecoveryInputs {
  readonly hostGateArmed: boolean;
  readonly turnUserMessageId?: string;
  readonly hasActiveProviderTurn: boolean;
  readonly hasPendingProviderContinuation: boolean;
  readonly hasPendingUserDecision: boolean;
  readonly dispatchInFlight: boolean;
  readonly hasRecoveryInFlight: boolean;
  readonly hasReservation: boolean;
  readonly holdsTurn: boolean;
  readonly hasMatchingTerminal: boolean;
  readonly canonicalTurnOpen: boolean;
}

export interface CodexTurnTerminalEvidence {
  turnUserMessageId?: string;
  outcome: 'completed' | 'failed' | 'interrupted';
  endedAtMs: number;
}

export type DeliveryHistoryVerdict = 'found' | 'not-found' | 'unreadable';

export type ModelGatewayRefusalStage = 'before-save' | 'session';

export interface ModelGatewayRefusedError extends Error {
  readonly code: 'model_gateway_refused';
  readonly stage: ModelGatewayRefusalStage;
}

export type ProjectDiscoveryCaller =
  | {
      kind: 'project_agent';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | { kind: 'app_advisor'; chatId: string }
  | {
      kind: 'pipeline';
      owner: ProjectOwnerContext;
      agentOrigin?: AgentSenderRuntimeSource;
    };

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

export interface SteeringApprovalRead {
  defaultMode: ApprovalMode | undefined;
  settingsRevision: number;
  chatRevision: number;
}

export type SteeringEligibilityListener = (sessionKey: string) => void;

export type TurnAdmissionBlocker =
  | { readonly kind: 'receipt-foreground'; readonly turnId: string }
  | { readonly kind: 'committed-foreground'; readonly turnId: string }
  | {
      readonly kind: 'unacknowledged-lifecycle';
      readonly ownership: TurnLifecycleOwnership;
    }
  | { readonly kind: 'dispatch' | 'stop'; readonly owner: TurnOwnershipRecord };

export interface TurnAdmissionInputs {
  readonly knowledge: 'unknown' | 'loading' | 'known';
  readonly receipt?: TurnCanonicalView;
  readonly committed?: TurnCanonicalView;
  readonly unacknowledgedLifecycle: readonly TurnLifecycleOwnership[];
  readonly dispatchOwners: readonly TurnOwnershipRecord[];
  readonly stopOwners: readonly TurnOwnershipRecord[];
  readonly callerToken?: symbol;
}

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

export interface TurnCanonicalView {
  readonly generation: number;
  readonly state: PersistedChatTurnState;
}

export interface TurnHeldForBackgroundWorkError extends Error {
  readonly code: 'turn_held_for_background_work';
}

export interface TurnLifecycleOwnership {
  readonly turnId: string;
  readonly generation: number;
  readonly transition: 'start' | 'binding' | 'end';
  readonly inputIds: readonly string[];
}

export interface TurnOwnershipRecord {
  readonly kind: 'dispatch' | 'stop';
  readonly token: symbol;
  readonly userMessageId?: string;
  readonly turnId?: string;
  readonly operationEpoch: number;
  readonly reason: 'awaiting-start' | 'awaiting-commit';
}

export type TurnSessionReuseDecision =
  | { kind: 'absent' }
  | { kind: 'reuse' }
  | {
      kind: 'recycle';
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
    rowId: string;
    rowAttemptCount: number;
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
  rowId: string;
  rowAttemptCount: number;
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
