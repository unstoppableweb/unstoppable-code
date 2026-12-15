/*
 * Electron main's composition of the Antigravity, Copilot, Cursor, and OpenCode
 * provider host ports (CAN-9909, Lane 3 PR 6).
 *
 * Only the composition root (`canopy-runtime/desktop-runtime.ts`) constructs
 * and installs these ports. This module imports ONLY `@canopy/core-runtime`
 * ports and type-only augmentations — never runtime code from
 * `@canopy/desktop-shared/node/agent/*`.
 */
import type { AgentProviderHostTypeAugmentationsLoaded } from '@canopy/desktop-shared/node/agent/providers/host-type-augmentations';
import type { AntigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import type { CopilotHostPort } from '@canopy/core-runtime/node/agent/providers/copilot';
import type { CursorHostPort } from '@canopy/core-runtime/node/agent/providers/cursor';
import type { OpenCodeHostPort } from '@canopy/core-runtime/node/agent/providers/opencode';
import type {
  ProviderDelegationHostCommon,
  ProviderHostLoggingPort,
  ProviderInterfaceAdapterPort,
} from '@canopy/core-runtime/node/agent/providers/shared';

import {
  assertAgentWorkerContext,
  currentAgentWorkerContext,
} from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { spawnProviderProcess } from '../agent-runs/provider-process-host';
import { resolveSessionAiCreditsAttribution } from '../agents/ai-credits-routing';
import { delegateAppToolGuidance } from '../agents/delegation/canopy-tools';
import { captureHomeCapabilities } from '../agents/delegation/capture-home-capabilities';
import { DelegationChildNormalizer } from '../agents/delegation/child-row-normalizers';
import {
  CHILD_LEDGER_TOOLS,
  childDelegationGuidance,
} from '../agents/delegation/child-tools';
import { managedDelegationEnabled } from '../agents/delegation/gate';
import {
  childLedgerGuidance,
  retainChildLedgerTools,
} from '../agents/delegation/ledger-tools';
import { openCodeDelegationPolicyIdentity } from '../agents/delegation/opencode-policy';
import {
  DELEGATION_STREAM_PREVIEW_LIMITS,
  DelegationTranscriptRecorder,
} from '../agents/delegation/transcript-recorder';
import {
  TranscriptForkContext,
  buildTranscriptForkPrompt,
  readTranscriptRecoveryPrompt,
} from '../agents/transcript-fork-context';
import { isAntigravityConnectionEnabled } from '../antigravity/connection';
import { markAntigravityCatalogStale } from '../antigravity/models';
import { guardBotEntry } from '../bots/bot-entry-guard';
import {
  mayExposeLedgerTools,
  openLedgerChatTools,
} from '../canopy-tools/ledger-tools-runtime';
import {
  buildCodeGraphToolPromptLines,
  buildCoworkInjectedToolPrompt,
  buildDeferredToolsGuidance,
  buildLedgerPlanModeInstruction,
  buildWorktreeInjectedToolPrompt,
} from '../canopy-tools/prompting';
import {
  assertCopilotConnectionGeneration,
  assertCopilotModelAvailable,
  openManagedCopilotRuntime,
} from '../copilot/connection';
import { authorizeCopilotNativeTool } from '../copilot/tool-approval';
import { getManagedCursorRuntime } from '../cursor/connection';
import { authorizeCursorMcpTool } from '../cursor/tool-approval';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { resolveAgentAttachmentsDirCandidates } from '../lib/agent-attachments';
import { readChatTabsFile, readChatTranscript } from '../lib/chat-tabs-reader';
import { chatVisualsPromptEligible } from '../lib/chat-visuals-feature-flag';
import { buildLocalMemoryPromptNudge } from '../lib/cowork-chat-system-prompt';
import {
  logMainProcessError,
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { getWorkspaceWorktreeDir, getWorktreeDataDir } from '../lib/paths';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  resolveRegisteredChatWorktree,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { getWorkspaceType, isCoworkWorkspace } from '../lib/workspace-registry';
import { listWorkspaceWorktreeRepoEntries } from '../lib/worktree-repo-entries';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { getObservabilityService } from '../observability';
import { assertOpenCodeConnectionGeneration } from '../opencode/connection';
import {
  createMcpToolArgumentClassifier,
  validateOpenCodeMcpSchema,
} from '../opencode/schema-validation';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { discoverHomeCapabilities } from '../plugins/home-capabilities';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import {
  buildCursorCapabilityProjection,
  resolvePlugins,
} from '../plugins/plugin-resolver';
import { requestChatTombstones } from '../plugins/request-chat-tombstones';
import { getAttentionTracker } from '../services/attention-tracker';
import {
  commitPendingPlanExit,
  publishOpenCodePlanProposal,
} from '../services/chat-state-plan-exit';
import { openTurnLedger } from '../services/visual-tool-identity';

export type _DesktopAgentProvidersAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

const loggingPort: ProviderHostLoggingPort = {
  info: (message, context) => logMainProcessInfo(message, context),
  warn: (message, context) => logMainProcessWarn(message, context),
  error: (message, context) => logMainProcessError(message, context),
};

const interfaceAdapterPort: ProviderInterfaceAdapterPort = {
  createApprovalSession: (interfacePort, input) =>
    interfacePort.broker.createApprovalSession(input),
  requestUserAnswers: (interfacePort, request) =>
    interfacePort.broker.requestUserAnswers(request),
  presentPlanExit: (interfacePort, event) =>
    interfacePort.presentPlanExit(event),
};

const sharedDelegationPort: ProviderDelegationHostCommon = {
  managedDelegationEnabled,
  createManagedDelegationSession: async (options) => {
    const { createManagedDelegationSession } =
      await import('../agents/delegation/service');
    return createManagedDelegationSession(options);
  },
  delegateAppToolGuidance,
  childDelegationGuidance,
  createChildNormalizer: (blockId, options) =>
    new DelegationChildNormalizer(blockId, options),
  createTranscriptRecorder: (limits) =>
    new DelegationTranscriptRecorder(limits),
  streamPreviewLimits: DELEGATION_STREAM_PREVIEW_LIMITS,
};

export interface DesktopAgentProviderHostPorts {
  readonly antigravity: AntigravityHostPort;
  readonly copilot: CopilotHostPort;
  readonly cursor: CursorHostPort;
  readonly opencode: OpenCodeHostPort;
}

export function createDesktopAgentProviderHostPorts(): DesktopAgentProviderHostPorts {
  const antigravity: AntigravityHostPort = {
    logging: loggingPort,
    interfaceAdapter: interfaceAdapterPort,
    workerContext: {
      assertAgentWorkerContext,
    },
    connection: {
      isAntigravityConnectionEnabled,
      markAntigravityCatalogStale,
      openAntigravityRuntime: async (input) => {
        const { openAntigravityRuntime } =
          await import('../antigravity/runtime');
        return openAntigravityRuntime(input);
      },
    },
    mcp: {
      getMcpHttpProxyService,
      getStdioMcpBroker: async () => {
        const { getCodexRuntimeService } =
          await import('../codex/runtime-service');
        return getCodexRuntimeService();
      },
      createMcpToolArgumentClassifier,
      authorizeCursorMcpTool,
    },
    delegation: {
      ...sharedDelegationPort,
      childLedgerTools: CHILD_LEDGER_TOOLS,
      childLedgerGuidance,
      retainChildLedgerTools,
    },
    tools: {
      mayExposeLedgerTools,
      openLedgerChatTools,
      buildCodeGraphToolPromptLines,
      buildDeferredToolsGuidance,
      buildLedgerPlanModeInstruction,
    },
    plugins: {
      resolveEffectiveChatPluginContext,
      resolvePlugins,
      buildCursorCapabilityProjection,
    },
    workspace: {
      isCoworkWorkspace,
      getWorkspaceType,
      getWorkspaceWorktreeDir,
      resolveRegisteredChatWorktree,
      listWorkspaceWorktreeRepoEntries,
      resolveAgentAttachmentsDirCandidates,
      guardBotEntry,
      createTranscriptForkContext: (scope, providerLabel, markerName) =>
        new TranscriptForkContext(scope, providerLabel, markerName),
      readTranscriptRecoveryPrompt,
      isWorktreeChatMessageCommitted: async (scope, messageId) => {
        const { isWorktreeChatMessageCommitted } =
          await import('../services/chat-service');
        return isWorktreeChatMessageCommitted(scope, messageId);
      },
      commitPendingPlanExit,
      getAttentionTracker,
    },
  };

  const copilot: CopilotHostPort = {
    logging: loggingPort,
    interfaceAdapter: interfaceAdapterPort,
    workerContext: {
      assertAgentWorkerContext,
    },
    connection: {
      openManagedCopilotRuntime,
      assertCopilotConnectionGeneration,
      assertCopilotModelAvailable,
    },
    approvals: {
      authorizeCursorMcpTool,
      authorizeCopilotNativeTool,
      deferredToolsReloadCoordinator,
    },
    mcp: {
      getMcpHttpProxyService,
    },
    delegation: {
      ...sharedDelegationPort,
      captureHomeCapabilities,
    },
    tools: {
      buildCoworkInjectedToolPrompt,
      buildWorktreeInjectedToolPrompt,
      buildLocalMemoryPromptNudge,
    },
    plugins: {
      resolveEffectiveChatPluginContext,
      requestChatTombstones,
      discoverHomeCapabilities,
      refreshInvocableInventoryAfterMutation,
      resolvePlugins,
      buildCursorCapabilityProjection,
    },
    workspace: {
      isCoworkWorkspace,
      getWorktreeDataDir,
      resolveWorktreeTargetIds,
      readPreferencesFile,
      resolveLocalMemoryPolicy,
      createTranscriptForkContext: (scope, providerLabel, markerName) =>
        new TranscriptForkContext(scope, providerLabel, markerName),
      hasTranscriptMessage: async (scope, chatId, messageId) => {
        const { getChatStateService } =
          await import('../services/chat-state-service');
        return getChatStateService().hasTranscriptMessage(
          scope,
          chatId,
          messageId,
        );
      },
    },
  };

  const cursor: CursorHostPort = {
    logging: loggingPort,
    workerContext: {
      assertAgentWorkerContext,
      spawnProviderProcess,
    },
    session: {
      loadCursorProviderClass: () => import('../agents/cursor-session'),
    },
    connection: {
      getManagedCursorRuntime,
      verifyCursorVersion: async (providerProcess, launch, env, signal) => {
        const { verifyCursorVersion } =
          await import('../cursor/approval-check');
        return verifyCursorVersion(providerProcess, launch, env, signal);
      },
    },
    mcp: {
      getMcpHttpProxyService,
    },
    delegation: sharedDelegationPort,
    plugins: {
      buildCursorCapabilityProjection,
    },
    workspace: {
      readChatTabsFile,
      buildTranscriptForkPrompt,
    },
  };

  const opencode: OpenCodeHostPort = {
    logging: loggingPort,
    interfaceAdapter: interfaceAdapterPort,
    workerContext: {
      assertAgentWorkerContext,
      currentAgentWorkerContext,
      spawnProviderProcess,
    },
    connection: {
      assertOpenCodeConnectionGeneration,
      openExecutionRuntime: async (input) => {
        const { openOpenCodeExecutionRuntime } =
          await import('../opencode/execution-runtime');
        return openOpenCodeExecutionRuntime(input);
      },
      resolveSessionAiCreditsAttribution,
    },
    approvals: {
      authorizeCursorMcpTool,
      deferredToolsReloadCoordinator,
    },
    mcp: {
      getMcpHttpProxyService,
      getStdioMcpBroker: async () => {
        const { getCodexRuntimeService } =
          await import('../codex/runtime-service');
        return getCodexRuntimeService();
      },
      validateOpenCodeMcpSchema,
    },
    delegation: {
      ...sharedDelegationPort,
      childLedgerTools: CHILD_LEDGER_TOOLS,
      childLedgerGuidance,
      retainChildLedgerTools,
      captureHomeCapabilities,
      openCodeDelegationPolicyIdentity,
    },
    tools: {
      mayExposeLedgerTools,
      openLedgerChatTools,
      buildCoworkInjectedToolPrompt,
      buildWorktreeInjectedToolPrompt,
      buildDeferredToolsGuidance,
      buildLedgerPlanModeInstruction,
      buildLocalMemoryPromptNudge,
      chatVisualsPromptEligible,
      openTurnLedger,
    },
    plugins: {
      resolveEffectiveChatPluginContext,
      requestChatTombstones,
      discoverHomeCapabilities,
      refreshInvocableInventoryAfterMutation,
      resolvePlugins,
      buildCursorCapabilityProjection,
    },
    workspace: {
      isCoworkWorkspace,
      getWorktreeDataDir,
      resolveWorktreeTargetIds,
      readPreferencesFile,
      resolveLocalMemoryPolicy,
      readChatTabsFile,
      readChatTranscript,
      publishOpenCodePlanProposal,
      recordSessionDiagnostic: (record) =>
        getObservabilityService().recordSessionDiagnostic(record),
    },
  };

  return { antigravity, copilot, cursor, opencode };
}
