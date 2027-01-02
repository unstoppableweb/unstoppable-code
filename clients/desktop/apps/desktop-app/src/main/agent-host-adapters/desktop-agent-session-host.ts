import type {
  AgentSessionHostPort,
  ChatTurnFrameSink,
} from '@canopy/core-runtime/node/agent/session';
import type { MaterializedCapabilityOverlay } from '@canopy/desktop-shared/node/delegation/agent-artifacts';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import type { AppAdvisorToolRuntime } from '../app-advisor/runtime';
import type { PipelineEditorToolRuntime } from '../pipeline-editor/runtime';

declare module '@canopy/core-runtime/node/agent/session' {
  interface AgentSessionHostExtensionRegistry {
    interfacePort: AgentInterfacePort;
    appAdvisorRuntime: AppAdvisorToolRuntime;
    pipelineEditorRuntime: PipelineEditorToolRuntime;
    inheritedCapabilityOverlay: MaterializedCapabilityOverlay;
  }
}
import { BRAND } from '@canopy/brand/current';
import { managedDelegationUnavailableInstruction } from '@canopy/core-runtime/storage';
import { delegatesThroughDaemon } from '../agents/delegation/gate';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import { accountProxySettingsSignature } from '../account-proxy/service';
import {
  accountProxyChatUsesNativeSignIn,
  prepareAccountProxyChatRoutes,
} from '../account-proxy/chat-pins-lazy';
import { getChatSecretStore } from '../agent-secrets/chat-secret-store';
import { ChatSecretStorageBackstop } from '../agent-secrets/storage-redaction';
import {
  isAiCreditsChosenOverAccountProxy,
  resolveAiCreditsRoutingActivation,
  subscribeAiCreditsRoutingModeChanges,
} from '../agents/ai-credits-routing';
import { effectiveTabAiCreditsRouting } from '../agents/effective-ai-credits-routing';
import { peekSignedOutBillingRoute } from '../agents/no-billing-source-refusal';
import {
  captureSessionWorkOwner,
  peekSessionWorkOwner,
  resolveBackgroundWorkOwner,
  resolveEnforcementOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { setAppliedApprovalReader } from '../approvals/live-approval-modes';
import { hasPendingApprovalsForSession } from '../approvals/pending-approvals';
import {
  ensureProviderAuthBaselineForSession,
  peekProviderNativeAuthAvailability,
  peekProviderAccountIdentity,
} from '../auth/provider-auth-state';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { createDesktopSessionHelperExecutionPort } from '../helper-runs/session-helper-host';
import { getDesktopAuthPauseBridge } from '../lib/auth-pause-bridge';
import {
  flushAndStopOutputPollingForSession,
  stopAllOutputPolling,
} from '../lib/bg-output-poller';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { checkModelGatewayRoute } from '../lib/model-gateway-state';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import {
  getProviderModelConfigDefaultsRevision,
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../lib/preferences-store';
import { emitSessionEndedBackgroundTaskNotification } from '../lib/session-ended-background-tasks';
import { withPausedAccount } from '../lib/usage-limited-chats-recording';
import {
  clearAuthenticationInterruptedChat,
  recordInterruptedChats,
} from '../lib/usage-limited-chats-registry';
import { allowsAutomaticCall } from '../local-only/policy';
import {
  hasPendingRequestsForSession,
  rejectAllForSession,
} from '../mcp/pending-requests';
import { getObservabilityService } from '../observability';
import { classifyChatTurnFailure } from '../observability/chat-turn-failure';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  cleanupChatSkillPluginDir,
  cleanupWorktreeChatPluginDirs,
} from '../plugins/plugin-cleanup';
import {
  getInheritedPluginDefaultsRevision,
  subscribePluginDefaultsRevision,
} from '../plugins/plugin-defaults-revision';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { noteInterruptedBotChats } from '../pipelines/bot-run-usage-resume';
import { sessionOnly } from './session-only-port';

export interface DesktopAgentSessionHostDeps {
  readonly turnFrames: ChatTurnFrameSink;
}

export function createDesktopAgentSessionHostPort(
  deps: DesktopAgentSessionHostDeps,
): AgentSessionHostPort {
  const port: AgentSessionHostPort = {
    turnFrames: deps.turnFrames,
    logging: {
      get warn(): AgentSessionHostPort['logging']['warn'] {
        return logMainProcessWarn;
      },
      get error(): AgentSessionHostPort['logging']['error'] {
        return logMainProcessError;
      },
    },
    workerProviderRuntimeFor: () =>
      sessionOnly('session.workerProviderRuntimeFor'),
    ensureProviderAuthBaselineForSession,
    peekProviderNativeAuthAvailability,
    ensureChatSecretStoreLoaded: () => getChatSecretStore().ensureLoaded(),
    createSecretStorageBackstop: ChatSecretStorageBackstop.forSession,
    get getExecutionObservabilityIngest(): AgentSessionHostPort['getExecutionObservabilityIngest'] {
      return getExecutionObservabilityIngest;
    },
    get getObservabilityService(): AgentSessionHostPort['getObservabilityService'] {
      return getObservabilityService;
    },
    classifyChatTurnFailure,
    isAiCreditsChosenOverAccountProxy,
    resolveAiCreditsRoutingActivation,
    subscribeAiCreditsRoutingModeChanges,
    effectiveTabAiCreditsRouting,
    peekSignedOutBillingRoute,
    get isModelBlockedByStoredPolicy(): AgentSessionHostPort['isModelBlockedByStoredPolicy'] {
      return isModelBlockedByStoredPolicy;
    },
    assertTurnModelGatewayRoute,
    get checkModelGatewayRoute(): AgentSessionHostPort['checkModelGatewayRoute'] {
      return checkModelGatewayRoute;
    },
    accountProxySettingsSignature,
    prepareAccountProxyChatRoutes,
    accountProxyChatUsesNativeSignIn,
    previewAccountProxySessionRoute,
    allowsAutomaticCall,
    captureSessionWorkOwner,
    peekSessionWorkOwner,
    resolveBackgroundWorkOwner,
    resolveEnforcementOwner,
    get resolveSessionWorkOwner(): AgentSessionHostPort['resolveSessionWorkOwner'] {
      return resolveSessionWorkOwner;
    },
    getInheritedPluginDefaultsRevision,
    subscribePluginDefaultsRevision,
    cleanupChatSkillPluginDir,
    cleanupWorktreeChatPluginDirs,
    setAppliedApprovalReader,
    hasPendingApprovalsForSession,
    hasPendingRequestsForSession,
    rejectAllForSession,
    deferredToolsReloadCoordinator: () => deferredToolsReloadCoordinator,
    managedDelegationNote: (savedMode, chat) =>
      chat && delegatesThroughDaemon(chat)
        ? undefined
        : managedDelegationUnavailableInstruction(savedMode, BRAND.displayName),
    backgroundAndQueue: {
      flushAndStopOutputPollingForSession,
      stopAllOutputPolling,
      emitSessionEndedBackgroundTaskNotification,
      flushTelemetryWorktreeNow: (projectId, worktreeId) =>
        getTelemetrySyncService().flushWorktreeNow(projectId, worktreeId),
      recordInterruptedChats: (entries) =>
        recordInterruptedChats(
          entries.map((entry) =>
            withPausedAccount(
              entry,
              (provider) => peekProviderAccountIdentity(provider)?.accountEmail,
            ),
          ),
        ),
      noteInterruptedBotChats,
      clearAuthenticationInterruptedChat,
      releaseAuthenticationPauseForStop: (target, attemptId) =>
        getDesktopAuthPauseBridge()?.releaseAuthenticationPauseForStop(
          target,
          attemptId,
        ),
      releaseAuthenticationPause: (target, attemptId): void => {
        getDesktopAuthPauseBridge()?.releaseAuthenticationPause(
          target,
          attemptId,
        );
      },
      pauseForAuthentication: async (target, attemptId): Promise<void> => {
        const { pauseChatForAuthentication } =
          await import('../canopy-runtime/daemon-chat-ingest-route');
        await pauseChatForAuthentication(target, attemptId);
      },
    },
    get readPreferencesFile(): AgentSessionHostPort['readPreferencesFile'] {
      return readPreferencesFile;
    },
    readPreferencesFileDetailed,
    getProviderModelConfigDefaultsRevision,
    readLocalMemoryEnabledPreference,
    helperExecution: createDesktopSessionHelperExecutionPort(),
  };
  return Object.freeze(port);
}
