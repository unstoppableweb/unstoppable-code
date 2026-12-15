import type { AgentSenderContextError } from './agent-sender-context-error';
import type { PrimaryChatProtectedError } from './primary-chat-protected-error';
import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
import type { AgentSendAcceptanceFacts } from '@canopy/agent-transcript/chat-state/chat-send-actions';
import type { ProjectChatAddress } from '@canopy/agent-transcript/chat-state/project-discovery';
import type {
  AgentSenderProvenance,
  ChatCommandEnvelope,
  ChatCommandExecutionOptions,
  ChatSendAutomationDispatch,
  ChatSendMessageRequest,
  ChatSendTurnOverride,
  CoworkWorkEntryData,
  PersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { BotKind } from '@canopy/protocol/canopy-core/core';
import type {
  BOT_PRIMARY_SCOPE_ID,
  BotId,
  PrimaryChatProtectedOperation,
  PrimaryChatRefusal,
} from '@canopy/protocol/chat-targets';
import type { ProjectOwnerContext } from '@canopy/protocol/preferences';
import type { ChatAgentSentInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { messagingPortState } from './port-state';

// from apps/desktop-app/src/main/agent-messaging/sender-context.ts:AgentSenderContextRevalidationOptions
export interface AgentSenderContextRevalidationOptions {
  /** Only for a trusted initial send before its new target chat is persisted. */
  allowMissingTarget?: boolean;
}

// from apps/desktop-app/src/main/agent-messaging/sender-context.ts:AgentSenderRuntimeSource
export interface AgentSenderRuntimeSource {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from apps/desktop-app/src/main/project-discovery/bots/target.ts:BotAccessContext
export interface BotAccessContext {
  accountEpoch: number;
  caller: ProjectDiscoveryCaller;
  owner: ResolvedProjectOwner | null;
  gate: { allowed: true };
}

// from apps/desktop-app/src/main/bots/memory-session.ts:BotChatInput
export interface BotChatInput {
  projectId: string;
  chatId: string;
  userMessageId: string;
  agentSent?: unknown;
  agentSenderProvenance?: unknown;
  watcherFired?: unknown;
  watcherDeliveryId?: unknown;
  asyncQuestionId?: unknown;
  managedDelegationDeliveryId?: unknown;
  automationName?: unknown;
  initiationSource?: unknown;
  origin?: unknown;
}

// from apps/desktop-app/src/main/bots/primary-chat.ts:BotPrimary
export interface BotPrimary {
  readonly botId: BotId;
  readonly projectId: string;
  /** Always {@link BOT_PRIMARY_SCOPE_ID}: the scope is never a Work Entry. */
  readonly scopeId: typeof BOT_PRIMARY_SCOPE_ID;
  readonly chatId: string;
  readonly revision: number;
}

// from apps/desktop-app/src/main/bots/primary-chat.ts:BotPrimaryAddressResolution
export type BotPrimaryAddressResolution =
  | {
      readonly kind: 'concrete';
      readonly address: {
        readonly botId: string;
        readonly taskId: string;
        readonly chatId: string;
      };
    }
  | {
      readonly kind: 'primary';
      readonly primary: BotPrimary;
      readonly address: {
        readonly botId: string;
        readonly taskId: typeof BOT_PRIMARY_SCOPE_ID;
        readonly chatId: string;
      };
    }
  | { readonly kind: 'no_primary' };

// from packages/desktop-shared/src/lib/bot-discovery.ts:BotRow
export type BotRow = {
  botId: string;
  name: string;
  /** Present only while the user-defined Bots experiment is enabled. */
  kind?: 'default' | 'custom';
  description?: string | null;
  scope?: 'default' | 'global' | 'pinned';
  pins?: { projectId: string; name: string }[];
  showInSidebar?: boolean;
  /** The Bot's registry revision, the expectedRevision bots.propose update checks. */
  revision?: number;
  availability: 'available' | 'unavailable';
  unavailableReason?: string;
  taskCount: number | null;
  // Only operations the bot implements today; never steering or scheduling.
  capabilities: {
    listTasks: boolean;
    readChats: boolean;
    sendMessages: boolean;
    createTasks: boolean;
    createChats: boolean;
    watchChats: boolean;
  };
};

// from apps/desktop-app/src/main/bots/primary-handoff.ts:PrimaryHandoffClaim
export interface PrimaryHandoffClaim {
  readonly botId: BotId;
  readonly sourceChatId: string;
  /** The `primaryRevision` the handoff read; the registry write is fenced by it. */
  readonly revision: number;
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

// from apps/desktop-app/src/main/project-discovery/bots/registry.ts:RegisteredBot
export interface RegisteredBot {
  botId: BotId;
  projectId: string;
  kind: BotKind;
  name: string;
  capabilities: BotRow['capabilities'];
}

// from apps/desktop-app/src/main/lib/project-owner.ts:ResolvedProjectOwner
export type ResolvedProjectOwner =
  | ProjectOwnerContext
  | { kind: 'none' }
  | { kind: 'unknown' };

// from apps/desktop-app/src/main/agent-messaging/sender-context.ts:revalidateAgentSenderRequest (function type)
export type RevalidateAgentSenderRequestFn = (
  request: ChatSendMessageRequest,
  options?: AgentSenderContextRevalidationOptions,
) => Promise<void>;

export interface MessagingPort {
  readonly automationDispatchRequestFields: (
    block: ChatSendAutomationDispatch | undefined,
  ) => Partial<ChatSendMessageRequest>;
  readonly agentSendTargetReadiness: (
    request: ChatSendMessageRequest,
  ) => Promise<'ready' | 'pending'>;
  readonly changesAuthority: (override: ChatSendTurnOverride) => boolean;
  readonly isAgentSenderContextError: (
    error: unknown,
  ) => error is AgentSenderContextError;
  readonly parseAgentSenderProvenance: (
    value: unknown,
  ) => AgentSenderProvenance | null;
  readonly revalidateAgentSenderRequest: (
    request: ChatSendMessageRequest,
    options?: AgentSenderContextRevalidationOptions,
  ) => Promise<void>;
  readonly sameSender: (
    left: ChatAgentSentInfo['sender'],
    right: ChatAgentSentInfo['sender'],
  ) => boolean;
  readonly withAgentSenderAuthority: <Result>(
    request: ChatSendMessageRequest,
    handoff: () => Result | Promise<Result>,
    validate?: RevalidateAgentSenderRequestFn,
  ) => Promise<Result>;
  readonly workflowSteerPendingError: () => AgentSenderContextError;
  readonly isPrimaryChatProtectedError: (
    error: unknown,
  ) => error is PrimaryChatProtectedError;
  readonly isRegistryPrimaryChat: (
    projectId: string,
    worktreeId: string,
    tabId: string,
  ) => boolean;
  readonly primaryChatRefusal: (
    operation: PrimaryChatProtectedOperation,
  ) => PrimaryChatRefusal;
  readonly isPrimaryHandoffClaimCurrent: (
    claim: PrimaryHandoffClaim,
  ) => boolean;
  readonly isPrimaryHandoffRequest: (command: {
    readonly cloneMode?: 'continuation' | 'in-place';
    readonly destinationTab?: {
      readonly forkedFrom?: { readonly continuedFromProvider?: string };
    };
  }) => boolean;
  readonly promotePrimaryHandoff: (
    claim: PrimaryHandoffClaim,
    destinationChatId: string,
  ) => Promise<boolean>;
  readonly readPrimaryHandoffClaim: (
    scope: { readonly projectId: string; readonly worktreeId: string },
    sourceChatId: string,
  ) => PrimaryHandoffClaim | null;
  readonly runPrimaryHandoffExclusive: <Result>(
    botId: BotId,
    operation: () => Promise<Result>,
  ) => Promise<Result>;
  readonly agentSendAcceptanceReceipt: (
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ) => Omit<PersistedCommandReceipt, 'revision'> | undefined;
  readonly reportAgentSendAccepted: (
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ) => void;
  readonly withLegacyChatMessageCommand: <Result>(
    request: ChatCommandEnvelope,
    call: () => Promise<Result>,
    releaseAdmission?: () => void,
    executionOptions?: ChatCommandExecutionOptions,
  ) => Promise<Result>;
  readonly agentChatAddress: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => ProjectChatAddress | BotChatAddress;
  readonly automationInfoMessageId: (userMessageId: string) => string;
  readonly buildAutomationInfoMessage: (
    request: unknown,
    userMessageId: string,
    existingMessages?: readonly PersistedChatMessage[],
    timestamp?: number,
  ) => PersistedChatMessage | null;
  readonly isAutomationRunInput: (
    request: Pick<
      ChatSendMessageRequest,
      'userMessageId' | 'agentSenderProvenance' | 'nativeAutomationRunInputId'
    >,
  ) => boolean;
  readonly isWorkflowAuthorLookupUnavailable: (
    error: AgentSenderContextError,
    request: ChatSendMessageRequest,
  ) => boolean;
  readonly revalidateAgentSteeringActor: (
    actor: ChatAgentSentInfo['sender'],
    targetProjectId: string,
    rowProvenance?: unknown,
  ) => Promise<void>;
  readonly guardBotEntry: (
    projectId: string,
    targets?: readonly string[],
  ) => Promise<void>;
  readonly recordBotChatSteeredInput: (input: BotChatInput) => void;
  readonly isBotPrimaryScopeTask: (botId: string, taskId: string) => boolean;
  readonly resolveBotPrimaryAddress: (address: {
    readonly botId: string;
    readonly taskId: string;
    readonly chatId: string;
  }) => BotPrimaryAddressResolution;
  readonly ensureBotRegistryLoaded: () => Promise<void>;
  readonly requireBotWorkspace: (botId: string) => RegisteredBot;
  readonly readBotEntries: (botId: string) => Promise<CoworkWorkEntryData[]>;
  readonly requireBotAccess: (
    caller: ProjectDiscoveryCaller,
  ) => Promise<BotAccessContext>;
}

export const MESSAGING_PORT_MEMBERS = [
  'automationDispatchRequestFields',
  'agentSendTargetReadiness',
  'changesAuthority',
  'isAgentSenderContextError',
  'parseAgentSenderProvenance',
  'revalidateAgentSenderRequest',
  'sameSender',
  'withAgentSenderAuthority',
  'workflowSteerPendingError',
  'isPrimaryChatProtectedError',
  'isRegistryPrimaryChat',
  'primaryChatRefusal',
  'isPrimaryHandoffClaimCurrent',
  'isPrimaryHandoffRequest',
  'promotePrimaryHandoff',
  'readPrimaryHandoffClaim',
  'runPrimaryHandoffExclusive',
  'agentSendAcceptanceReceipt',
  'reportAgentSendAccepted',
  'withLegacyChatMessageCommand',
  'agentChatAddress',
  'automationInfoMessageId',
  'buildAutomationInfoMessage',
  'isAutomationRunInput',
  'isWorkflowAuthorLookupUnavailable',
  'revalidateAgentSteeringActor',
  'guardBotEntry',
  'recordBotChatSteeredInput',
  'isBotPrimaryScopeTask',
  'resolveBotPrimaryAddress',
  'ensureBotRegistryLoaded',
  'requireBotWorkspace',
  'readBotEntries',
  'requireBotAccess',
] as const satisfies readonly (keyof MessagingPort)[];

export type MessagingPortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<MessagingPort, typeof MESSAGING_PORT_MEMBERS>
>;

export class MessagingPortUnavailableError extends Error {
  readonly code = 'chat_host_messaging_port_unavailable';

  constructor() {
    super('No messaging port is installed for chat');
    this.name = 'MessagingPortUnavailableError';
  }
}

export class MessagingPortConflictError extends Error {
  readonly code = 'chat_host_messaging_port_conflict';

  constructor() {
    super('A different messaging port is already installed for chat');
    this.name = 'MessagingPortConflictError';
  }
}

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installMessagingPort(port: MessagingPort): () => void {
  return installIntoChatSlot(messagingPortState, port, {
    conflict: () => new MessagingPortConflictError(),
  });
}

function installedMessagingPort(): MessagingPort {
  const port = messagingPortState.installed;
  if (port === undefined) throw new MessagingPortUnavailableError();
  return port;
}

export function automationDispatchRequestFields(
  block: ChatSendAutomationDispatch | undefined,
): Partial<ChatSendMessageRequest> {
  return installedMessagingPort().automationDispatchRequestFields(block);
}

export function agentSendTargetReadiness(
  request: ChatSendMessageRequest,
): Promise<'ready' | 'pending'> {
  return installedMessagingPort().agentSendTargetReadiness(request);
}

export function changesAuthority(override: ChatSendTurnOverride): boolean {
  return installedMessagingPort().changesAuthority(override);
}

export function isAgentSenderContextError(
  error: unknown,
): error is AgentSenderContextError {
  return installedMessagingPort().isAgentSenderContextError(error);
}

export function parseAgentSenderProvenance(
  value: unknown,
): AgentSenderProvenance | null {
  return installedMessagingPort().parseAgentSenderProvenance(value);
}

export function revalidateAgentSenderRequest(
  request: ChatSendMessageRequest,
  options?: AgentSenderContextRevalidationOptions,
): Promise<void> {
  return installedMessagingPort().revalidateAgentSenderRequest(
    request,
    options,
  );
}

export function sameSender(
  left: ChatAgentSentInfo['sender'],
  right: ChatAgentSentInfo['sender'],
): boolean {
  return installedMessagingPort().sameSender(left, right);
}

export function withAgentSenderAuthority<Result>(
  request: ChatSendMessageRequest,
  handoff: () => Result | Promise<Result>,
  validate?: RevalidateAgentSenderRequestFn,
): Promise<Result> {
  return installedMessagingPort().withAgentSenderAuthority(
    request,
    handoff,
    validate,
  );
}

export function workflowSteerPendingError(): AgentSenderContextError {
  return installedMessagingPort().workflowSteerPendingError();
}

export function isPrimaryChatProtectedError(
  error: unknown,
): error is PrimaryChatProtectedError {
  return installedMessagingPort().isPrimaryChatProtectedError(error);
}

export function isRegistryPrimaryChat(
  projectId: string,
  worktreeId: string,
  tabId: string,
): boolean {
  return installedMessagingPort().isRegistryPrimaryChat(
    projectId,
    worktreeId,
    tabId,
  );
}

export function primaryChatRefusal(
  operation: PrimaryChatProtectedOperation,
): PrimaryChatRefusal {
  return installedMessagingPort().primaryChatRefusal(operation);
}

export function isPrimaryHandoffClaimCurrent(
  claim: PrimaryHandoffClaim,
): boolean {
  return installedMessagingPort().isPrimaryHandoffClaimCurrent(claim);
}

export function isPrimaryHandoffRequest(command: {
  readonly cloneMode?: 'continuation' | 'in-place';
  readonly destinationTab?: {
    readonly forkedFrom?: { readonly continuedFromProvider?: string };
  };
}): boolean {
  return installedMessagingPort().isPrimaryHandoffRequest(command);
}

export function promotePrimaryHandoff(
  claim: PrimaryHandoffClaim,
  destinationChatId: string,
): Promise<boolean> {
  return installedMessagingPort().promotePrimaryHandoff(
    claim,
    destinationChatId,
  );
}

export function readPrimaryHandoffClaim(
  scope: { readonly projectId: string; readonly worktreeId: string },
  sourceChatId: string,
): PrimaryHandoffClaim | null {
  return installedMessagingPort().readPrimaryHandoffClaim(scope, sourceChatId);
}

export function runPrimaryHandoffExclusive<Result>(
  botId: BotId,
  operation: () => Promise<Result>,
): Promise<Result> {
  return installedMessagingPort().runPrimaryHandoffExclusive(botId, operation);
}

export function agentSendAcceptanceReceipt(
  request: ChatSendMessageRequest,
  acceptance: AgentSendAcceptanceFacts,
): Omit<PersistedCommandReceipt, 'revision'> | undefined {
  return installedMessagingPort().agentSendAcceptanceReceipt(
    request,
    acceptance,
  );
}

export function reportAgentSendAccepted(
  request: ChatSendMessageRequest,
  acceptance: AgentSendAcceptanceFacts,
): void {
  return installedMessagingPort().reportAgentSendAccepted(request, acceptance);
}

export function withLegacyChatMessageCommand<Result>(
  request: ChatCommandEnvelope,
  call: () => Promise<Result>,
  releaseAdmission?: () => void,
  executionOptions?: ChatCommandExecutionOptions,
): Promise<Result> {
  return installedMessagingPort().withLegacyChatMessageCommand(
    request,
    call,
    releaseAdmission,
    executionOptions,
  );
}

export function agentChatAddress(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ProjectChatAddress | BotChatAddress {
  return installedMessagingPort().agentChatAddress(
    projectId,
    worktreeId,
    chatId,
  );
}

export function automationInfoMessageId(userMessageId: string): string {
  return installedMessagingPort().automationInfoMessageId(userMessageId);
}

export function buildAutomationInfoMessage(
  request: unknown,
  userMessageId: string,
  existingMessages?: readonly PersistedChatMessage[],
  timestamp?: number,
): PersistedChatMessage | null {
  return installedMessagingPort().buildAutomationInfoMessage(
    request,
    userMessageId,
    existingMessages,
    timestamp,
  );
}

export function isAutomationRunInput(
  request: Pick<
    ChatSendMessageRequest,
    'userMessageId' | 'agentSenderProvenance' | 'nativeAutomationRunInputId'
  >,
): boolean {
  return installedMessagingPort().isAutomationRunInput(request);
}

export function isWorkflowAuthorLookupUnavailable(
  error: AgentSenderContextError,
  request: ChatSendMessageRequest,
): boolean {
  return installedMessagingPort().isWorkflowAuthorLookupUnavailable(
    error,
    request,
  );
}

export function revalidateAgentSteeringActor(
  actor: ChatAgentSentInfo['sender'],
  targetProjectId: string,
  rowProvenance?: unknown,
): Promise<void> {
  return installedMessagingPort().revalidateAgentSteeringActor(
    actor,
    targetProjectId,
    rowProvenance,
  );
}

export function guardBotEntry(
  projectId: string,
  targets?: readonly string[],
): Promise<void> {
  return installedMessagingPort().guardBotEntry(projectId, targets);
}

export function recordBotChatSteeredInput(input: BotChatInput): void {
  return installedMessagingPort().recordBotChatSteeredInput(input);
}

export function isBotPrimaryScopeTask(botId: string, taskId: string): boolean {
  return installedMessagingPort().isBotPrimaryScopeTask(botId, taskId);
}

export function resolveBotPrimaryAddress(address: {
  readonly botId: string;
  readonly taskId: string;
  readonly chatId: string;
}): BotPrimaryAddressResolution {
  return installedMessagingPort().resolveBotPrimaryAddress(address);
}

export function ensureBotRegistryLoaded(): Promise<void> {
  return installedMessagingPort().ensureBotRegistryLoaded();
}

export function requireBotWorkspace(botId: string): RegisteredBot {
  return installedMessagingPort().requireBotWorkspace(botId);
}

export function readBotEntries(botId: string): Promise<CoworkWorkEntryData[]> {
  return installedMessagingPort().readBotEntries(botId);
}

export function requireBotAccess(
  caller: ProjectDiscoveryCaller,
): Promise<BotAccessContext> {
  return installedMessagingPort().requireBotAccess(caller);
}
