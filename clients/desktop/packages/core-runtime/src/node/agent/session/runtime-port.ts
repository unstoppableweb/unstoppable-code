import type { ChildToolLiveness } from '@canopy/agent-transcript';
import type { AssistantMode } from '@canopy/agent-transcript/chat-state/assistant-mode';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

import type {
  ChatTurnFrame,
  ChatTurnFrameIngestResult,
} from '../../chat/host/turn-frames';
import { hasExternalChatWork } from '../session-events/external-chat-work';
import {
  createSingleHostSlot,
  type SessionChatDispatchParkedOutcome,
} from './host-port';
import type {
  ActivityLiveBgTask,
  ActivityLiveBgTasksChatState,
  AgentChatTarget,
  AgentSession,
  AgentSessionHostInterfacePort,
  AgentSessionOptions,
  ChatActiveSessionInfo,
  ChatSendMessageRequest,
  ChatSessionActivityListener,
  ChatTurnConcurrencySnapshot,
  ChatTurnRootAcceptance,
  ChildToolsSettlementHandle,
  ClaudeNativeSubagentTask,
  CodexChatScope,
  CodexNativeSubagentInterruptState,
  IdleChatSessionReleaseDecision,
  LiveBackgroundTaskOwner,
  LiveBackgroundTasksListener,
  ResolvedAgentModelConfig,
  RoutedSessionPressureSnapshot,
  SessionRecreateReason,
  SessionStopCause,
  SessionTurnSettings,
  SteeringTarget,
  StopBackgroundTaskOutcome,
  SummaryResult,
  TurnRouteLifecycle,
} from './types';

export interface ActiveSessionCapabilityProfile {
  assistantMode: AssistantMode;
  codeGraphToolsAdvertised: boolean;
  interfaceTools?: readonly InterfaceToolName[];
}

export interface ChildToolsSettlementDependencies {
  listLiveBackgroundTaskOwners: () => LiveBackgroundTaskOwner[];
  subscribeLiveBackgroundTasks: (
    listener: LiveBackgroundTasksListener,
  ) => () => void;
  drainCurrentSessionEvents: (target: AgentChatTarget) => Promise<void>;
  ingestProviderEvent: (
    frame: ChatTurnFrame,
  ) => Promise<ChatTurnFrameIngestResult>;
}

export interface SessionEventRouterTestExports {
  currentRouteCount: () => number;
  pendingRouteCount: () => number;
  reset: () => void;
}

export interface ProviderContractGuardScope {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AgentSessionRuntimePort {
  readonly subscribeChatSessionActivity: (
    listener: ChatSessionActivityListener,
  ) => () => void;
  readonly subscribeLiveBackgroundTasks: (
    listener: LiveBackgroundTasksListener,
  ) => () => void;
  readonly hasActiveChatTurns: () => boolean;
  readonly hasActiveChatWork: () => boolean;
  readonly hasActiveChatWorkForWorktree: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  readonly getChatSessionLiveness: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => { foreground: boolean; background: boolean };
  readonly getChatTurnConcurrencySnapshot: () => ChatTurnConcurrencySnapshot;
  readonly hasActiveChatTurnsForProject: (projectId: string) => boolean;
  readonly hasActiveChatTurnsForWorktree: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  readonly restrictSessionApprovalRules: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    rules: readonly ApprovalRule[],
  ) => void;
  readonly canReuseSession: (opts: AgentSessionOptions) => Promise<boolean>;
  readonly getSessionChangedOptions: (
    opts: AgentSessionOptions,
  ) => Promise<string[]>;
  readonly canPreserveSessionCapabilitySnapshot: (
    opts: AgentSessionOptions,
  ) => Promise<boolean>;
  readonly getSession: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => AgentSession | undefined;
  readonly getSessionDeferredToolsAllowed: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean | undefined;
  readonly getSessionPluginSelections: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => ChatTabPluginSelections | undefined;
  readonly drainChatSessionEvents: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => Promise<void>;
  readonly getSessionProviderType: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => AgentProviderType | undefined;
  readonly getSessionExecutionHarness: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => AgentSessionOptions['executionHarness'];
  readonly isSessionAiCreditsRouted: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly getSessionAiCreditsRoutedState: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean | undefined;
  readonly isSessionAccountProxyRouted: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly isSessionNativeLogin: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly getActiveChatIds: (
    projectId: string,
    worktreeId: string,
  ) => string[];
  readonly getActiveSessionInfos: (
    projectId: string,
    worktreeId: string,
  ) => ChatActiveSessionInfo[];
  readonly getAllActiveSessionInfos: () => ChatActiveSessionInfo[];
  readonly hasLiveChatProviderSession: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly getUnsettledChatSessions: (
    projectId: string,
  ) => { worktreeId: string; chatId: string; starting: boolean }[];
  readonly forceEndSessionTeardowns: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    endProcesses: (sessionInstanceId: string) => Promise<void>,
    settleMs: number,
  ) => Promise<boolean>;
  readonly refreshCodexSessionsAfterMcpOAuth: (input: {
    serverId: string;
    configId: string;
  }) => Promise<void>;
  readonly destroySession: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    options?: {
      suppressObservabilityInterrupt?: boolean;
      retainDelegations?: boolean;
      closesChat?: boolean;
      isStillMeant?: () => boolean;
    },
  ) => Promise<void>;
  readonly destroyWorktreeSessions: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  readonly destroyAllSessions: (options?: {
    recordInterrupted?: boolean;
  }) => Promise<void>;
  readonly suppressCodexAuthenticationRecovery: (
    target: AgentChatTarget,
  ) => Promise<boolean>;
  readonly getCodexAuthenticationActiveWorkCount: () => number;
  readonly pauseCodexSessionsForAuthentication: (attemptId: string) => {
    paused: Promise<number>;
    release: () => void;
  };
  readonly destroySessionsByProvider: (
    providerType: AgentProviderType,
  ) => Promise<void>;
  readonly destroySessionsByModel: (model: ChatModel) => Promise<void>;
  readonly beginSessionTurnPreparation: (key: string) => () => void;
  readonly releaseSessionTurnPreparationOnActivation: (
    key: string,
    release: () => void,
  ) => void;
  readonly currentSessionPolicyRevision: () => number;
  readonly beginSessionPolicyChange: () => () => void;
  readonly sessionPolicyChangesSettled: (timeoutMs: number) => Promise<boolean>;
  readonly chatSessionAwaitsNewRoute: (key: string) => boolean;
  readonly releaseChatSessionWhenIdle: (
    target: AgentChatTarget,
    confirm: () => Promise<IdleChatSessionReleaseDecision>,
  ) => void;
  readonly updateClaudeSessionIdleTimeoutMinutes: (minutes: number) => void;
  readonly releaseIdleClaudeSessionsForMemoryPressure: () => number;
  readonly invalidateProviderAuthSessions: (
    providerType: Extract<AgentProviderType, 'claude' | 'codex'>,
    reason: string,
    options?: {
      activeTurnPolicy?: 'interrupt' | 'preserve';
      preservePreparingTurns?: boolean;
    },
  ) => Promise<void>;
  readonly invalidateModelGatewaySessions: (
    organizationId: string,
    reason: string,
    options?: { activeTurnPolicy?: 'interrupt' | 'preserve' },
  ) => Promise<void>;
  readonly invalidateSessionsForOrganizations: (
    organizationIds: readonly string[] | 'all-org-owned',
    reason: string,
    options?: {
      activeTurnPolicy?: 'interrupt' | 'preserve';
      personalOrganizationIds?: readonly string[];
    },
  ) => Promise<void>;
  readonly stopTaskForSession: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    taskId: string,
  ) => Promise<StopBackgroundTaskOutcome>;
  readonly getSessionGlobalInstructionsSnapshot: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string | undefined;
  readonly getSessionTurnSettings: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => SessionTurnSettings | undefined;
  readonly sessionHasActiveTurnOrNativeWork: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly updateSessionTurnSettingsModel: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    model: ChatModel,
  ) => void;
  readonly updateSessionModel: (key: string, model: ChatModel) => void;
  readonly getSessionSelectedModel: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => ChatModel | undefined;
  readonly markSessionForNextTurnRecreation: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    reason?: SessionRecreateReason,
  ) => void;
  readonly markManagedDelegationSessionsForNextTurnRecreation: (
    nextMode: AgentSessionOptions['managedDelegationMode'],
  ) => void;
  readonly markCodexSessionsForNextTurnRecreation: (
    scope: CodexChatScope,
  ) => void;
  readonly markBotSessionsForInstructionsChange: (projectId: string) => void;
  readonly shouldRecreateSessionOnNextTurn: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly getSessionRecreateReasons: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => readonly SessionRecreateReason[];
  readonly chatHasNativeBackgroundWork: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly updateCodexSessionIdleTimeoutMinutes: (minutes: number) => void;
  readonly cancelActiveChatTurn: (
    key: string,
    userMessageId: string,
  ) => boolean;
  readonly getProviderTurnUserMessageId: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string | undefined;
  readonly cancelCurrentChatTurn: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
  readonly requestChatTurnCancel: (key: string, userMessageId: string) => void;
  readonly markChatSessionIdle: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => void;
  readonly getCodexNativeSubagentInterruptState: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    subagentThreadId: string,
  ) => CodexNativeSubagentInterruptState;
  readonly getClaudeNativeSubagentTaskForSession: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    toolUseId: string,
  ) => ClaudeNativeSubagentTask | undefined;
  readonly markSessionTeardownCause: (
    key: string,
    cause: SessionStopCause,
  ) => void;
  readonly getLiveBackgroundTaskSnapshot: (
    projectId: string,
    worktreeId: string,
  ) => Record<string, ActivityLiveBgTasksChatState>;
  readonly listLiveBackgroundTaskOwners: () => LiveBackgroundTaskOwner[];
  readonly getRecordedTaskOutput: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    taskId: string,
  ) => { outputFile: string; live: boolean } | undefined;
  readonly getLiveBackgroundTasksForChat: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => ActivityLiveBgTask[] | undefined;
  readonly getChildToolLiveness: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => ChildToolLiveness;
  readonly applyE2eIngestedLiveBackgroundTaskEvent?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    data: unknown,
  ) => void;

  readonly getTurnRootAcceptance: (
    data: unknown,
  ) => ChatTurnRootAcceptance | undefined;
  readonly isOwnedDelegationEvent: (data: unknown) => boolean;
  readonly activatePendingTurnRoute: (
    scope: AgentChatTarget,
    dispatchOwner: symbol,
    operationEpoch: number,
  ) => void;
  readonly discardPendingTurnRoute: (
    scope: AgentChatTarget,
    dispatchOwner: symbol,
    operationEpoch: number,
  ) => Promise<void>;
  readonly getLiveRoutedSession: (
    scope: AgentChatTarget,
  ) => AgentSession | undefined;
  readonly parkBehindWake: (
    scope: AgentChatTarget,
    parked: SessionChatDispatchParkedOutcome,
  ) => Promise<never>;
  readonly getOrCreateRoutedSession: (
    options: AgentSessionOptions,
    onEvent: (
      data: unknown,
      markPersistenceSettled?: () => void,
    ) => void | Promise<void>,
    interfacePort: AgentSessionHostInterfacePort,
    lifecycle: TurnRouteLifecycle,
  ) => Promise<AgentSession>;
  readonly getRoutedSessionPressureSnapshot?: (
    target: AgentChatTarget,
  ) => RoutedSessionPressureSnapshot;

  readonly captureTypedSteerTurnModelConfig: (
    session: AgentSession,
    turnId: string,
    modelConfig: ResolvedAgentModelConfig,
    request?: ChatSendMessageRequest,
    admitsFollowUp?: (followUp: ChatSendMessageRequest) => Promise<boolean>,
  ) => void;
  readonly typedSteerMatchesTurn: (
    session: AgentSession | undefined,
    provider: ChatSteeringCapabilities['provider'],
    turnId: string,
    request: ChatSendMessageRequest,
  ) => Promise<
    { target: SteeringTarget; stillMatches: () => boolean } | undefined
  >;

  readonly startChildToolsSettlement: (
    injectedDependencies?: Partial<ChildToolsSettlementDependencies>,
  ) => ChildToolsSettlementHandle;

  readonly generateChatSummary: (
    userMessage: string,
    options?: {
      model?: string;
      thinkingLevel?: ThinkingLevel;
      cwd?: string;
      workspaceId?: string;
      workOwner?: WorkOwner | null;
      observabilityTaskKey?: string;
      modelConfig?: AgentModelConfig;
      purpose?: 'chat-title';
    },
  ) => Promise<SummaryResult>;
}

export class AgentSessionRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its AgentSessionRuntimePort.');
    this.name = 'AgentSessionRuntimeNotConfiguredError';
  }
}

export class AgentSessionRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its AgentSessionRuntimePort.');
    this.name = 'AgentSessionRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyAgentSessionRuntimeTestResolver:
    | (() => AgentSessionRuntimePort)
    | undefined;
}

export const [
  configureAgentSessionRuntime,
  hasAgentSessionRuntime,
  agentSessionRuntime,
  onAgentSessionRuntimeConfigured,
  setAgentSessionRuntimeTestResolver,
  resetAgentSessionRuntimeForTests,
] = createSingleHostSlot<AgentSessionRuntimePort>(
  () => new AgentSessionRuntimeNotConfiguredError(),
  () => new AgentSessionRuntimeAlreadyConfiguredError(),
  () => globalThis.__canopyAgentSessionRuntimeTestResolver,
  (resolver) => {
    globalThis.__canopyAgentSessionRuntimeTestResolver = resolver;
  },
);

function fwd<A extends readonly unknown[], R>(
  select: (runtime: AgentSessionRuntimePort) => (...args: A) => R,
): (...args: A) => R {
  return (...args: A): R => select(agentSessionRuntime())(...args);
}

function sub<A extends readonly unknown[]>(
  select: (runtime: AgentSessionRuntimePort) => (...args: A) => () => void,
): (...args: A) => () => void {
  return (...args: A): (() => void) => {
    if (hasAgentSessionRuntime()) return select(agentSessionRuntime())(...args);
    let unsubscribe: (() => void) | undefined;
    const detach = onAgentSessionRuntimeConfigured(
      (runtime) => {
        detach();
        unsubscribe = select(runtime)(...args);
      },
      () => {
        unsubscribe?.();
        unsubscribe = undefined;
      },
    );
    return (): void => {
      detach();
      unsubscribe?.();
      unsubscribe = undefined;
    };
  };
}

export const subscribeChatSessionActivity: AgentSessionRuntimePort['subscribeChatSessionActivity'] =
  /* @__PURE__ */ sub((r) => r.subscribeChatSessionActivity);
export const subscribeLiveBackgroundTasks: AgentSessionRuntimePort['subscribeLiveBackgroundTasks'] =
  /* @__PURE__ */ sub((r) => r.subscribeLiveBackgroundTasks);
export const hasActiveChatTurns: AgentSessionRuntimePort['hasActiveChatTurns'] =
  /* @__PURE__ */ fwd((r) => r.hasActiveChatTurns);
const hasOwnChatWork: AgentSessionRuntimePort['hasActiveChatWork'] =
  /* @__PURE__ */ fwd((r) => r.hasActiveChatWork);
export const hasActiveChatWork: AgentSessionRuntimePort['hasActiveChatWork'] =
  () => hasOwnChatWork() || hasExternalChatWork();
export const getChatSessionLiveness: AgentSessionRuntimePort['getChatSessionLiveness'] =
  /* @__PURE__ */ fwd((r) => r.getChatSessionLiveness);
export const getChatTurnConcurrencySnapshot: AgentSessionRuntimePort['getChatTurnConcurrencySnapshot'] =
  /* @__PURE__ */ fwd((r) => r.getChatTurnConcurrencySnapshot);
export const hasActiveChatTurnsForWorktree: AgentSessionRuntimePort['hasActiveChatTurnsForWorktree'] =
  /* @__PURE__ */ fwd((r) => r.hasActiveChatTurnsForWorktree);
export const restrictSessionApprovalRules: AgentSessionRuntimePort['restrictSessionApprovalRules'] =
  /* @__PURE__ */ fwd((r) => r.restrictSessionApprovalRules);
export const canReuseSession: AgentSessionRuntimePort['canReuseSession'] =
  /* @__PURE__ */ fwd((r) => r.canReuseSession);
export const canPreserveSessionCapabilitySnapshot: AgentSessionRuntimePort['canPreserveSessionCapabilitySnapshot'] =
  /* @__PURE__ */ fwd((r) => r.canPreserveSessionCapabilitySnapshot);
export const getSession: AgentSessionRuntimePort['getSession'] =
  /* @__PURE__ */ fwd((r) => r.getSession);
export const getSessionDeferredToolsAllowed: AgentSessionRuntimePort['getSessionDeferredToolsAllowed'] =
  /* @__PURE__ */ fwd((r) => r.getSessionDeferredToolsAllowed);
export const getSessionPluginSelections: AgentSessionRuntimePort['getSessionPluginSelections'] =
  /* @__PURE__ */ fwd((r) => r.getSessionPluginSelections);
export const drainChatSessionEvents: AgentSessionRuntimePort['drainChatSessionEvents'] =
  /* @__PURE__ */ fwd((r) => r.drainChatSessionEvents);
export const getSessionProviderType: AgentSessionRuntimePort['getSessionProviderType'] =
  /* @__PURE__ */ fwd((r) => r.getSessionProviderType);
export const getSessionExecutionHarness: AgentSessionRuntimePort['getSessionExecutionHarness'] =
  /* @__PURE__ */ fwd((r) => r.getSessionExecutionHarness);
export const isSessionAiCreditsRouted: AgentSessionRuntimePort['isSessionAiCreditsRouted'] =
  /* @__PURE__ */ fwd((r) => r.isSessionAiCreditsRouted);
export const getSessionAiCreditsRoutedState: AgentSessionRuntimePort['getSessionAiCreditsRoutedState'] =
  /* @__PURE__ */ fwd((r) => r.getSessionAiCreditsRoutedState);
export const isSessionAccountProxyRouted: AgentSessionRuntimePort['isSessionAccountProxyRouted'] =
  /* @__PURE__ */ fwd((r) => r.isSessionAccountProxyRouted);
export const isSessionNativeLogin: AgentSessionRuntimePort['isSessionNativeLogin'] =
  /* @__PURE__ */ fwd((r) => r.isSessionNativeLogin);
export const getActiveChatIds: AgentSessionRuntimePort['getActiveChatIds'] =
  /* @__PURE__ */ fwd((r) => r.getActiveChatIds);
export const getActiveSessionInfos: AgentSessionRuntimePort['getActiveSessionInfos'] =
  /* @__PURE__ */ fwd((r) => r.getActiveSessionInfos);
export const getAllActiveSessionInfos: AgentSessionRuntimePort['getAllActiveSessionInfos'] =
  /* @__PURE__ */ fwd((r) => r.getAllActiveSessionInfos);
export const hasLiveChatProviderSession: AgentSessionRuntimePort['hasLiveChatProviderSession'] =
  /* @__PURE__ */ fwd((r) => r.hasLiveChatProviderSession);
export const getUnsettledChatSessions: AgentSessionRuntimePort['getUnsettledChatSessions'] =
  /* @__PURE__ */ fwd((r) => r.getUnsettledChatSessions);
export const forceEndSessionTeardowns: AgentSessionRuntimePort['forceEndSessionTeardowns'] =
  /* @__PURE__ */ fwd((r) => r.forceEndSessionTeardowns);
export const refreshCodexSessionsAfterMcpOAuth: AgentSessionRuntimePort['refreshCodexSessionsAfterMcpOAuth'] =
  /* @__PURE__ */ fwd((r) => r.refreshCodexSessionsAfterMcpOAuth);
export const destroySession: AgentSessionRuntimePort['destroySession'] =
  /* @__PURE__ */ fwd((r) => r.destroySession);
export const destroyWorktreeSessions: AgentSessionRuntimePort['destroyWorktreeSessions'] =
  /* @__PURE__ */ fwd((r) => r.destroyWorktreeSessions);
export const destroyAllSessions: AgentSessionRuntimePort['destroyAllSessions'] =
  /* @__PURE__ */ fwd((r) => r.destroyAllSessions);
export const suppressCodexAuthenticationRecovery: AgentSessionRuntimePort['suppressCodexAuthenticationRecovery'] =
  /* @__PURE__ */ fwd((r) => r.suppressCodexAuthenticationRecovery);
export const destroySessionsByProvider: AgentSessionRuntimePort['destroySessionsByProvider'] =
  /* @__PURE__ */ fwd((r) => r.destroySessionsByProvider);
export const updateClaudeSessionIdleTimeoutMinutes: AgentSessionRuntimePort['updateClaudeSessionIdleTimeoutMinutes'] =
  /* @__PURE__ */ fwd((r) => r.updateClaudeSessionIdleTimeoutMinutes);
export const invalidateModelGatewaySessions: AgentSessionRuntimePort['invalidateModelGatewaySessions'] =
  /* @__PURE__ */ fwd((r) => r.invalidateModelGatewaySessions);
export const getSessionGlobalInstructionsSnapshot: AgentSessionRuntimePort['getSessionGlobalInstructionsSnapshot'] =
  /* @__PURE__ */ fwd((r) => r.getSessionGlobalInstructionsSnapshot);
export const getSessionTurnSettings: AgentSessionRuntimePort['getSessionTurnSettings'] =
  /* @__PURE__ */ fwd((r) => r.getSessionTurnSettings);
export const sessionHasActiveTurnOrNativeWork: AgentSessionRuntimePort['sessionHasActiveTurnOrNativeWork'] =
  /* @__PURE__ */ fwd((r) => r.sessionHasActiveTurnOrNativeWork);
export const updateSessionTurnSettingsModel: AgentSessionRuntimePort['updateSessionTurnSettingsModel'] =
  /* @__PURE__ */ fwd((r) => r.updateSessionTurnSettingsModel);
export const updateSessionModel: AgentSessionRuntimePort['updateSessionModel'] =
  /* @__PURE__ */ fwd((r) => r.updateSessionModel);
export const getSessionSelectedModel: AgentSessionRuntimePort['getSessionSelectedModel'] =
  /* @__PURE__ */ fwd((r) => r.getSessionSelectedModel);
export const markSessionForNextTurnRecreation: AgentSessionRuntimePort['markSessionForNextTurnRecreation'] =
  /* @__PURE__ */ fwd((r) => r.markSessionForNextTurnRecreation);
export const markCodexSessionsForNextTurnRecreation: AgentSessionRuntimePort['markCodexSessionsForNextTurnRecreation'] =
  /* @__PURE__ */ fwd((r) => r.markCodexSessionsForNextTurnRecreation);
export const markBotSessionsForInstructionsChange: AgentSessionRuntimePort['markBotSessionsForInstructionsChange'] =
  /* @__PURE__ */ fwd((r) => r.markBotSessionsForInstructionsChange);
export const shouldRecreateSessionOnNextTurn: AgentSessionRuntimePort['shouldRecreateSessionOnNextTurn'] =
  /* @__PURE__ */ fwd((r) => r.shouldRecreateSessionOnNextTurn);
export const getSessionRecreateReasons: AgentSessionRuntimePort['getSessionRecreateReasons'] =
  /* @__PURE__ */ fwd((r) => r.getSessionRecreateReasons);
export const chatHasNativeBackgroundWork: AgentSessionRuntimePort['chatHasNativeBackgroundWork'] =
  /* @__PURE__ */ fwd((r) => r.chatHasNativeBackgroundWork);
export const getProviderTurnUserMessageId: AgentSessionRuntimePort['getProviderTurnUserMessageId'] =
  /* @__PURE__ */ fwd((r) => r.getProviderTurnUserMessageId);
export const requestChatTurnCancel: AgentSessionRuntimePort['requestChatTurnCancel'] =
  /* @__PURE__ */ fwd((r) => r.requestChatTurnCancel);
export const markChatSessionIdle: AgentSessionRuntimePort['markChatSessionIdle'] =
  /* @__PURE__ */ fwd((r) => r.markChatSessionIdle);
export const markSessionTeardownCause: AgentSessionRuntimePort['markSessionTeardownCause'] =
  /* @__PURE__ */ fwd((r) => r.markSessionTeardownCause);
export const listLiveBackgroundTaskOwners: AgentSessionRuntimePort['listLiveBackgroundTaskOwners'] =
  /* @__PURE__ */ fwd((r) => r.listLiveBackgroundTaskOwners);
export const getLiveBackgroundTasksForChat: AgentSessionRuntimePort['getLiveBackgroundTasksForChat'] =
  /* @__PURE__ */ fwd((r) => r.getLiveBackgroundTasksForChat);
export const getChildToolLiveness: AgentSessionRuntimePort['getChildToolLiveness'] =
  /* @__PURE__ */ fwd((r) => r.getChildToolLiveness);
export function applyE2eIngestedLiveBackgroundTaskEvent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
): void {
  agentSessionRuntime().applyE2eIngestedLiveBackgroundTaskEvent?.(
    projectId,
    worktreeId,
    chatId,
    data,
  );
}

export const getTurnRootAcceptance: AgentSessionRuntimePort['getTurnRootAcceptance'] =
  /* @__PURE__ */ fwd((r) => r.getTurnRootAcceptance);
export const isOwnedDelegationEvent: AgentSessionRuntimePort['isOwnedDelegationEvent'] =
  /* @__PURE__ */ fwd((r) => r.isOwnedDelegationEvent);
export const activatePendingTurnRoute: AgentSessionRuntimePort['activatePendingTurnRoute'] =
  /* @__PURE__ */ fwd((r) => r.activatePendingTurnRoute);
export const discardPendingTurnRoute: AgentSessionRuntimePort['discardPendingTurnRoute'] =
  /* @__PURE__ */ fwd((r) => r.discardPendingTurnRoute);
export const getLiveRoutedSession: AgentSessionRuntimePort['getLiveRoutedSession'] =
  /* @__PURE__ */ fwd((r) => r.getLiveRoutedSession);
export const parkBehindWake: AgentSessionRuntimePort['parkBehindWake'] =
  /* @__PURE__ */ fwd((r) => r.parkBehindWake);
export const getOrCreateRoutedSession: AgentSessionRuntimePort['getOrCreateRoutedSession'] =
  /* @__PURE__ */ fwd((r) => r.getOrCreateRoutedSession);
export function getRoutedSessionPressureSnapshot(
  target: AgentChatTarget,
): RoutedSessionPressureSnapshot {
  const fn = agentSessionRuntime().getRoutedSessionPressureSnapshot;
  if (!fn) throw new Error('E2E only');
  return fn(target);
}

export const captureTypedSteerTurnModelConfig: AgentSessionRuntimePort['captureTypedSteerTurnModelConfig'] =
  /* @__PURE__ */ fwd((r) => r.captureTypedSteerTurnModelConfig);

export const generateChatSummary: AgentSessionRuntimePort['generateChatSummary'] =
  /* @__PURE__ */ fwd((r) => r.generateChatSummary);
