import type { AgentBrokerPort } from '../agents/agent-broker-port';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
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
import type { CodexSpeedAvailability } from '@canopy/execution-engine/lib/codex-speed-availability';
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
import type { DelegationNativePolicy } from '@canopy/desktop-shared/node/delegation/native-policy';
import type { agentSecretUseTools } from '../agent-secrets/secret-tool-runtime';
import type { executeCanopyInjectedTool } from '../canopy-tools/core';
import type {
  ledgerToolPromptFor,
  openLedgerChatTools,
} from '../canopy-tools/ledger-tools-runtime';
import type { buildLedgerPlanModeInstruction } from '../canopy-tools/prompting';
import type { requestShowFilesThroughLease } from '../canopy-tools/show-files-runtime';
import type { createShowVisualHost } from '../canopy-tools/show-visual-host';
import type { authorizeInstalledItemUninstall } from '../installed-items/installed-item-approval';
import type { WorkflowTurnAttachments } from '../pipeline-editor/workflow-turn-attachments';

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
    agentSecretTools: ReturnType<typeof agentSecretUseTools>;
    agentBrokerPort: AgentBrokerPort;
    agentInterfacePort: AgentInterfacePort;
    preferencesData: PreferencesData;
    showVisualHost: ReturnType<typeof createShowVisualHost>;
    ledgerChatToolsSession: Awaited<ReturnType<typeof openLedgerChatTools>>;
    ledgerChatToolsSessionOptions: Parameters<typeof openLedgerChatTools>[0];
    workflowTurnAttachments: WorkflowTurnAttachments | undefined;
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
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import { currentAgentWorkerContext } from '../agent-runs/agent-worker-context';
import {
  recordSessionProxyFailure,
  recordSessionStreamOutcome,
} from '../agents/ai-credits-quota-state';
import {
  isAiCreditsChosenOverAccountProxy,
  resolveAiCreditsRoutingDecision,
  routingAttemptOf,
} from '../agents/ai-credits-routing';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { currentHelperWorkerContext } from '../helper-runs/helper-worker-context';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { findCodexRolloutFiles } from '../lib/codex-session-artifacts';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';
import { getAgentSecretAmbientEnvDir, getDataDir } from '../lib/paths';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import {
  assertCodexSpeedAvailable,
  getCodexSpeedCatalogSnapshot,
  reportCodexSpeedRejection,
} from '../model-routing/codex-account-models';
import { sessionOnly } from './session-only-port';

export function createDesktopCodexProviderHostPort(): CodexProviderHostPort {
  return {
    isPackaged: () => Boolean(app?.isPackaged),
    ensureRuntimeHostHooksConfigured: () => {},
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
      assertAgentWorkerContext: () =>
        sessionOnly('codex.workerContext.assertAgentWorkerContext'),
      hasWorkerContext: () =>
        currentAgentWorkerContext() !== undefined ||
        currentHelperWorkerContext() !== undefined,
    },
    accountProxy: {
      get codexProviderId() {
        return ACCOUNT_PROXY_CODEX_PROVIDER_ID;
      },
      previewAccountProxySessionRoute: (...args) =>
        previewAccountProxySessionRoute(...args),
      resolveAccountProxySessionRoute: () =>
        sessionOnly('codex.accountProxy.resolveAccountProxySessionRoute'),
      watchAccountProxySwitches: () =>
        sessionOnly('codex.accountProxy.watchAccountProxySwitches'),
    },
    aiCredits: {
      recordSessionProxyFailure: (...args) =>
        recordSessionProxyFailure(...args),
      recordSessionStreamOutcome: (...args) =>
        recordSessionStreamOutcome(...args),
      isAiCreditsChosenOverAccountProxy: (...args) =>
        isAiCreditsChosenOverAccountProxy(...args),
      resolveAiCreditsRoutingDecision: (...args) =>
        resolveAiCreditsRoutingDecision(...args),
      routingAttemptOf: (...args) => routingAttemptOf(...args),
      clearSessionProxyFailure: () =>
        sessionOnly('codex.aiCredits.clearSessionProxyFailure'),
      clearSessionStreamOutcome: () =>
        sessionOnly('codex.aiCredits.clearSessionStreamOutcome'),
      consumeLocalStreamInterruption: () =>
        sessionOnly('codex.aiCredits.consumeLocalStreamInterruption'),
      consumeSessionProxyFailure: () =>
        sessionOnly('codex.aiCredits.consumeSessionProxyFailure'),
      detectAiCreditsNoBillingSource: () =>
        sessionOnly('codex.aiCredits.detectAiCreditsNoBillingSource'),
      isCodexStreamDisconnectFailure: () =>
        sessionOnly('codex.aiCredits.isCodexStreamDisconnectFailure'),
      markProviderQuotaReached: () =>
        sessionOnly('codex.aiCredits.markProviderQuotaReached'),
      startQuotaObservation: () =>
        sessionOnly('codex.aiCredits.startQuotaObservation'),
      buildCodexProxyConfigObject: () =>
        sessionOnly('codex.aiCredits.buildCodexProxyConfigObject'),
      buildOrgGatewayCodexBaseUrl: () =>
        sessionOnly('codex.aiCredits.buildOrgGatewayCodexBaseUrl'),
      buildProxyBaseUrl: () => sessionOnly('codex.aiCredits.buildProxyBaseUrl'),
      emitAiCreditsNoBillingSource: () =>
        sessionOnly('codex.aiCredits.emitAiCreditsNoBillingSource'),
      emitAiCreditsRoutingStatus: () =>
        sessionOnly('codex.aiCredits.emitAiCreditsRoutingStatus'),
      emitAiCreditsUsageLimitReached: () =>
        sessionOnly('codex.aiCredits.emitAiCreditsUsageLimitReached'),
      getAiCreditsRoutingContext: () =>
        sessionOnly('codex.aiCredits.getAiCreditsRoutingContext'),
      hasUserSuppliedProviderCredential: () =>
        sessionOnly('codex.aiCredits.hasUserSuppliedProviderCredential'),
      markOrgGatewayCredentialRejected: () =>
        sessionOnly('codex.aiCredits.markOrgGatewayCredentialRejected'),
      orgGatewayInferenceAdapterOption: () =>
        sessionOnly('codex.aiCredits.orgGatewayInferenceAdapterOption'),
      resolveGatewayModelEntry: () =>
        sessionOnly('codex.aiCredits.resolveGatewayModelEntry'),
      resolveOrgGatewayCredential: () =>
        sessionOnly('codex.aiCredits.resolveOrgGatewayCredential'),
      resolveSessionAiCreditsAttribution: () =>
        sessionOnly('codex.aiCredits.resolveSessionAiCreditsAttribution'),
    },
    auth: {
      isProviderNativelyAuthenticatedForRouting: (...args) =>
        isProviderNativelyAuthenticatedForRouting(...args),
      isProviderNativelyAuthenticated: () =>
        sessionOnly('codex.auth.isProviderNativelyAuthenticated'),
      isProviderNativelyAuthenticatedBeforeRefusal: () =>
        sessionOnly('codex.auth.isProviderNativelyAuthenticatedBeforeRefusal'),
      peekProviderAccountIdentity: () =>
        sessionOnly('codex.auth.peekProviderAccountIdentity'),
      refreshProviderAuthAfterNativeFailure: () =>
        sessionOnly('codex.auth.refreshProviderAuthAfterNativeFailure'),
    },
    modelGatewayAndRouting: {
      getModelGatewayRequirementForOwner: (...args) =>
        getModelGatewayRequirementForOwner(...args),
      assertCodexSpeedAvailable: (...args) =>
        assertCodexSpeedAvailable(...args),
      getCodexSpeedCatalogSnapshot: () => getCodexSpeedCatalogSnapshot(),
      reportCodexSpeedRejection: (...args) =>
        reportCodexSpeedRejection(...args),
      checkModelGatewayRoute: () =>
        sessionOnly('codex.modelGatewayAndRouting.checkModelGatewayRoute'),
      resolveCodexAccountModelAccessFailure: () =>
        sessionOnly(
          'codex.modelGatewayAndRouting.resolveCodexAccountModelAccessFailure',
        ),
      readCodexSpeedCatalog: () =>
        sessionOnly('codex.modelGatewayAndRouting.readCodexSpeedCatalog'),
      getMockLlmOrigin: () =>
        sessionOnly('codex.modelGatewayAndRouting.getMockLlmOrigin'),
    },
    workOwner: {
      resolveAiCreditsScopeOwner: (...args) =>
        resolveAiCreditsScopeOwner(...args),
      captureSessionWorkOwner: () =>
        sessionOnly('codex.workOwner.captureSessionWorkOwner'),
      resolveSessionWorkOwner: () =>
        sessionOnly('codex.workOwner.resolveSessionWorkOwner'),
    },
    workspaceAndChat: {
      resolveCodexRuntimeEnvironmentProfile: (...args) =>
        resolveCodexRuntimeEnvironmentProfile(...args),
      readChatTabsFile: (...args) => readChatTabsFile(...args),
      findCodexRolloutFiles: (...args) => findCodexRolloutFiles(...args),
      isCoworkWorkspace: () =>
        sessionOnly('codex.workspaceAndChat.isCoworkWorkspace'),
      resolveCoworkWorkspaceId: () =>
        sessionOnly('codex.workspaceAndChat.resolveCoworkWorkspaceId'),
      buildCoworkDispatchSystemPromptAppend: () =>
        sessionOnly(
          'codex.workspaceAndChat.buildCoworkDispatchSystemPromptAppend',
        ),
      resolveWorktreeCwd: () =>
        sessionOnly('codex.workspaceAndChat.resolveWorktreeCwd'),
      resolveWorkspaceRecordingSnapshot: () =>
        sessionOnly('codex.workspaceAndChat.resolveWorkspaceRecordingSnapshot'),
      chatVisualsEligible: () =>
        sessionOnly('codex.workspaceAndChat.chatVisualsEligible'),
      readLocalMemoryEnabledPreference: () =>
        sessionOnly('codex.workspaceAndChat.readLocalMemoryEnabledPreference'),
      resolveLocalMemoryPolicy: () =>
        sessionOnly('codex.workspaceAndChat.resolveLocalMemoryPolicy'),
      guardBotEntry: () => sessionOnly('codex.workspaceAndChat.guardBotEntry'),
      botChatSessionHasMemoryTools: () =>
        sessionOnly('codex.workspaceAndChat.botChatSessionHasMemoryTools'),
      readChatTranscript: () =>
        sessionOnly('codex.workspaceAndChat.readChatTranscript'),
      parseFrontmatter: () =>
        sessionOnly('codex.workspaceAndChat.parseFrontmatter'),
      commitCodexRepairThreadId: () =>
        sessionOnly('codex.workspaceAndChat.commitCodexRepairThreadId'),
      commitPendingPlanExit: () =>
        sessionOnly('codex.workspaceAndChat.commitPendingPlanExit'),
      getAttentionTracker: () =>
        sessionOnly('codex.workspaceAndChat.getAttentionTracker'),
      noteChatSessionEvent: () =>
        sessionOnly('codex.workspaceAndChat.noteChatSessionEvent'),
      bindInMemoryAttachments: () =>
        sessionOnly('codex.workspaceAndChat.bindInMemoryAttachments'),
    },
    get ollama(): never {
      return sessionOnly('codex.ollama');
    },
    get approvalsAndMcp(): never {
      return sessionOnly('codex.approvalsAndMcp');
    },
    get secrets(): never {
      return sessionOnly('codex.secrets');
    },
    get observabilityAndTracking(): never {
      return sessionOnly('codex.observabilityAndTracking');
    },
    get plugins(): never {
      return sessionOnly('codex.plugins');
    },
    get tools(): never {
      return sessionOnly('codex.tools');
    },
    get delegation(): never {
      return sessionOnly('codex.delegation');
    },
  };
}
