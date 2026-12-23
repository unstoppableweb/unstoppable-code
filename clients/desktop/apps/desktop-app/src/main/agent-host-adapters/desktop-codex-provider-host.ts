import type { AgentBrokerPort } from '../agents/agent-broker-port';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import type { createManagedDelegationSession } from '../agents/delegation/service';
/*
 * Electron main's composition of `CodexProviderHostPort` (CAN-9909, Lane 3 PR 5).
 *
 * Only the composition root (`canopy-runtime/desktop-runtime.ts`) constructs
 * and installs this port; Codex provider modules in
 * `@canopy/desktop-shared/node/agent/providers/codex/*` never import Electron
 * or anything from `apps/desktop-app`. `app.isPackaged` for the Codex MCP
 * launcher flows exclusively through this adapter.
 */
import { app } from 'electron';
import type { GatewayModelEntry } from '@canopy/protocol/llm-gateway';
import type { CodexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';
import type {
  CodexCapabilityStore,
  CodexRuntimeService,
  CodexThreadHandle,
} from '@canopy/execution-engine/node/codex-runtime';
import type { AskForApproval } from '@canopy/execution-engine/node/codex-runtime/generated/v2/AskForApproval';
import type { DynamicToolFunctionSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolFunctionSpec';
import type { DynamicToolSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolSpec';
import type { GetAccountRateLimitsResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/GetAccountRateLimitsResponse';
import type { GetAccountResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/GetAccountResponse';
import type { SandboxMode } from '@canopy/execution-engine/node/codex-runtime/generated/v2/SandboxMode';
import type { SandboxPolicy } from '@canopy/execution-engine/node/codex-runtime/generated/v2/SandboxPolicy';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import type {
  CodexSpeedAvailability,
  CodexSpeedRouteFacts,
  CodexSpeedRouteProfile,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import type { ReadCodexSpeedRouteRequest } from '@canopy/execution-engine/types/codex-speed-capabilities';
import type { CodexReasoningProviderType } from '@canopy/execution-engine/lib/gateway-model-availability';
import type {
  AiCreditsScopeRequest,
  CodexSelectedCapabilityRoot,
  PreferencesData,
  ModelHarnessSource,
  SlashCommandData,
} from '@canopy/desktop-shared/types';
import type { LocalDelegationRunner } from '@canopy/desktop-shared/node/delegation/local-runner';
import type {
  CodexDelegationPreparation,
  buildCodexDelegationThreadParams as desktopSharedBuildCodexDelegationThreadParams,
  createCodexDelegationRunner as desktopSharedCreateCodexDelegationRunner,
} from '@canopy/desktop-shared/node/agent/providers/codex/codex-runner';
import type { CodexFunctionToolSpec } from '@canopy/desktop-shared/node/agent/providers/codex/dynamic-tool-spec';

import type { AccountProxyQuotaWait } from '../account-proxy/quota-wait';
import type { DelegateCanopyTools } from '../agents/delegation/canopy-tools';
import type { ChildLedgerTools } from '../agents/delegation/ledger-tools';
import type { DelegationNativePolicy } from '../agents/delegation/native-policy';

declare module '@canopy/core-runtime/node/agent/providers/codex' {
  interface CodexProviderHostExtensionRegistry {
    codexRuntimeService: CodexRuntimeService;
    codexCapabilityStore: CodexCapabilityStore;
    codexThreadHandle: CodexThreadHandle;
    codexAskForApproval: AskForApproval;
    codexSandboxMode: SandboxMode;
    codexSandboxPolicy: SandboxPolicy;
    codexDynamicToolSpec: DynamicToolSpec;
    codexFunctionToolSpecInput: DynamicToolFunctionSpec;
    codexFunctionToolSpec: CodexFunctionToolSpec;
    codexSelectedCapabilityRoot: CodexSelectedCapabilityRoot;
    slashCommandData: SlashCommandData;
    getAccountResponse: GetAccountResponse | null;
    getAccountRateLimitsResponse: GetAccountRateLimitsResponse | null;
    codexSpeedAvailability: CodexSpeedAvailability;
    codexSpeedRouteProfile: CodexSpeedRouteProfile;
    codexSpeedRouteFacts: CodexSpeedRouteFacts;
    readCodexSpeedRouteRequest: ReadCodexSpeedRouteRequest;
    modelHarnessSource: ModelHarnessSource;
    aiCreditsScopeRequest: AiCreditsScopeRequest;
    codexReasoningProviderType: CodexReasoningProviderType;
    gatewayModelEntries: GatewayModelEntry[];
    localDelegationRunner: LocalDelegationRunner;
    threadStartParams: ThreadStartParams;
    createCodexDelegationRunnerOptions: Parameters<
      typeof desktopSharedCreateCodexDelegationRunner
    >[0];
    buildCodexDelegationThreadParamsOptions: Parameters<
      typeof desktopSharedBuildCodexDelegationThreadParams
    >[0];
    accountProxyQuotaWait: AccountProxyQuotaWait;
    delegationNativePolicy: DelegationNativePolicy;
    delegateCanopyTools: DelegateCanopyTools;
    childLedgerTools: ChildLedgerTools;
    agentSecretTools: ReturnType<typeof agentSecretUseTools>;
    agentBrokerPort: AgentBrokerPort;
    agentInterfacePort: AgentInterfacePort;
    preferencesData: PreferencesData;
    appAdvisorToolContext: Parameters<
      typeof handleAppAdvisorDynamicToolCall
    >[2];
    showVisualHost: ReturnType<typeof createShowVisualHost>;
    ledgerChatToolsSession: Awaited<ReturnType<typeof openLedgerChatTools>>;
    ledgerChatToolsSessionOptions: Parameters<typeof openLedgerChatTools>[0];
    managedDelegationSession: Awaited<
      ReturnType<typeof createManagedDelegationSession>
    >;
    codexDelegateToolsOptions: Parameters<typeof createCodexDelegateTools>[0];
    codexDelegateToolGroup: ReturnType<typeof createCodexDelegateTools>;
    childLedgerRetention: typeof retainChildLedgerTools;
    workflowTurnAttachments: Parameters<typeof bindInMemoryAttachments>[0];
    canopyInjectedToolKey: Parameters<typeof executeCanopyInjectedTool>[0];
    canopyInjectedToolRuntime: Parameters<typeof executeCanopyInjectedTool>[2];
    canopyInjectedToolContext: NonNullable<
      Parameters<typeof executeCanopyInjectedTool>[3]
    >;
    showFilesRendererResult: Awaited<
      ReturnType<typeof requestShowFilesThroughLease>
    >;
    requestShowFilesInput: Parameters<typeof requestShowFilesThroughLease>[0];
    ledgerToolPromptOptions: Parameters<typeof ledgerToolPromptFor>[0];
    ledgerToolNames: Parameters<typeof buildLedgerPlanModeInstruction>[1];
    installedItemUninstallArgs: Parameters<
      typeof authorizeInstalledItemUninstall
    >;
    delegationCapabilityReloadHost: NonNullable<
      CodexDelegationPreparation['capabilityReload']
    >;
  }
}

import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import '../codex/runtime-host-adapter';
import { ACCOUNT_PROXY_CODEX_PROVIDER_ID } from '../account-proxy/codex-provider';
import {
  previewAccountProxySessionRoute,
  resolveAccountProxySessionRoute,
} from '../account-proxy/routing';
import { watchAccountProxySwitches } from '../account-proxy/switch-events';
import {
  assertAgentWorkerContext,
  currentAgentWorkerContext,
} from '../agent-runs/agent-worker-context';
import {
  ambientSecretModeChanged,
  openCodexAmbientSecretEnv,
} from '../agent-secrets/ambient-env';
import { isRunWithSecretsSupported } from '../agent-secrets/feature-gate';
import { agentSecretUseTools } from '../agent-secrets/secret-tool-runtime';
import {
  clearSessionProxyFailure,
  clearSessionStreamOutcome,
  consumeLocalStreamInterruption,
  consumeSessionProxyFailure,
  detectAiCreditsNoBillingSource,
  isCodexStreamDisconnectFailure,
  markProviderQuotaReached,
  recordSessionProxyFailure,
  recordSessionStreamOutcome,
  startQuotaObservation,
} from '../agents/ai-credits-quota-state';
import {
  buildCodexProxyConfigObject,
  buildOrgGatewayCodexBaseUrl,
  buildProxyBaseUrl,
  emitAiCreditsNoBillingSource,
  emitAiCreditsRoutingStatus,
  emitAiCreditsUsageLimitReached,
  getAiCreditsRoutingContext,
  hasUserSuppliedProviderCredential,
  isAiCreditsChosenOverAccountProxy,
  markOrgGatewayCredentialRejected,
  orgGatewayInferenceAdapterOption,
  resolveAiCreditsRoutingDecision,
  resolveGatewayModelEntry,
  resolveOrgGatewayCredential,
  resolveSessionAiCreditsAttribution,
  routingAttemptOf,
} from '../agents/ai-credits-routing';
import { delegateAppToolGuidance } from '../agents/delegation/canopy-tools';
import { DelegationChildNormalizer } from '../agents/delegation/child-row-normalizers';
import {
  childDelegationGuidance,
  createCodexDelegateTools,
} from '../agents/delegation/child-tools';
import {
  buildCodexDelegationPermissionProfiles,
  CODEX_DELEGATION_READ_ONLY_PROFILE,
  CODEX_DELEGATION_WRITE_PROFILE,
} from '../agents/delegation/codex-sandbox-profile';
import { createDefaultCommandOutputSpools } from '../agents/delegation/command-output-spools';
import { managedDelegationEnabled } from '../agents/delegation/gate';
import {
  childLedgerGuidance,
  retainChildLedgerTools,
} from '../agents/delegation/ledger-tools';
import {
  DELEGATION_STREAM_PREVIEW_LIMITS,
  DelegationTranscriptRecorder,
} from '../agents/delegation/transcript-recorder';
import { SkillUsageTracker } from '../agents/skill-usage-tracker';
import {
  captureSessionWorkOwner,
  resolveAiCreditsScopeOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import {
  buildAppAdvisorDynamicToolSpecs,
  handleAppAdvisorDynamicToolCall,
} from '../app-advisor/codex-dynamic-tools';
import { APPROVAL_REQUEST_RESOLVED } from '../approvals/approval-service';
import {
  isProviderNativelyAuthenticated,
  isProviderNativelyAuthenticatedBeforeRefusal,
  isProviderNativelyAuthenticatedForRouting,
  peekProviderAccountIdentity,
  refreshProviderAuthAfterNativeFailure,
} from '../auth/provider-auth-state';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { botChatSessionHasMemoryTools } from '../bots/memory-session';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { isBotWorkEnabled } from '../bots/bot-work-rollout';
import { VISUAL_PREVIEW_BUDGETS } from '../browser/visual-preview-types';
import { executeCanopyInjectedTool } from '../canopy-tools/core';
import {
  ASK_USER_QUESTION_DESCRIPTION,
  BUILD_OR_UPDATE_CODE_GRAPH_DESCRIPTION,
  COMPARE_CHANGE_IMPACT_DESCRIPTION,
  DELETE_WATCHERS_DESCRIPTION,
  DETECT_CHANGED_SYMBOLS_DESCRIPTION,
  DISPATCH_ACTION_DESCRIPTION,
  EXPLAIN_CODE_SYMBOL_DESCRIPTION,
  GET_CODE_GRAPH_CONTEXT_DESCRIPTION,
  GET_FILE_COMMENTS_DESCRIPTION,
  GET_GITHUB_PULL_REQUEST_STATUS_DESCRIPTION,
  GET_GIT_PREFERENCES_DESCRIPTION,
  GET_IMPACT_RADIUS_DESCRIPTION,
  GET_REVIEW_CONTEXT_DESCRIPTION,
  GET_SCRIPT_OUTPUT_DESCRIPTION,
  PREVIEW_VISUAL_DESCRIPTION,
  QUERY_CODE_GRAPH_DESCRIPTION,
  READ_CHAT_EXCERPT_DESCRIPTION,
  READ_MEMORY_DESCRIPTION,
  READ_PIPELINE_YAML_DESCRIPTION,
  RESPOND_TO_FILE_COMMENT_DESCRIPTION,
  SAVE_MEMORY_DESCRIPTION,
  SEARCH_ACTIONS_DESCRIPTION,
  SEARCH_CHATS_DESCRIPTION,
  SEARCH_CODE_GRAPH_DESCRIPTION,
  SEARCH_MEMORY_DESCRIPTION,
  SEARCH_WATCHERS_DESCRIPTION,
  SETUP_WATCHERS_DESCRIPTION,
  SET_AUTO_ARCHIVE_DESCRIPTION,
  SET_BASE_BRANCH_DESCRIPTION,
  SET_WORK_ENTRY_AUTO_DELETE_DESCRIPTION,
  SHOW_FILES_DESCRIPTION,
  SHOW_VISUAL_DESCRIPTION,
  START_BRANCHED_AGENT_DESCRIPTION,
  START_FORKED_AGENT_DESCRIPTION,
  WATCH_GITHUB_ITEMS_DESCRIPTION,
  askUserQuestionJsonSchema,
  buildOrUpdateCodeGraphJsonSchema,
  compareChangeImpactJsonSchema,
  coworkDispatchActionJsonSchema,
  deleteWatchersJsonSchema,
  detectChangedSymbolsJsonSchema,
  dispatchActionJsonSchema,
  explainCodeSymbolJsonSchema,
  getCodeGraphContextJsonSchema,
  getFileCommentsJsonSchema,
  getGitPreferencesJsonSchema,
  getGitHubPullRequestStatusJsonSchema,
  getImpactRadiusJsonSchema,
  getReviewCommentsSchema,
  getReviewContextJsonSchema,
  getScriptOutputJsonSchema,
  previewVisualJsonSchema,
  queryCodeGraphJsonSchema,
  readChatExcerptJsonSchema,
  readMemoryJsonSchema,
  readPipelineYamlJsonSchema,
  respondToCommentSchema,
  respondToFileCommentJsonSchema,
  saveMemoryJsonSchema,
  searchActionsJsonSchema,
  searchChatsJsonSchema,
  searchCodeGraphJsonSchema,
  searchMemoryJsonSchema,
  searchWatchersJsonSchema,
  setAutoArchiveJsonSchema,
  setBaseBranchJsonSchema,
  setWorkEntryAutoDeleteJsonSchema,
  setupWatchersJsonSchema,
  showFilesJsonSchema,
  showVisualJsonSchema,
  startSplitAgentJsonSchema,
  watchGitHubItemsJsonSchema,
} from '../canopy-tools/definitions';
import {
  ledgerToolPromptFor,
  mayExposeLedgerTools,
  openLedgerChatTools,
  resolveLedgerToolExposure,
} from '../canopy-tools/ledger-tools-runtime';
import {
  SCHEDULE_WAKEUP_DESCRIPTION,
  WATCH_COMMAND_DESCRIPTION,
  scheduleWakeupJsonSchema,
  watchCommandJsonSchema,
  watchCommandSchema,
} from '../canopy-tools/local-watcher-definitions';
import {
  buildLedgerPlanModeInstruction,
  buildWorktreeInjectedToolPrompt,
} from '../canopy-tools/prompting';
import {
  getFileCommentsInSession,
  loadGitPreferences,
  loadWorktreePipelineYaml,
  loadWorktreeScriptOutput,
  readChatExcerpt,
  readLocalMemory,
  respondToFileCommentInSession,
  saveLocalMemory,
  searchChats,
  searchLocalMemory,
} from '../canopy-tools/session-runtime';
import {
  SHOW_CAPABILITIES_DESCRIPTION,
  showCapabilitiesJsonSchema,
} from '../canopy-tools/show-capabilities';
import { requestShowFilesThroughLease } from '../canopy-tools/show-files-runtime';
import { createShowVisualHost } from '../canopy-tools/show-visual-host';
import {
  LOAD_DEFERRED_TOOLS_DESCRIPTION,
  SEARCH_DEFERRED_TOOLS_DESCRIPTION,
  loadDeferredToolsJsonSchema,
  searchDeferredToolsJsonSchema,
} from '../deferred-tools/definitions';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { currentHelperWorkerContext } from '../helper-runs/helper-worker-context';
import { authorizeInstalledItemUninstall } from '../installed-items/installed-item-approval';
import { recordChatEventDropped } from '../lib/chat-event-drop-diagnostics';
import { readChatTabsFile, readChatTranscript } from '../lib/chat-tabs-reader';
import {
  isCodexSubagentTerminalEvent,
  isRootTerminalChatEventData,
  readCodexRootThreadId,
} from '../lib/chat-turn-audit';
import { chatVisualsEligible } from '../lib/chat-visuals-feature-flag';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { findCodexRolloutFiles } from '../lib/codex-session-artifacts';
import { buildCoworkDispatchSystemPromptAppend } from '../lib/cowork-chat-system-prompt';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import { parseFrontmatter } from '../lib/frontmatter';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  checkModelGatewayRoute,
  getModelGatewayRequirementForOwner,
} from '../lib/model-gateway-state';
import { getAgentSecretAmbientEnvDir, getDataDir } from '../lib/paths';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import {
  attachProviderRunEvent,
  classifyProviderRunEvent,
  copyProviderRunProvenance,
  createProviderRunGeneration,
  getProviderRunDescriptor,
  observeProviderRunItem,
  pinProviderRun,
  registerProviderRun,
  retireProviderRunGeneration,
  settleProviderRun,
  unpinProviderRun,
} from '../lib/provider-run-reconciliation';
import { resolveWorkspaceRecordingSnapshot } from '../lib/resolve-workspace-display-name';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { noteChatSessionEvent } from '../lib/transient-error-retry-service';
import {
  buildAccountProxyUsageLimitedEntry,
  buildUsageLimitedEntry,
  classifyAccountChangeResumeReason,
} from '../lib/usage-limited-chats-recording';
import { recordUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { rejectAllForSession } from '../mcp/pending-requests';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { resolveCodexAccountModelAccessFailure } from '../model-routing/codex-account-model-fallback';
import {
  assertCodexSpeedAvailable,
  getCodexSpeedCatalogSnapshot,
  readCodexSpeedCatalog,
  reportCodexSpeedRejection,
} from '../model-routing/codex-account-models';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { resolveCodexCompatibleOllamaInvocation } from '../ollama/codex-compatible';
import {
  buildPipelineEditorDynamicToolSpecs,
  handlePipelineEditorDynamicToolCall,
} from '../pipeline-editor/codex-dynamic-tools';
import { bindInMemoryAttachments } from '../pipeline-editor/workflow-turn-attachments';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { loadCachedInventory } from '../plugins/invocable-inventory-service';
import {
  BUILTIN_APP_PLUGIN_NAME,
  matchInvocationEntry,
  normalizeInvocationToken,
} from '../plugins/invocation-prefix-normalizer';
import {
  codexAggregateSkillInvocationNamesForRefs,
  resolveEffectivePluginSelectionRefs,
  resolvePlugins,
} from '../plugins/plugin-resolver';
import { getAttentionTracker } from '../services/attention-tracker';
import { commitPendingPlanExit } from '../services/chat-state-plan-exit';
import { commitCodexRepairThreadId } from '../services/chat-state-service';

const CANOPY_TOOL_DEFINITIONS = Object.freeze({
  descriptions: Object.freeze({
    SET_AUTO_ARCHIVE_DESCRIPTION,
    SET_WORK_ENTRY_AUTO_DELETE_DESCRIPTION,
    SET_BASE_BRANCH_DESCRIPTION,
    START_FORKED_AGENT_DESCRIPTION,
    START_BRANCHED_AGENT_DESCRIPTION,
    ASK_USER_QUESTION_DESCRIPTION,
    BUILD_OR_UPDATE_CODE_GRAPH_DESCRIPTION,
    COMPARE_CHANGE_IMPACT_DESCRIPTION,
    DETECT_CHANGED_SYMBOLS_DESCRIPTION,
    DELETE_WATCHERS_DESCRIPTION,
    DISPATCH_ACTION_DESCRIPTION,
    EXPLAIN_CODE_SYMBOL_DESCRIPTION,
    GET_CODE_GRAPH_CONTEXT_DESCRIPTION,
    GET_GIT_PREFERENCES_DESCRIPTION,
    GET_FILE_COMMENTS_DESCRIPTION,
    GET_IMPACT_RADIUS_DESCRIPTION,
    GET_REVIEW_CONTEXT_DESCRIPTION,
    GET_SCRIPT_OUTPUT_DESCRIPTION,
    QUERY_CODE_GRAPH_DESCRIPTION,
    READ_PIPELINE_YAML_DESCRIPTION,
    READ_MEMORY_DESCRIPTION,
    SEARCH_CHATS_DESCRIPTION,
    READ_CHAT_EXCERPT_DESCRIPTION,
    SAVE_MEMORY_DESCRIPTION,
    SEARCH_MEMORY_DESCRIPTION,
    SHOW_FILES_DESCRIPTION,
    SHOW_VISUAL_DESCRIPTION,
    PREVIEW_VISUAL_DESCRIPTION,
    RESPOND_TO_FILE_COMMENT_DESCRIPTION,
    SEARCH_ACTIONS_DESCRIPTION,
    SEARCH_CODE_GRAPH_DESCRIPTION,
    SEARCH_WATCHERS_DESCRIPTION,
    SETUP_WATCHERS_DESCRIPTION,
    WATCH_GITHUB_ITEMS_DESCRIPTION,
    GET_GITHUB_PULL_REQUEST_STATUS_DESCRIPTION,
    SHOW_CAPABILITIES_DESCRIPTION,
    WATCH_COMMAND_DESCRIPTION,
    SCHEDULE_WAKEUP_DESCRIPTION,
    LOAD_DEFERRED_TOOLS_DESCRIPTION,
    SEARCH_DEFERRED_TOOLS_DESCRIPTION,
  }),
  schemas: Object.freeze({
    startSplitAgentJsonSchema,
    setAutoArchiveJsonSchema,
    setWorkEntryAutoDeleteJsonSchema,
    setBaseBranchJsonSchema,
    askUserQuestionJsonSchema,
    deleteWatchersJsonSchema,
    buildOrUpdateCodeGraphJsonSchema,
    compareChangeImpactJsonSchema,
    coworkDispatchActionJsonSchema,
    detectChangedSymbolsJsonSchema,
    dispatchActionJsonSchema,
    explainCodeSymbolJsonSchema,
    getCodeGraphContextJsonSchema,
    getGitPreferencesJsonSchema,
    getFileCommentsJsonSchema,
    getImpactRadiusJsonSchema,
    getReviewContextJsonSchema,
    getScriptOutputJsonSchema,
    queryCodeGraphJsonSchema,
    readPipelineYamlJsonSchema,
    readMemoryJsonSchema,
    searchChatsJsonSchema,
    readChatExcerptJsonSchema,
    saveMemoryJsonSchema,
    searchMemoryJsonSchema,
    showFilesJsonSchema,
    showVisualJsonSchema,
    previewVisualJsonSchema,
    respondToFileCommentJsonSchema,
    searchActionsJsonSchema,
    searchCodeGraphJsonSchema,
    searchWatchersJsonSchema,
    setupWatchersJsonSchema,
    watchGitHubItemsJsonSchema,
    getGitHubPullRequestStatusJsonSchema,
    showCapabilitiesJsonSchema,
    watchCommandJsonSchema,
    scheduleWakeupJsonSchema,
    loadDeferredToolsJsonSchema,
    searchDeferredToolsJsonSchema,
  }),
  parseRespondToComment: (args: unknown) =>
    respondToCommentSchema.safeParse(args),
  parseGetReviewComments: (args: unknown) =>
    getReviewCommentsSchema.safeParse(args),
  parseWatchCommand: (args: unknown) => watchCommandSchema.safeParse(args),
});

export function createDesktopCodexProviderHostPort(): CodexProviderHostPort {
  return {
    isPackaged: () => Boolean(app?.isPackaged),
    ensureRuntimeHostHooksConfigured: () => {
      // Side-effect import `../codex/runtime-host-adapter` configures Electron's
      // CodexRuntimeService host hooks (app version, resource monitor, diagnostics).
    },
    paths: {
      getDataDir: (...args) => getDataDir(...args),
      getAgentSecretAmbientEnvDir: (...args) =>
        getAgentSecretAmbientEnvDir(...args),
    },
    logging: {
      warn: (...args) => logMainProcessWarn(...args),
      error: (...args) => logMainProcessError(...args),
      reportAppError: (...args) => reportMainAppError(...args),
    },
    workerContext: {
      assertAgentWorkerContext: (...args) => assertAgentWorkerContext(...args),
      hasWorkerContext: () =>
        currentAgentWorkerContext() !== undefined ||
        currentHelperWorkerContext() !== undefined,
    },
    ollama: {
      resolveCodexCompatibleOllamaInvocation: (...args) =>
        resolveCodexCompatibleOllamaInvocation(...args),
    },
    accountProxy: {
      get codexProviderId() {
        return ACCOUNT_PROXY_CODEX_PROVIDER_ID;
      },
      previewAccountProxySessionRoute: (...args) =>
        previewAccountProxySessionRoute(...args),
      resolveAccountProxySessionRoute: (...args) =>
        resolveAccountProxySessionRoute(...args),
      watchAccountProxySwitches: (...args) =>
        watchAccountProxySwitches(...args),
    },
    aiCredits: {
      clearSessionProxyFailure: (...args) => clearSessionProxyFailure(...args),
      clearSessionStreamOutcome: (...args) =>
        clearSessionStreamOutcome(...args),
      consumeLocalStreamInterruption: (...args) =>
        consumeLocalStreamInterruption(...args),
      consumeSessionProxyFailure: (...args) =>
        consumeSessionProxyFailure(...args),
      detectAiCreditsNoBillingSource: (...args) =>
        detectAiCreditsNoBillingSource(...args),
      isCodexStreamDisconnectFailure: (...args) =>
        isCodexStreamDisconnectFailure(...args),
      markProviderQuotaReached: (...args) => markProviderQuotaReached(...args),
      recordSessionProxyFailure: (...args) =>
        recordSessionProxyFailure(...args),
      recordSessionStreamOutcome: (...args) =>
        recordSessionStreamOutcome(...args),
      startQuotaObservation: (...args) => startQuotaObservation(...args),
      buildCodexProxyConfigObject: (...args) =>
        buildCodexProxyConfigObject(...args),
      buildOrgGatewayCodexBaseUrl: (...args) =>
        buildOrgGatewayCodexBaseUrl(...args),
      buildProxyBaseUrl: (...args) => buildProxyBaseUrl(...args),
      emitAiCreditsNoBillingSource: (...args) =>
        emitAiCreditsNoBillingSource(...args),
      emitAiCreditsRoutingStatus: (...args) =>
        emitAiCreditsRoutingStatus(...args),
      emitAiCreditsUsageLimitReached: (...args) =>
        emitAiCreditsUsageLimitReached(...args),
      getAiCreditsRoutingContext: (...args) =>
        getAiCreditsRoutingContext(...args),
      hasUserSuppliedProviderCredential: (...args) =>
        hasUserSuppliedProviderCredential(...args),
      isAiCreditsChosenOverAccountProxy: (...args) =>
        isAiCreditsChosenOverAccountProxy(...args),
      markOrgGatewayCredentialRejected: (...args) =>
        markOrgGatewayCredentialRejected(...args),
      orgGatewayInferenceAdapterOption: (...args) =>
        orgGatewayInferenceAdapterOption(...args),
      resolveAiCreditsRoutingDecision: (...args) =>
        resolveAiCreditsRoutingDecision(...args),
      resolveGatewayModelEntry: (...args) => resolveGatewayModelEntry(...args),
      resolveOrgGatewayCredential: (...args) =>
        resolveOrgGatewayCredential(...args),
      resolveSessionAiCreditsAttribution: (...args) =>
        resolveSessionAiCreditsAttribution(...args),
      routingAttemptOf: (...args) => routingAttemptOf(...args),
    },
    auth: {
      isProviderNativelyAuthenticated: (...args) =>
        isProviderNativelyAuthenticated(...args),
      isProviderNativelyAuthenticatedBeforeRefusal: (...args) =>
        isProviderNativelyAuthenticatedBeforeRefusal(...args),
      isProviderNativelyAuthenticatedForRouting: (...args) =>
        isProviderNativelyAuthenticatedForRouting(...args),
      peekProviderAccountIdentity: (...args) =>
        peekProviderAccountIdentity(...args),
      refreshProviderAuthAfterNativeFailure: (...args) =>
        refreshProviderAuthAfterNativeFailure(...args),
    },
    modelGatewayAndRouting: {
      checkModelGatewayRoute: (...args) => checkModelGatewayRoute(...args),
      getModelGatewayRequirementForOwner: (...args) =>
        getModelGatewayRequirementForOwner(...args),
      resolveCodexAccountModelAccessFailure: (...args) =>
        resolveCodexAccountModelAccessFailure(...args),
      assertCodexSpeedAvailable: (...args) =>
        assertCodexSpeedAvailable(...args),
      getCodexSpeedCatalogSnapshot: () => getCodexSpeedCatalogSnapshot(),
      readCodexSpeedCatalog: (...args) => readCodexSpeedCatalog(...args),
      reportCodexSpeedRejection: (...args) =>
        reportCodexSpeedRejection(...args),
      getMockLlmOrigin: (...args) => getMockLlmOrigin(...args),
    },
    approvalsAndMcp: {
      get approvalRequestResolvedMessage() {
        return APPROVAL_REQUEST_RESOLVED;
      },
      get deferredToolsReloadCoordinator() {
        return deferredToolsReloadCoordinator;
      },
      getMcpHttpProxyService: (...args) => getMcpHttpProxyService(...args),
      rejectAllPendingMcpRequestsForSession: rejectAllForSession,
    },
    secrets: {
      ambientSecretModeChanged: (...args) => ambientSecretModeChanged(...args),
      openCodexAmbientSecretEnv: (...args) =>
        openCodexAmbientSecretEnv(...args),
      isRunWithSecretsSupported: (...args) =>
        isRunWithSecretsSupported(...args),
      agentSecretUseTools: (...args) => agentSecretUseTools(...args),
    },
    workOwner: {
      captureSessionWorkOwner: (...args) => captureSessionWorkOwner(...args),
      resolveAiCreditsScopeOwner: (...args) =>
        resolveAiCreditsScopeOwner(...args),
      resolveSessionWorkOwner: (...args) => resolveSessionWorkOwner(...args),
    },
    workspaceAndChat: {
      isCoworkWorkspace: (...args) => isCoworkWorkspace(...args),
      resolveCoworkWorkspaceId: (...args) => resolveCoworkWorkspaceId(...args),
      buildCoworkDispatchSystemPromptAppend: (
        harness,
        localMemoryEnabled,
        privateMemory,
        includeChatVisuals,
      ) =>
        buildCoworkDispatchSystemPromptAppend(
          harness,
          localMemoryEnabled,
          privateMemory ?? false,
          includeChatVisuals ?? false,
        ),
      resolveWorktreeCwd: (...args) => resolveWorktreeCwd(...args),
      resolveWorkspaceRecordingSnapshot: (...args) =>
        resolveWorkspaceRecordingSnapshot(...args),
      resolveCodexRuntimeEnvironmentProfile: (...args) =>
        resolveCodexRuntimeEnvironmentProfile(...args),
      isCodeGraphAvailableForWorkspace: (...args) =>
        isCodeGraphAvailableForWorkspace(...args),
      chatVisualsEligible: (...args) => chatVisualsEligible(...args),
      readLocalMemoryEnabledPreference: (...args) =>
        readLocalMemoryEnabledPreference(...args),
      resolveLocalMemoryPolicy: (...args) => resolveLocalMemoryPolicy(...args),
      guardBotEntry: (...args) => guardBotEntry(...args),
      botChatSessionHasMemoryTools: (...args) =>
        botChatSessionHasMemoryTools(...args),
      botChatSessionHasDecisionTool: (...args) =>
        botChatSessionHasMemoryTools(...args) && isBotModesEnabled(),
      botChatSessionHasWorkTools: (...args) =>
        botChatSessionHasMemoryTools(...args) && isBotWorkEnabled(),
      readChatTabsFile: (...args) => readChatTabsFile(...args),
      readChatTranscript: (...args) => readChatTranscript(...args),
      findCodexRolloutFiles: (...args) => findCodexRolloutFiles(...args),
      parseFrontmatter,
      commitCodexRepairThreadId: (...args) =>
        commitCodexRepairThreadId(...args),
      commitPendingPlanExit: (...args) => commitPendingPlanExit(...args),
      getAttentionTracker: (...args) => getAttentionTracker(...args),
      noteChatSessionEvent: (...args) => noteChatSessionEvent(...args),
      bindInMemoryAttachments: (...args) => bindInMemoryAttachments(...args),
    },
    observabilityAndTracking: {
      recordChatEventDropped: (...args) => recordChatEventDropped(...args),
      isCodexSubagentTerminalEvent: (...args) =>
        isCodexSubagentTerminalEvent(...args),
      isRootTerminalChatEventData: (...args) =>
        isRootTerminalChatEventData(...args),
      readCodexRootThreadId: (...args) => readCodexRootThreadId(...args),
      createSkillUsageTracker: (origin) => new SkillUsageTracker(origin),
      getExecutionObservabilityIngest: (...args) =>
        getExecutionObservabilityIngest(...args),
      buildAccountProxyUsageLimitedEntry: (...args) =>
        buildAccountProxyUsageLimitedEntry(...args),
      buildUsageLimitedEntry: (...args) => buildUsageLimitedEntry(...args),
      classifyAccountChangeResumeReason: (...args) =>
        classifyAccountChangeResumeReason(...args),
      recordUsageLimitedChat: (...args) => recordUsageLimitedChat(...args),
      providerRunReconciliation: {
        attachProviderRunEvent: (...args) => attachProviderRunEvent(...args),
        classifyProviderRunEvent: (...args) =>
          classifyProviderRunEvent(...args),
        copyProviderRunProvenance: (...args) =>
          copyProviderRunProvenance(...args),
        createProviderRunGeneration: (...args) =>
          createProviderRunGeneration(...args),
        getProviderRunDescriptor: (...args) =>
          getProviderRunDescriptor(...args),
        observeProviderRunItem: (...args) => observeProviderRunItem(...args),
        pinProviderRun: (...args) => pinProviderRun(...args),
        registerProviderRun: (...args) => registerProviderRun(...args),
        retireProviderRunGeneration: (...args) =>
          retireProviderRunGeneration(...args),
        settleProviderRun: (...args) => settleProviderRun(...args),
        unpinProviderRun: (...args) => unpinProviderRun(...args),
      },
    },
    plugins: {
      get builtinAppPluginName() {
        return BUILTIN_APP_PLUGIN_NAME;
      },
      resolveEffectiveChatPluginContext: (...args) =>
        resolveEffectiveChatPluginContext(...args),
      loadCachedInventory: (...args) => loadCachedInventory(...args),
      matchInvocationEntry: (...args) => matchInvocationEntry(...args),
      normalizeInvocationToken: (...args) => normalizeInvocationToken(...args),
      codexAggregateSkillInvocationNamesForRefs: (...args) =>
        codexAggregateSkillInvocationNamesForRefs(...args),
      resolveEffectivePluginSelectionRefs: (...args) =>
        resolveEffectivePluginSelectionRefs(...args),
      resolvePlugins: (...args) => resolvePlugins(...args),
    },
    tools: {
      getCanopyToolDefinitions: () => CANOPY_TOOL_DEFINITIONS,
      get visualPreviewBudgets() {
        return VISUAL_PREVIEW_BUDGETS;
      },
      executeCanopyInjectedTool: (...args) =>
        executeCanopyInjectedTool(...args),
      sessionRuntime: {
        getFileCommentsInSession: (...args) =>
          getFileCommentsInSession(...args),
        loadGitPreferences: (...args) => loadGitPreferences(...args),
        loadWorktreePipelineYaml: (...args) =>
          loadWorktreePipelineYaml(...args),
        loadWorktreeScriptOutput: (...args) =>
          loadWorktreeScriptOutput(...args),
        readChatExcerpt: (...args) => readChatExcerpt(...args),
        readLocalMemory: (...args) => readLocalMemory(...args),
        respondToFileCommentInSession: (...args) =>
          respondToFileCommentInSession(...args),
        saveLocalMemory: (...args) => saveLocalMemory(...args),
        searchChats: (...args) => searchChats(...args),
        searchLocalMemory: (...args) => searchLocalMemory(...args),
      },
      buildAppAdvisorDynamicToolSpecs: (...args) =>
        buildAppAdvisorDynamicToolSpecs(...args),
      handleAppAdvisorDynamicToolCall: (...args) =>
        handleAppAdvisorDynamicToolCall(...args),
      buildPipelineEditorDynamicToolSpecs: (...args) =>
        buildPipelineEditorDynamicToolSpecs(...args),
      handlePipelineEditorDynamicToolCall: (...args) =>
        handlePipelineEditorDynamicToolCall(...args),
      requestShowFilesThroughLease: (...args) =>
        requestShowFilesThroughLease(...args),
      createShowVisualHost: (...args) => createShowVisualHost(...args),
      mayExposeLedgerTools: (...args) => mayExposeLedgerTools(...args),
      resolveLedgerToolExposure: (...args) =>
        resolveLedgerToolExposure(...args),
      openLedgerChatTools: (...args) => openLedgerChatTools(...args),
      ledgerToolPromptFor: (...args) => ledgerToolPromptFor(...args),
      buildLedgerPlanModeInstruction: (...args) =>
        buildLedgerPlanModeInstruction(...args),
      buildWorktreeInjectedToolPrompt: (...args) =>
        buildWorktreeInjectedToolPrompt(...args),
      authorizeInstalledItemUninstall: (...args) =>
        authorizeInstalledItemUninstall(...args),
    },
    delegation: {
      managedDelegationEnabled: (...args) => managedDelegationEnabled(...args),
      loadDelegationService: () => import('../agents/delegation/service'),
      delegateAppToolGuidance: (...args) => delegateAppToolGuidance(...args),
      childDelegationGuidance: (...args) => childDelegationGuidance(...args),
      createCodexDelegateTools: (...args) => createCodexDelegateTools(...args),
      createDefaultCommandOutputSpools: (...args) =>
        createDefaultCommandOutputSpools(...args),
      childLedgerGuidance: (...args) => childLedgerGuidance(...args),
      retainChildLedgerTools: (...args) => retainChildLedgerTools(...args),
      createDelegationChildNormalizer: (agentBlockId, options) =>
        new DelegationChildNormalizer(agentBlockId, options),
      createDelegationTranscriptRecorder: (limits) =>
        new DelegationTranscriptRecorder(limits),
      get delegationStreamPreviewLimits() {
        return DELEGATION_STREAM_PREVIEW_LIMITS;
      },
      get codexDelegationReadOnlyProfile() {
        return CODEX_DELEGATION_READ_ONLY_PROFILE;
      },
      get codexDelegationWriteProfile() {
        return CODEX_DELEGATION_WRITE_PROFILE;
      },
      buildCodexDelegationPermissionProfiles: (...args) =>
        buildCodexDelegationPermissionProfiles(...args),
    },
  };
}
