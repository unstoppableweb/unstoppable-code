import { normalizePersistedChatThinkingLevel } from '@canopy/protocol/thinking';
import {
  getProviderForModel,
  inferLegacyExecutionHarness,
  normalizeAgentModelConfig,
  resolveProviderModelConfig,
  normalizeThinkingForProvider,
  resolveKnownModel,
  type AgentModelConfig,
  type AgentProviderType,
  type ChatModel,
  type ChatTabPluginSelections,
  type LlmProviderUsageLimitBannerState,
  type PersistedChatTab,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { normalizeAgentArtifactCarryByTurn } from '@canopy/desktop-shared/lib/agent-artifacts';
import { readCodexSpeedRecord } from '@canopy/execution-engine/lib/codex-speed';
import { normalizePersistedUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { sanitizePersistedChatMessages } from '@/lib/chatMessageSanitization';
import type { ChatTab } from '@/stores/chatStore';
import {
  codexSpeedFields,
  retainedCodexSpeedFields,
  withoutCodexSpeed,
} from '@/stores/chat/codex-speed';
import { readPersistedMemoryByMessageId } from '@/stores/chat/memory';
import { normalizePendingClaudeTerminalWatcherMessages } from '@/stores/chat/pendingClaudeTerminalWatchers';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isLlmProviderUsageLimitBannerState(
  value: unknown,
): value is LlmProviderUsageLimitBannerState {
  return (
    isRecord(value) &&
    (value.provider === 'claude' || value.provider === 'codex') &&
    typeof value.message === 'string' &&
    typeof value.detectedAt === 'number' &&
    typeof value.dismissKey === 'string'
  );
}

export function readLegacyUsageLimitBannerFields(raw: unknown): {
  banner?: LlmProviderUsageLimitBannerState;
  dismissedKey?: string;
} {
  if (!isRecord(raw)) {
    return {};
  }
  const banner = isLlmProviderUsageLimitBannerState(raw.claudeUsageLimitBanner)
    ? raw.claudeUsageLimitBanner
    : undefined;
  const dismissedKey =
    typeof raw.dismissedClaudeUsageLimitBannerKey === 'string'
      ? raw.dismissedClaudeUsageLimitBannerKey
      : undefined;
  return { banner, dismissedKey };
}

export function persistedRowExtensionFields(
  row: object,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([key]) =>
        key.endsWith('Ref') ||
        key.endsWith('Refs') ||
        [
          'delegationSequence',
          'delegationAuthor',
          'delegationDelivery',
          'delegationSegment',
          'itemRevision',
          'final',
          'truncated',
        ].includes(key),
    ),
  );
}

export function hydratePersistedChatTab(
  pt: PersistedChatTab,
  defaults?: {
    pluginSelections?: ChatTabPluginSelections;
    model?: ChatModel;
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    codexFastModeEnabled?: boolean;
  },
): ChatTab {
  const persistedMessages = sanitizePersistedChatMessages(pt.messages);
  const pendingClaudeTerminalWatcherMessages =
    normalizePendingClaudeTerminalWatcherMessages(
      pt.pendingClaudeTerminalWatcherMessages,
    );
  const userMessageIds = new Set(
    persistedMessages
      .filter((message) => message.role === 'user')
      .map((message) => message.id),
  );
  const persistedMemory = readPersistedMemoryByMessageId(pt, userMessageIds);
  const artifactCarry = normalizeAgentArtifactCarryByTurn(
    pt.agentArtifactCarryByTurn,
    userMessageIds,
  );
  const validModel = pt.model
    ? (resolveKnownModel(pt.model) ?? pt.model)
    : defaults?.model;
  const aiCreditsRouted =
    pt.aiCreditsRouted ??
    (pt.aiCreditsRouting?.active === true ||
      (validModel !== undefined && isGatewayOnlyModel(validModel)));
  const usage = normalizePersistedUsage(
    pt.usage,
    validModel,
    aiCreditsRouted,
    pt.executionHarness ??
      (pt.providerType === 'opencode' ? 'opencode' : undefined),
  );

  const providerType: AgentProviderType | undefined =
    pt.providerType ??
    (validModel ? getProviderForModel(validModel) : undefined);
  const executionHarness =
    (pt.transcript?.messageCount ??
      pt.transcript?.committedMessageCount ??
      pt.messages.length) > 0 || pt.executionHarnessExplicitlyChosen === true
      ? (pt.executionHarness ??
        inferLegacyExecutionHarness({
          model: validModel,
          providerType,
          hasStarted: true,
        }))
      : undefined;

  const persistedModelConfig = normalizeAgentModelConfig(
    pt.modelConfig,
    'chat',
  );
  const persistedSpeed = readCodexSpeedRecord(
    persistedModelConfig,
    pt.codexFastModeEnabled,
  );
  const requestedSpeed =
    persistedSpeed ??
    readCodexSpeedRecord(defaults?.modelConfig, defaults?.codexFastModeEnabled);
  const fastModeExplicit = persistedSpeed !== undefined;
  const compatibilityModelConfig: AgentModelConfig = {
    ...withoutCodexSpeed(defaults?.modelConfig),
    ...withoutCodexSpeed(persistedModelConfig),
    ...(requestedSpeed === undefined ? {} : codexSpeedFields(requestedSpeed)),
  };
  const thinkingFallback: ThinkingLevel =
    compatibilityModelConfig.thinkingLevel ?? defaults?.thinkingLevel ?? 'high';
  const normalizedPersistedThinking = normalizePersistedChatThinkingLevel(
    persistedModelConfig?.thinkingLevel ?? pt.thinkingLevel,
    thinkingFallback,
  );
  const legacyThinkingLevel: ThinkingLevel = providerType
    ? normalizeThinkingForProvider(normalizedPersistedThinking, providerType)
    : normalizedPersistedThinking;
  const modelConfig = resolveProviderModelConfig(
    providerType ?? 'claude',
    {
      thinkingLevel: legacyThinkingLevel,
      modelConfig: {
        ...compatibilityModelConfig,
        thinkingLevel:
          persistedModelConfig?.thinkingLevel ?? legacyThinkingLevel,
      },
    },
    undefined,
  );

  const legacyUsageLimitBanner = readLegacyUsageLimitBannerFields(pt);
  const llmProviderUsageLimitBanner =
    pt.llmProviderUsageLimitBanner ?? legacyUsageLimitBanner.banner;
  const dismissedLlmProviderUsageLimitBannerKey =
    pt.dismissedLlmProviderUsageLimitBannerKey ??
    legacyUsageLimitBanner.dismissedKey;

  return {
    id: pt.id,
    title: pt.title,
    ...(pt.transcript ? { transcript: pt.transcript } : {}),
    ...(pt.transcriptLoaded !== undefined
      ? { transcriptLoaded: pt.transcriptLoaded }
      : {}),
    ...(pt.transcriptWindow ? { transcriptWindow: pt.transcriptWindow } : {}),
    ...(typeof pt.aiCreditsRouted === 'boolean' || aiCreditsRouted
      ? { aiCreditsRouted }
      : {}),
    ...(pt.kind === 'file' ? { kind: pt.kind } : {}),
    ...(pt.filePath ? { filePath: pt.filePath } : {}),
    ...(pt.fileViewMode ? { fileViewMode: pt.fileViewMode } : {}),
    ...(pt.description ? { description: pt.description } : {}),
    messages: persistedMessages.map((msg) => ({
      ...persistedRowExtensionFields(msg),
      id: msg.id,
      role: msg.role,
      ...(msg.hidden ? { hidden: true } : {}),
      ...(msg.silent === true
        ? {
            silent: true,
            ...(msg.silentInput ? { silentInput: msg.silentInput } : {}),
          }
        : {}),
      blocks: msg.blocks,
      timestamp: msg.timestamp,
      ...(msg.parentToolUseId ? { parentToolUseId: msg.parentToolUseId } : {}),
      ...(msg.parentBlockId ? { parentBlockId: msg.parentBlockId } : {}),
      ...(msg.codexThreadId ? { codexThreadId: msg.codexThreadId } : {}),
      ...(msg.codexTurnId ? { codexTurnId: msg.codexTurnId } : {}),
      ...(msg.attachmentPaths?.length
        ? { attachmentPaths: msg.attachmentPaths }
        : {}),
      ...(msg.attachmentPromptContexts?.length
        ? { attachmentPromptContexts: msg.attachmentPromptContexts }
        : {}),
      ...(msg.inputMode ? { inputMode: msg.inputMode } : {}),
      ...(msg.watcherFired ? { watcherFired: msg.watcherFired } : {}),
      ...(msg.agentSent ? { agentSent: msg.agentSent } : {}),
    })),
    status: 'idle',
    error: null,
    createdAt: pt.createdAt,
    queuedMessages: [],
    ...(persistedMemory ? { memoryByMessageId: persistedMemory } : {}),
    ...(artifactCarry ? { agentArtifactCarryByTurn: artifactCarry } : {}),
    ...(pt.inputDelivery ? { inputDelivery: pt.inputDelivery } : {}),
    planMode: pt.planMode ?? false,
    proposalMode: pt.proposalMode ?? 'optional',
    thinkingLevel: modelConfig.thinkingLevel,
    modelConfig,
    fastModeExplicit,
    ...(pt.kind !== 'file' && providerType === 'codex'
      ? { codexFastModeEnabled: modelConfig.fastMode }
      : {}),
    ...retainedCodexSpeedFields(pt.retainedCodexSpeed),
    ...(validModel ? { model: validModel } : {}),
    ...(providerType ? { providerType } : {}),
    ...(executionHarness ? { executionHarness } : {}),
    ...(pt.executionHarnessExplicitlyChosen === true
      ? { executionHarnessExplicitlyChosen: true }
      : {}),
    ...(pt.pendingPlanExit ? { pendingPlanExit: pt.pendingPlanExit } : {}),
    ...(pt.trackedPlanId ? { trackedPlanId: pt.trackedPlanId } : {}),
    ...(pt.trackedPlanSource
      ? { trackedPlanSource: pt.trackedPlanSource }
      : {}),
    ...(pt.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: pt.trackedPlanReviewStatus }
      : {}),
    ...(pt.pendingSystemInstructions?.length
      ? { pendingSystemInstructions: pt.pendingSystemInstructions }
      : {}),
    ...(pt.hasOutstandingProposal ? { hasOutstandingProposal: true } : {}),
    ...(pt.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: pt.latestRevisionNumber }
      : {}),
    ...(pt.sdkSessionId ? { sdkSessionId: pt.sdkSessionId } : {}),
    ...(pt.globalInstructionsSnapshot !== undefined
      ? { globalInstructionsSnapshot: pt.globalInstructionsSnapshot }
      : {}),
    ...(pt.newChatStartedWatcherPending
      ? { newChatStartedWatcherPending: true }
      : {}),
    ...(pt.newChatStartedWatcherFiredAt
      ? { newChatStartedWatcherFiredAt: pt.newChatStartedWatcherFiredAt }
      : {}),
    ...(pt.pendingRevertAttachmentPath
      ? { pendingRevertAttachmentPath: pt.pendingRevertAttachmentPath }
      : {}),
    ...(pendingClaudeTerminalWatcherMessages?.length
      ? { pendingClaudeTerminalWatcherMessages }
      : {}),
    ...(typeof pt.scheduledSendDraft?.runAt === 'string'
      ? { scheduledSendDraft: { runAt: pt.scheduledSendDraft.runAt } }
      : {}),
    ...(pt.readOnly ? { readOnly: true } : {}),
    ...(pt.staleSessionDetected
      ? { staleSessionDetected: pt.staleSessionDetected }
      : {}),
    ...(llmProviderUsageLimitBanner ? { llmProviderUsageLimitBanner } : {}),
    ...(dismissedLlmProviderUsageLimitBannerKey
      ? {
          dismissedLlmProviderUsageLimitBannerKey,
        }
      : {}),
    ...(pt.aiCreditsNoBillingSource
      ? { aiCreditsNoBillingSource: pt.aiCreditsNoBillingSource }
      : {}),
    ...(pt.aiCreditsRouting ? { aiCreditsRouting: pt.aiCreditsRouting } : {}),
    ...(pt.pluginSelections
      ? { pluginSelections: normalizePluginSelections(pt.pluginSelections) }
      : defaults?.pluginSelections
        ? {
            pluginSelections: normalizePluginSelections(
              defaults.pluginSelections,
            ),
          }
        : {}),
    ...(typeof pt.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: pt.deferredToolsAllowed }
      : {}),
    ...(pt.discovery ? { discovery: pt.discovery } : {}),
    ...(usage ? { usage } : {}),
    ...(pt.agentUsage ? { agentUsage: pt.agentUsage } : {}),
    ...(pt.turnDiffs ? { turnDiffs: pt.turnDiffs } : {}),
    ...(pt.interfaceMode ? { interfaceMode: pt.interfaceMode } : {}),
    ...(pt.claudeTerminal ? { claudeTerminal: pt.claudeTerminal } : {}),
  };
}

export function clonePersistedChatTabForResume(
  pt: PersistedChatTab,
  overrides?: { clearMessages?: boolean; clearSession?: boolean },
): PersistedChatTab {
  const cloned: PersistedChatTab = {
    ...pt,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };

  if (overrides?.clearMessages) {
    cloned.messages = [];
    delete cloned.memoryByMessageId;
  }

  if (overrides?.clearSession) {
    delete cloned.sdkSessionId;
    delete cloned.globalInstructionsSnapshot;
    delete cloned.claudeForkSessionOnNextSend;
    delete cloned.staleSessionDetected;
    delete cloned.pendingPlanExit;
    delete cloned.pendingSystemInstructions;
    delete cloned.readOnly;
  }

  return cloned;
}
