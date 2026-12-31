import type {
  ClaudeSessionHostBillingPort,
  ClaudeSessionHostObservabilityPort,
  ClaudeSessionHostPort,
  ClaudeSessionHostProcessPort,
  ClaudeSessionHostToolsPort,
  ClaudeSessionHostWorkspacePort,
} from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { resolveAccountProxySessionRoute } from '../account-proxy/routing';
import { watchAccountProxySwitches } from '../account-proxy/switch-events';
import {
  ambientSecretDenyRules,
  ambientSecretModeChanged,
  openClaudeAmbientSecretEnv,
} from '../agent-secrets/ambient-env';
import { secretFileReadRedirect } from '../agent-secrets/secret-files';
import {
  detectAiCreditsNoBillingSource,
  startQuotaObservation,
} from '../agents/ai-credits-quota-state';
import {
  buildBrokeredOrgGatewayClaudeEnv,
  buildClaudeProxyEnv,
  emitAiCreditsNoBillingSource,
  emitAiCreditsRoutingStatus,
  emitAiCreditsUsageLimitReached,
  getAiCreditsRoutingContext,
  hasUserSuppliedProviderCredential,
  isAiCreditsChosenOverAccountProxy,
  resolveAiCreditsRoutingDecision,
  resolveOrgGatewayCredential,
  resolveSessionAiCreditsAttribution,
  routingAttemptOf,
} from '../agents/ai-credits-routing';
import {
  limitIsOfAnotherLogin,
  markLimitReachedIn,
} from '../agents/claude-limit-login';
import { recordHostedClaudeProcessDiagnostic } from '../agents/claude-process-diagnostics';
import {
  spawnClaudeCodeProcessOffMain,
  withholdClaudeProcessStdoutCreditUntil,
} from '../agents/claude-process-host-runner';
import { assertBotSessionPays } from '../agents/bot-session-payer';
import { managedDelegationEnabled } from '../agents/delegation/gate';
import { SkillUsageTracker } from '../agents/skill-usage-tracker';
import {
  captureSessionWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { ambientTurnClaudeToolRefusal } from '../app-advisor/ambient-turn-policy';
import {
  botModeToolRefusal,
  CANOPY_CLAUDE_TOOL_NAMES,
} from '../app-advisor/bot-mode-gate';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { BotToolCheckParamsSchema } from '@canopy/protocol/canopy-core';
import { BOT_MODE_CHECK_FAILED_MESSAGE } from '@canopy/desktop-shared/node/approvals/bot-mode-call';
import {
  isProviderNativelyAuthenticated,
  isProviderNativelyAuthenticatedBeforeRefusal,
  isProviderNativelyAuthenticatedForRouting,
  peekProviderAccountIdentity,
  refreshProviderAuthAfterNativeFailure,
} from '../auth/provider-auth-state';
import { planModeTrackedPlans } from '../canopy-runtime/plan-host-writers';
import {
  mayExposeLedgerTools,
  openLedgerChatTools,
} from '../canopy-tools/ledger-tools-runtime';
import { addSessionSlashCommands } from '../ipc/worktree-discovery';
import { recordChatEventDropped } from '../lib/chat-event-drop-diagnostics';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { readClaudeCodeGraphToolAnswer } from '@canopy/execution-engine/node/claude/code-graph-orientation';
import {
  CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
} from '@canopy/execution-engine/node/claude/code-graph-search-steering';
import {
  claudeCodeGraphOrientation,
  loadConfiguredClaudeCodeGraphSourceExtensions,
} from '../lib/claude-code-graph';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { buildCodeGraphAvailabilityPrompt } from '../lib/code-graph-availability-prompt';
import { createE2eClaudeQueryWithPrelude } from '../lib/e2e-claude-query-prelude';
import { getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  checkModelGatewayRoute,
  getCurrentModelGatewayIndex,
} from '../lib/model-gateway-state';
import { buildPlanFileSystemInstruction } from '../lib/plan-system-instructions';
import {
  readLatestPreferencesFile,
  readLocalMemoryEnabledPreference,
} from '../lib/preferences-store';
import { resolveWorkspaceRecordingSnapshot } from '../lib/resolve-workspace-display-name';
import { noteChatSessionEvent } from '../lib/transient-error-retry-service';
import {
  buildAccountProxyUsageLimitedEntry,
  buildUsageLimitedEntry,
  classifyAccountChangeResume,
} from '../lib/usage-limited-chats-recording';
import { recordUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { rejectAllForSession } from '../mcp/pending-requests';
import {
  captureClaudeContextSnapshot,
  claudeContextEndTokens,
} from '../observability/capture-fields';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { bindInMemoryAttachments } from '../pipeline-editor/workflow-turn-attachments';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { loadCachedInventory } from '../plugins/invocable-inventory-service';
import { normalizeInvocationToken } from '../plugins/invocation-prefix-normalizer';
import {
  resolveClaudeSessionPlugins,
  type ClaudeSessionPluginsOptions,
} from '../plugins/claude-session-plugins';
import { getAttentionTracker } from '../services/attention-tracker';
import { commitPendingPlanExit } from '../services/chat-state-plan-exit';

declare module '@canopy/desktop-shared/node/agent/providers/claude/session-host-port' {
  interface ClaudeSessionHostExtensionRegistry {
    chatEventDrop: Parameters<typeof recordChatEventDropped>[0];
    resolvePluginsOptions: ClaudeSessionPluginsOptions;
    mcpHttpProxyService: ReturnType<typeof getMcpHttpProxyService>;
    ledgerChatToolsOptions: Parameters<typeof openLedgerChatTools>[0];
    workflowTurnAttachments: Parameters<typeof bindInMemoryAttachments>[0];
    workflowAttachmentRefs: Parameters<typeof bindInMemoryAttachments>[2];
  }
}

function createBilling(): ClaudeSessionHostBillingPort {
  return {
    buildClaudeProxyEnv: (...args) => buildClaudeProxyEnv(...args),
    buildBrokeredOrgGatewayClaudeEnv: (...args) =>
      buildBrokeredOrgGatewayClaudeEnv(...args),
    resolveSessionAiCreditsAttribution: async (session) =>
      assertBotSessionPays(
        session,
        await resolveSessionAiCreditsAttribution(session),
      ),
    emitAiCreditsRoutingStatus: (...args) =>
      emitAiCreditsRoutingStatus(...args),
    emitAiCreditsUsageLimitReached: (...args) =>
      emitAiCreditsUsageLimitReached(...args),
    emitAiCreditsNoBillingSource: (...args) =>
      emitAiCreditsNoBillingSource(...args),
    getAiCreditsRoutingContext: (...args) =>
      getAiCreditsRoutingContext(...args),
    hasUserSuppliedProviderCredential: (...args) =>
      hasUserSuppliedProviderCredential(...args),
    isAiCreditsChosenOverAccountProxy: (...args) =>
      isAiCreditsChosenOverAccountProxy(...args),
    resolveAiCreditsRoutingDecision: (
      stored,
      provider,
      signedIn,
      override,
      workspaceId,
    ) =>
      resolveAiCreditsRoutingDecision(
        stored,
        provider,
        signedIn,
        override,
        undefined,
        limitIsOfAnotherLogin(provider, workspaceId),
      ),
    routingAttemptOf: (...args) => routingAttemptOf(...args),
    resolveOrgGatewayCredential: (...args) =>
      resolveOrgGatewayCredential(...args),
    checkModelGatewayRoute: (...args) => checkModelGatewayRoute(...args),
    getCurrentModelGatewayIndex: () => getCurrentModelGatewayIndex(),
    getMockLlmOrigin: () => getMockLlmOrigin(),
    detectAiCreditsNoBillingSource: (...args) =>
      detectAiCreditsNoBillingSource(...args),
    startQuotaObservation: (...args) => startQuotaObservation(...args),
    markProviderQuotaReached: (provider, resetsAt, observation, workspaceId) =>
      void markLimitReachedIn(
        workspaceId,
        'agent',
        provider,
        resetsAt,
        observation,
      ),
    isProviderNativelyAuthenticated: (...args) =>
      isProviderNativelyAuthenticated(...args),
    isProviderNativelyAuthenticatedBeforeRefusal: (...args) =>
      isProviderNativelyAuthenticatedBeforeRefusal(...args),
    isProviderNativelyAuthenticatedForRouting: (...args) =>
      isProviderNativelyAuthenticatedForRouting(...args),
    refreshProviderAuthAfterNativeFailure: (...args) =>
      refreshProviderAuthAfterNativeFailure(...args),
    peekProviderAccountIdentity: (provider, workspaceId) =>
      limitIsOfAnotherLogin(provider, workspaceId)
        ? null
        : peekProviderAccountIdentity(provider),
    resolveAccountProxySessionRoute: (...args) =>
      resolveAccountProxySessionRoute(...args),
    watchAccountProxySwitches: (sessionId, emit) =>
      watchAccountProxySwitches(sessionId, emit),
    captureSessionWorkOwner: (...args) => captureSessionWorkOwner(...args),
    resolveSessionWorkOwner: (...args) => resolveSessionWorkOwner(...args),
  };
}

function createObservability(): ClaudeSessionHostObservabilityPort {
  return {
    logError: (...args) => logMainProcessError(...args),
    recordChatEventDropped: (drop) => recordChatEventDropped(drop),
    recordUsageLimitedChat: (...args) => recordUsageLimitedChat(...args),
    buildUsageLimitedEntry: (...args) => buildUsageLimitedEntry(...args),
    buildAccountProxyUsageLimitedEntry: (...args) =>
      buildAccountProxyUsageLimitedEntry(...args),
    classifyAccountChangeResume: (...args) =>
      classifyAccountChangeResume(...args),
    resolveWorkspaceRecordingSnapshot: (...args) =>
      resolveWorkspaceRecordingSnapshot(...args),
    noteChatSessionEvent: (...args) => noteChatSessionEvent(...args),
    getAttentionTracker: () => getAttentionTracker(),
    getExecutionObservabilityIngest: () => getExecutionObservabilityIngest(),
    captureClaudeContextSnapshot: (...args) =>
      captureClaudeContextSnapshot(...args),
    claudeContextEndTokens: (...args) => claudeContextEndTokens(...args),
  };
}

const botToolRefusal: ClaudeSessionHostToolsPort['botModeToolRefusal'] = (
  chat,
  toolName,
  toolInput,
) => {
  if (!isBotProjectId(chat.projectId) || CANOPY_CLAUDE_TOOL_NAMES.has(toolName))
    return botModeToolRefusal(chat, toolName, toolInput);
  return (async () => {
    try {
      const { projectId, worktreeId, chatId } = chat;
      const params = BotToolCheckParamsSchema.parse({
        chat: { projectId, worktreeId, chatId },
        toolName,
        toolInput,
        toolUseId: chat.toolUseId || null,
      });
      const { checkBotToolInDaemon } = await import('../lib/daemon-bots-route');
      return await checkBotToolInDaemon(params);
    } catch (error) {
      logMainProcessWarn(
        '[bots] Bot tool check failed closed: check_threw',
        error instanceof Error ? error.name : typeof error,
      );
      return BOT_MODE_CHECK_FAILED_MESSAGE;
    }
  })();
};

function createTools(): ClaudeSessionHostToolsPort {
  return {
    resolvePlugins: (selections, projectId, worktreeId, chatId, options) =>
      resolveClaudeSessionPlugins(
        selections,
        projectId,
        worktreeId,
        chatId,
        options,
      ),
    resolveEffectiveChatPluginContext: (selections, target, overlay) =>
      resolveEffectiveChatPluginContext(selections, target, overlay, 'claude'),
    loadCachedInventory: (...args) => loadCachedInventory(...args),
    normalizeInvocationToken: (...args) => normalizeInvocationToken(...args),
    createSkillUsageTracker: (origin) => new SkillUsageTracker(origin),
    getMcpHttpProxyService: () => getMcpHttpProxyService(),
    rejectAllPendingMcpRequestsForSession: (sessionKey) =>
      rejectAllForSession(sessionKey),
    mayExposeLedgerTools: (target) => mayExposeLedgerTools(target),
    openLedgerChatTools: (options) => openLedgerChatTools(options),
    ambientTurnClaudeToolRefusal: (...args) =>
      ambientTurnClaudeToolRefusal(...args),
    botModeToolRefusal: (chat, toolName, toolInput) =>
      botToolRefusal(chat, toolName, toolInput),
    managedDelegationEnabled: (...args) => managedDelegationEnabled(...args),
    createManagedDelegationSession: async (options) => {
      const { createManagedDelegationSession } =
        await import('../agents/delegation/service');
      return createManagedDelegationSession(options);
    },
  };
}

function createWorkspace(): ClaudeSessionHostWorkspacePort {
  return {
    isCodeGraphAvailableForWorkspace: (...args) =>
      isCodeGraphAvailableForWorkspace(...args),
    buildCodeGraphAvailabilityPrompt: (...args) =>
      buildCodeGraphAvailabilityPrompt(...args),
    codeGraph: Object.freeze({
      get steeringContext(): string {
        return CLAUDE_CODE_GRAPH_STEERING_CONTEXT;
      },
      steerToolUse: (...args) =>
        claudeCodeGraphOrientation.steerToolUse(...args),
      isBuildToolName: (toolName) => isClaudeCodeGraphBuildToolName(toolName),
      isPostToolUse: (hookEventName, toolName) =>
        isClaudeCodeGraphPostToolUse(hookEventName, toolName),
      isToolName: (toolName) => isClaudeCodeGraphToolName(toolName),
      loadConfiguredSourceExtensions: (scope) =>
        loadConfiguredClaudeCodeGraphSourceExtensions(scope),
      beginToolCall: (...args) =>
        claudeCodeGraphOrientation.beginToolCall(...args),
      readToolAnswer: (toolResponse) =>
        readClaudeCodeGraphToolAnswer(toolResponse),
      recordOrientation: (...args) =>
        claudeCodeGraphOrientation.recordOrientation(...args),
    }),
    buildPlanFileSystemInstruction: (...args) =>
      buildPlanFileSystemInstruction(...args),
    commitPendingPlanExit: (...args) => commitPendingPlanExit(...args),
    trackedPlans: Object.freeze({
      readChatTabsFile: (...args) => readChatTabsFile(...args),
      createTrackedPlan: (input) =>
        planModeTrackedPlans.createTrackedPlan(input),
      updateTrackedPlan: (input) =>
        planModeTrackedPlans.updateTrackedPlan(input),
    }),
    addSessionSlashCommands: (...args) => addSessionSlashCommands(...args),
    bindInMemoryAttachments: (binding, turnId, refs) =>
      bindInMemoryAttachments(binding, turnId, refs),
    readLatestPreferencesFile: () => readLatestPreferencesFile(),
    readLocalMemoryEnabledPreference: () => readLocalMemoryEnabledPreference(),
    secretFileReadRedirect: (...args) => secretFileReadRedirect(...args),
    ambientSecretDenyRules: () => ambientSecretDenyRules(),
    ambientSecretModeChanged: (...args) => ambientSecretModeChanged(...args),
    openClaudeAmbientSecretEnv: (...args) =>
      openClaudeAmbientSecretEnv(...args),
  };
}

function createProcess(): ClaudeSessionHostProcessPort {
  return {
    spawnClaudeCodeProcessOffMain: (...args) =>
      spawnClaudeCodeProcessOffMain(...args),
    withholdClaudeProcessStdoutCreditUntil: (...args) =>
      withholdClaudeProcessStdoutCreditUntil(...args),
    recordHostedClaudeProcessDiagnostic: (...args) =>
      recordHostedClaudeProcessDiagnostic(...args),
    createE2eClaudeQueryWithPrelude: (input) =>
      __CANOPY_E2E__
        ? createE2eClaudeQueryWithPrelude(input)
        : input.createQuery(input.prompt),
    admitClaudeSessionMods: async (
      claudeConfigDir,
      sessionId,
      acceptedEpoch,
    ) => {
      const [service, preferences] = await Promise.all([
        import('../lib/claude-mod-admission-service'),
        import('../ipc/preferences'),
      ]);
      await service.admitClaudeSessionMods(
        claudeConfigDir,
        sessionId,
        acceptedEpoch,
        preferences.broadcastCommittedPreferences,
      );
    },
  };
}

export function createDesktopClaudeSessionHostPort(): ClaudeSessionHostPort {
  return Object.freeze({
    billing: Object.freeze(createBilling()),
    observability: Object.freeze(createObservability()),
    tools: Object.freeze(createTools()),
    workspace: Object.freeze(createWorkspace()),
    process: Object.freeze(createProcess()),
  });
}
