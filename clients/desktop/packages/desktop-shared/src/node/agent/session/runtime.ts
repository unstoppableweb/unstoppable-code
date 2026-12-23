/*
 * In-process session core runtime assembler (CAN-9909, Lane 3 PR 3).
 *
 * Only the composing host (`desktop-runtime.ts` on Electron main, or the core
 * daemon's agent host) imports this module and installs its returned
 * `AgentSessionRuntimePort` into `@canopy/core-runtime/node/agent/session`.
 */
import type { AgentSessionRuntimePort } from '@canopy/core-runtime/node/agent/session';
import * as childToolsSettlement from './child-tools-settlement';
import * as sessionEventRouter from './session-event-router';
import * as sessionManager from './session-manager';
import * as typedSteerTurnModelConfig from './typed-steer-turn-model-config';
import * as utils from './utils';

export function createAgentSessionRuntime(): AgentSessionRuntimePort {
  return {
    // session-manager
    subscribeChatSessionActivity: sessionManager.subscribeChatSessionActivity,
    subscribeLiveBackgroundTasks: sessionManager.subscribeLiveBackgroundTasks,
    hasActiveChatTurns: sessionManager.hasActiveChatTurns,
    hasActiveChatWork: sessionManager.hasActiveChatWork,
    hasActiveChatWorkForWorktree: sessionManager.hasActiveChatWorkForWorktree,
    getChatSessionLiveness: sessionManager.getChatSessionLiveness,
    getChatTurnConcurrencySnapshot:
      sessionManager.getChatTurnConcurrencySnapshot,
    hasActiveChatTurnsForProject: sessionManager.hasActiveChatTurnsForProject,
    hasActiveChatTurnsForWorktree: sessionManager.hasActiveChatTurnsForWorktree,
    restrictSessionApprovalRules: sessionManager.restrictSessionApprovalRules,
    canReuseSession: sessionManager.canReuseSession,
    getSessionChangedOptions: sessionManager.getSessionChangedOptions,
    canPreserveSessionCapabilitySnapshot:
      sessionManager.canPreserveSessionCapabilitySnapshot,
    getSession: sessionManager.getSession,
    getSessionDeferredToolsAllowed:
      sessionManager.getSessionDeferredToolsAllowed,
    getSessionPluginSelections: sessionManager.getSessionPluginSelections,
    drainChatSessionEvents: sessionManager.drainChatSessionEvents,
    getSessionProviderType: sessionManager.getSessionProviderType,
    getSessionExecutionHarness: sessionManager.getSessionExecutionHarness,
    isSessionAiCreditsRouted: sessionManager.isSessionAiCreditsRouted,
    getSessionAiCreditsRoutedState:
      sessionManager.getSessionAiCreditsRoutedState,
    isSessionAccountProxyRouted: sessionManager.isSessionAccountProxyRouted,
    getActiveChatIds: sessionManager.getActiveChatIds,
    getActiveSessionInfos: sessionManager.getActiveSessionInfos,
    getAllActiveSessionInfos: sessionManager.getAllActiveSessionInfos,
    refreshCodexSessionsAfterMcpOAuth:
      sessionManager.refreshCodexSessionsAfterMcpOAuth,
    destroySession: sessionManager.destroySession,
    destroyWorktreeSessions: sessionManager.destroyWorktreeSessions,
    destroyAllSessions: sessionManager.destroyAllSessions,
    suppressCodexAuthenticationRecovery:
      sessionManager.suppressCodexAuthenticationRecovery,
    getCodexAuthenticationActiveWorkCount:
      sessionManager.getCodexAuthenticationActiveWorkCount,
    pauseCodexSessionsForAuthentication:
      sessionManager.pauseCodexSessionsForAuthentication,
    destroySessionsByProvider: sessionManager.destroySessionsByProvider,
    destroySessionsByModel: sessionManager.destroySessionsByModel,
    beginSessionTurnPreparation: sessionManager.beginSessionTurnPreparation,
    releaseSessionTurnPreparationOnActivation:
      sessionManager.releaseSessionTurnPreparationOnActivation,
    currentSessionPolicyRevision: sessionManager.currentSessionPolicyRevision,
    beginSessionPolicyChange: sessionManager.beginSessionPolicyChange,
    sessionPolicyChangesSettled: sessionManager.sessionPolicyChangesSettled,
    chatSessionAwaitsNewRoute: sessionManager.chatSessionAwaitsNewRoute,
    releaseChatSessionWhenIdle: sessionManager.releaseChatSessionWhenIdle,
    updateClaudeSessionIdleTimeoutMinutes:
      sessionManager.updateClaudeSessionIdleTimeoutMinutes,
    releaseIdleClaudeSessionsForMemoryPressure:
      sessionManager.releaseIdleClaudeSessionsForMemoryPressure,
    invalidateProviderAuthSessions:
      sessionManager.invalidateProviderAuthSessions,
    invalidateModelGatewaySessions:
      sessionManager.invalidateModelGatewaySessions,
    invalidateSessionsForOrganizations:
      sessionManager.invalidateSessionsForOrganizations,
    stopTaskForSession: sessionManager.stopTaskForSession,
    getSessionGlobalInstructionsSnapshot:
      sessionManager.getSessionGlobalInstructionsSnapshot,
    getSessionTurnSettings: sessionManager.getSessionTurnSettings,
    sessionHasActiveTurnOrNativeWork:
      sessionManager.sessionHasActiveTurnOrNativeWork,
    updateSessionModel: sessionManager.updateSessionModel,
    updateSessionTurnSettingsModel:
      sessionManager.updateSessionTurnSettingsModel,
    getSessionSelectedModel: sessionManager.getSessionSelectedModel,
    markSessionForNextTurnRecreation:
      sessionManager.markSessionForNextTurnRecreation,
    markManagedDelegationSessionsForNextTurnRecreation:
      sessionManager.markManagedDelegationSessionsForNextTurnRecreation,
    markCodexSessionsForNextTurnRecreation:
      sessionManager.markCodexSessionsForNextTurnRecreation,
    markBotSessionsForInstructionsChange:
      sessionManager.markBotSessionsForInstructionsChange,
    shouldRecreateSessionOnNextTurn:
      sessionManager.shouldRecreateSessionOnNextTurn,
    getSessionRecreateReasons: sessionManager.getSessionRecreateReasons,
    chatHasNativeBackgroundWork: sessionManager.chatHasNativeBackgroundWork,
    updateCodexSessionIdleTimeoutMinutes:
      sessionManager.updateCodexSessionIdleTimeoutMinutes,
    cancelActiveChatTurn: sessionManager.cancelActiveChatTurn,
    getProviderTurnUserMessageId: sessionManager.getProviderTurnUserMessageId,
    cancelCurrentChatTurn: sessionManager.cancelCurrentChatTurn,
    requestChatTurnCancel: sessionManager.requestChatTurnCancel,
    markChatSessionIdle: sessionManager.markChatSessionIdle,
    getCodexNativeSubagentInterruptState:
      sessionManager.getCodexNativeSubagentInterruptState,
    getClaudeNativeSubagentTaskForSession:
      sessionManager.getClaudeNativeSubagentTaskForSession,
    markSessionTeardownCause: sessionManager.markSessionTeardownCause,
    getLiveBackgroundTaskSnapshot: sessionManager.getLiveBackgroundTaskSnapshot,
    listLiveBackgroundTaskOwners: sessionManager.listLiveBackgroundTaskOwners,
    getRecordedTaskOutput: sessionManager.getRecordedTaskOutput,
    getLiveBackgroundTasksForChat: sessionManager.getLiveBackgroundTasksForChat,
    getChildToolLiveness: sessionManager.getChildToolLiveness,

    // session-event-router
    getTurnRootAcceptance: sessionEventRouter.getTurnRootAcceptance,
    isOwnedDelegationEvent: sessionEventRouter.isOwnedDelegationEvent,
    activatePendingTurnRoute: sessionEventRouter.activatePendingTurnRoute,
    discardPendingTurnRoute: sessionEventRouter.discardPendingTurnRoute,
    getLiveRoutedSession: sessionEventRouter.getLiveRoutedSession,
    parkBehindWake: sessionEventRouter.parkBehindWake,
    getOrCreateRoutedSession: sessionEventRouter.getOrCreateRoutedSession,
    ...(typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? {
          applyE2eIngestedLiveBackgroundTaskEvent:
            sessionManager.applyE2eIngestedLiveBackgroundTaskEvent,
          getRoutedSessionPressureSnapshot:
            sessionEventRouter.getRoutedSessionPressureSnapshot,
        }
      : {}),

    // typed-steer-turn-model-config
    captureTypedSteerTurnModelConfig:
      typedSteerTurnModelConfig.captureTypedSteerTurnModelConfig,
    typedSteerMatchesTurn: typedSteerTurnModelConfig.typedSteerMatchesTurn,

    // child-tools-settlement
    startChildToolsSettlement: childToolsSettlement.startChildToolsSettlement,

    // utils
    generateChatSummary: utils.generateChatSummary,
  };
}
