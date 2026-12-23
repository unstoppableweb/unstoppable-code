/*
 * Electron main's answer to the Claude session's host port (CAN-9909, Lane 3
 * PR 4b): `ClaudeRuntimeHostPort.session`, which the session in
 * `@canopy/desktop-shared/node/agent/providers/claude/claude-session` reaches
 * through its `./session-host` bridge. Every member forwards at call time to
 * the main service the session imported before the move, so the session runs
 * exactly as before, in main's process. Built by
 * `createDesktopClaudeRuntimeHostPort`.
 */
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
  markProviderQuotaReached,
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
import { recordHostedClaudeProcessDiagnostic } from '../agents/claude-process-diagnostics';
import {
  spawnClaudeCodeProcessOffMain,
  withholdClaudeProcessStdoutCreditUntil,
} from '../agents/claude-process-host-runner';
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
import {
  beginClaudeCodeGraphToolCall,
  isClaudeCodeGraphOrientationCurrent,
  readClaudeCodeGraphToolAnswer,
  recordClaudeCodeGraphOrientation,
} from '../lib/claude-code-graph-orientation';
import {
  CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
  buildClaudeCodeGraphPreToolUseContext,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
  loadConfiguredClaudeCodeGraphSourceExtensions,
} from '../lib/claude-code-graph-steering';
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
import { resolvePlugins } from '../plugins/plugin-resolver';
import { getAttentionTracker } from '../services/attention-tracker';
import { commitPendingPlanExit } from '../services/chat-state-plan-exit';

// Main's own shapes for the slots the Claude session only passes through.
declare module '@canopy/desktop-shared/node/agent/providers/claude/session-host-port' {
  interface ClaudeSessionHostExtensionRegistry {
    chatEventDrop: Parameters<typeof recordChatEventDropped>[0];
    resolvePluginsOptions: NonNullable<Parameters<typeof resolvePlugins>[4]>;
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
    resolveSessionAiCreditsAttribution: (...args) =>
      resolveSessionAiCreditsAttribution(...args),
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
    resolveAiCreditsRoutingDecision: (...args) =>
      resolveAiCreditsRoutingDecision(...args),
    routingAttemptOf: (...args) => routingAttemptOf(...args),
    resolveOrgGatewayCredential: (...args) =>
      resolveOrgGatewayCredential(...args),
    checkModelGatewayRoute: (...args) => checkModelGatewayRoute(...args),
    getCurrentModelGatewayIndex: () => getCurrentModelGatewayIndex(),
    getMockLlmOrigin: () => getMockLlmOrigin(),
    detectAiCreditsNoBillingSource: (...args) =>
      detectAiCreditsNoBillingSource(...args),
    startQuotaObservation: (...args) => startQuotaObservation(...args),
    markProviderQuotaReached: (...args) => markProviderQuotaReached(...args),
    isProviderNativelyAuthenticated: (...args) =>
      isProviderNativelyAuthenticated(...args),
    isProviderNativelyAuthenticatedBeforeRefusal: (...args) =>
      isProviderNativelyAuthenticatedBeforeRefusal(...args),
    isProviderNativelyAuthenticatedForRouting: (...args) =>
      isProviderNativelyAuthenticatedForRouting(...args),
    refreshProviderAuthAfterNativeFailure: (...args) =>
      refreshProviderAuthAfterNativeFailure(...args),
    peekProviderAccountIdentity: (...args) =>
      peekProviderAccountIdentity(...args),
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

function createTools(): ClaudeSessionHostToolsPort {
  return {
    resolvePlugins: (selections, projectId, worktreeId, chatId, options) =>
      resolvePlugins(selections, projectId, worktreeId, chatId, options),
    resolveEffectiveChatPluginContext: (...args) =>
      resolveEffectiveChatPluginContext(...args),
    loadCachedInventory: () => loadCachedInventory(),
    normalizeInvocationToken: (...args) => normalizeInvocationToken(...args),
    createSkillUsageTracker: (origin) => new SkillUsageTracker(origin),
    // The real service, not a wrapper: the session also hands it to
    // `resolvePlugins`. Its route parameter is main's `CanopyWorktreeSessionRoute`,
    // which the session builds in full; the port names the keys main requires.
    getMcpHttpProxyService: () => getMcpHttpProxyService(),
    rejectAllPendingMcpRequestsForSession: (sessionKey) =>
      rejectAllForSession(sessionKey),
    mayExposeLedgerTools: (target) => mayExposeLedgerTools(target),
    openLedgerChatTools: (options) => openLedgerChatTools(options),
    ambientTurnClaudeToolRefusal: (...args) =>
      ambientTurnClaudeToolRefusal(...args),
    botModeToolRefusal: (chat, toolName, toolInput) => {
      // App actions still gate at their route. Non-Bot chats retain the
      // separate carried-origin / live access policy.
      if (
        !isBotProjectId(chat.projectId) ||
        CANOPY_CLAUDE_TOOL_NAMES.has(toolName)
      )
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
          const { checkBotToolInDaemon } =
            await import('../lib/daemon-bots-route');
          return await checkBotToolInDaemon(params);
        } catch (error) {
          // CAN-10921: name the failure without echoing the call.
          logMainProcessWarn(
            '[bots] Bot tool check failed closed: check_threw',
            error instanceof Error ? error.name : typeof error,
          );
          return BOT_MODE_CHECK_FAILED_MESSAGE;
        }
      })();
    },
    managedDelegationEnabled: (...args) => managedDelegationEnabled(...args),
    // Loaded on first use, as the session did, to keep the delegation
    // service's import cycle out of main's startup.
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
      buildPreToolUseContext: (input) =>
        buildClaudeCodeGraphPreToolUseContext(input),
      isBuildToolName: (toolName) => isClaudeCodeGraphBuildToolName(toolName),
      isPostToolUse: (hookEventName, toolName) =>
        isClaudeCodeGraphPostToolUse(hookEventName, toolName),
      isToolName: (toolName) => isClaudeCodeGraphToolName(toolName),
      loadConfiguredSourceExtensions: (scope) =>
        loadConfiguredClaudeCodeGraphSourceExtensions(scope),
      beginToolCall: (...args) => beginClaudeCodeGraphToolCall(...args),
      isOrientationCurrent: (scope) =>
        isClaudeCodeGraphOrientationCurrent(scope),
      readToolAnswer: (toolResponse) =>
        readClaudeCodeGraphToolAnswer(toolResponse),
      recordOrientation: (...args) => recordClaudeCodeGraphOrientation(...args),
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
    // `__CANOPY_E2E__` is a build-time constant: production builds fold this
    // to the plain query and drop the E2E prelude module, as the session did.
    createE2eClaudeQueryWithPrelude: (input) =>
      __CANOPY_E2E__
        ? createE2eClaudeQueryWithPrelude(input)
        : input.createQuery(input.prompt),
    // Loaded on first use, as the session did: both modules sit on the
    // preferences IPC graph.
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
