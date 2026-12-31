import { CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY } from '@canopy/protocol/canopy-core';
import { normalizePersistedChatThinkingLevel } from '@canopy/protocol/thinking';
import { isFileDiffContext } from '@canopy/desktop-shared/types/code-review';
import type {
  ChatBillingFramework,
  ChatInterfaceMode,
  ChatModel,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  chatTabHasConversationContent,
  emptyWorktreeChat,
  resolveTabProviderType,
} from './tab-utils';
import { persistableProvisionalFirstSendView } from './provisional-first-send';
import { hasAnyTombstones } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  EXTERNAL_PROJECT_PROVIDERS,
  getProviderForModel,
  inferLegacyExecutionHarness,
  hasAnySelections,
  normalizeAgentModelConfig,
  resolveKnownModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type AgentProviderType,
  type ChatTabsFile,
  type ExternalProjectProvider,
  type FileTabViewMode,
  type PersistedChatMessage,
  type PersistedChatTab,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  deriveCurrentTaskTodosFromMessages,
  deriveCurrentTodosFromMessages,
} from '@/lib/transcript-parser';
import { sanitizePersistedChatMessages } from '@/lib/chatMessageSanitization';
import { normalizePersistedUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { isClaudeTerminalEligibleChatTab } from '@/lib/chat-provider';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { normalizeAgentArtifactCarryByTurn } from '@canopy/desktop-shared/lib/agent-artifacts';
import { readCodexSpeedRecord } from '@canopy/execution-engine/lib/codex-speed';
import {
  persistedRowExtensionFields,
  readLegacyUsageLimitBannerFields,
} from '@/lib/chatTabPersistence';
import {
  codexSpeedFields,
  retainedCodexSpeedFields,
  tabRequestedCodexSpeed,
  withoutCodexSpeed,
} from './codex-speed';
import { toPersistedPendingQuestions } from './pending-questions';
import { toPersistedPendingApprovals } from './pending-approvals';
import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import {
  normalizeMemoryByMessageId,
  readPersistedMemoryByMessageId,
} from './memory';
import { normalizePendingClaudeTerminalWatcherMessages } from './pendingClaudeTerminalWatchers';
import type {
  ChatMessage,
  ChatTab,
  PendingQuestion,
  WorktreeChatState,
} from './types';
import {
  isApprovalMode,
  normalizeApprovalRules,
} from '@canopy/desktop-shared/lib/approval-engine';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';

function isExternalProjectProvider(
  value: unknown,
): value is ExternalProjectProvider {
  return EXTERNAL_PROJECT_PROVIDERS.some((provider) => provider === value);
}

export function isFileTabViewMode(value: unknown): value is FileTabViewMode {
  return (
    value === 'raw' ||
    value === 'preview' ||
    value === 'table' ||
    value === 'diff'
  );
}

export function toPersistedMessage(msg: ChatMessage): PersistedChatMessage {
  const agentSent =
    msg.role === 'user'
      ? (parseAgentSentInfo(msg.agentSent) ?? undefined)
      : undefined;
  return {
    ...persistedRowExtensionFields(msg),
    id: msg.id,
    role: msg.role,
    ...(msg.hidden ? { hidden: true } : {}),
    ...(msg.cancelled ? { cancelled: true } : {}),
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
    ...(msg.userMessageSource
      ? { userMessageSource: msg.userMessageSource }
      : {}),
    ...(msg.autoResume ? { autoResume: msg.autoResume } : {}),
    ...(agentSent ? { agentSent } : {}),
    ...(msg.claudeUuid ? { claudeUuid: msg.claudeUuid } : {}),
  };
}

export function toPersistedTab(tab: ChatTab): PersistedChatTab {
  const normalizedPluginSelections = tab.pluginSelections
    ? normalizePluginSelections(tab.pluginSelections)
    : undefined;
  const shouldPersistPluginSelections =
    normalizedPluginSelections !== undefined &&
    hasAnySelections(normalizedPluginSelections);
  const userMessageIds = new Set(
    tab.messages
      .filter((message) => message.role === 'user')
      .map((message) => message.id),
  );
  const persistedMemory = normalizeMemoryByMessageId(
    tab.memoryByMessageId,
    tab.transcript ? undefined : userMessageIds,
  );
  const artifactCarry = normalizeAgentArtifactCarryByTurn(
    tab.agentArtifactCarryByTurn,
    tab.transcript ? undefined : userMessageIds,
  );
  const persistedModelConfig: AgentModelConfig = tab.fastModeExplicit
    ? codexSpeedFields(tabRequestedCodexSpeed(tab))
    : {};
  if (tab.thinkingLevel !== 'high') {
    persistedModelConfig.thinkingLevel = tab.thinkingLevel;
  }
  const hasModelConfig = Object.keys(persistedModelConfig).length > 0;
  const pendingClaudeTerminalWatcherMessages =
    normalizePendingClaudeTerminalWatcherMessages(
      tab.pendingClaudeTerminalWatcherMessages,
    );

  const persistable = persistableProvisionalFirstSendView(tab);

  return {
    id: tab.id,
    title: persistable.title,
    ...(tab.kind === 'file' ? { kind: tab.kind } : {}),
    ...(tab.filePath ? { filePath: tab.filePath } : {}),
    ...(tab.fileViewMode ? { fileViewMode: tab.fileViewMode } : {}),
    ...(tab.fileDiffContext ? { fileDiffContext: tab.fileDiffContext } : {}),
    ...(tab.pinned ? { pinned: true } : {}),
    ...(tab.customTitle ? { customTitle: tab.customTitle } : {}),
    ...(persistable.automaticTitleState
      ? { automaticTitleState: persistable.automaticTitleState }
      : {}),
    ...(tab.description ? { description: tab.description } : {}),
    messages: sanitizePersistedChatMessages(persistable.messages).map(
      toPersistedMessage,
    ),
    ...(persistedMemory ? { memoryByMessageId: persistedMemory } : {}),
    ...(artifactCarry ? { agentArtifactCarryByTurn: artifactCarry } : {}),
    ...(tab.inputDelivery ? { inputDelivery: tab.inputDelivery } : {}),
    createdAt: tab.createdAt,
    ...(tab.planMode ? { planMode: true } : {}),
    ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
    ...(tab.sessionApprovalRules?.length
      ? { sessionApprovalRules: tab.sessionApprovalRules }
      : {}),
    ...(tab.thinkingLevel !== 'high'
      ? { thinkingLevel: tab.thinkingLevel }
      : {}),
    ...(hasModelConfig ? { modelConfig: persistedModelConfig } : {}),
    ...retainedCodexSpeedFields(tab.retainedCodexSpeed),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.modelExplicitlyChosen ? { modelExplicitlyChosen: true } : {}),
    ...(tab.billingExplicitlyChosen ? { billingExplicitlyChosen: true } : {}),
    ...(tab.thinkingLevelExplicit ? { thinkingLevelExplicit: true } : {}),
    ...(tab.defaultStampModel
      ? { defaultStampModel: tab.defaultStampModel }
      : {}),
    ...(tab.autoArchive === true ? { autoArchive: true } : {}),
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...((chatTabHasConversationContent(tab) ||
      tab.executionHarnessExplicitlyChosen === true) &&
    tab.executionHarness
      ? { executionHarness: tab.executionHarness }
      : {}),
    ...(tab.executionHarnessExplicitlyChosen === true
      ? { executionHarnessExplicitlyChosen: true }
      : {}),
    ...(tab.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(tab.autoRoutedModels ? { autoRoutedModels: tab.autoRoutedModels } : {}),
    ...(tab.turnEnds ? { turnEnds: tab.turnEnds } : {}),
    ...(tab.unacceptedTurnEnds
      ? { unacceptedTurnEnds: tab.unacceptedTurnEnds }
      : {}),
    ...(tab.unread === true ? { unread: true } : {}),
    ...(tab.unread === true && tab.unreadMarkedManually === true
      ? { unreadMarkedManually: true }
      : {}),
    ...(tab.pendingPlanExit ? { pendingPlanExit: tab.pendingPlanExit } : {}),
    ...(tab.pendingPlanExitRequestId
      ? { pendingPlanExitRequestId: tab.pendingPlanExitRequestId }
      : {}),
    ...(tab.trackedPlanId ? { trackedPlanId: tab.trackedPlanId } : {}),
    ...(tab.trackedPlanImplementation
      ? { trackedPlanImplementation: tab.trackedPlanImplementation }
      : {}),
    ...(tab.trackedPlanSource
      ? { trackedPlanSource: tab.trackedPlanSource }
      : {}),
    ...(tab.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: tab.trackedPlanReviewStatus }
      : {}),
    ...(tab.pendingSystemInstructions?.length
      ? { pendingSystemInstructions: tab.pendingSystemInstructions }
      : {}),
    ...(tab.hasOutstandingProposal ? { hasOutstandingProposal: true } : {}),
    ...(tab.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: tab.latestRevisionNumber }
      : {}),
    ...(tab.proposalMode !== 'optional'
      ? { proposalMode: tab.proposalMode }
      : {}),
    ...(tab.sdkSessionId ? { sdkSessionId: tab.sdkSessionId } : {}),
    ...(tab.globalInstructionsSnapshot !== undefined
      ? { globalInstructionsSnapshot: tab.globalInstructionsSnapshot }
      : {}),
    ...(tab.codexReconstructionSeedId
      ? { codexReconstructionSeedId: tab.codexReconstructionSeedId }
      : {}),
    ...(tab.claudeForkSessionOnNextSend
      ? { claudeForkSessionOnNextSend: true }
      : {}),
    ...(tab.newChatStartedWatcherPending
      ? { newChatStartedWatcherPending: true }
      : {}),
    ...(tab.newChatStartedWatcherFiredAt
      ? { newChatStartedWatcherFiredAt: tab.newChatStartedWatcherFiredAt }
      : {}),
    ...(tab.pendingRevertAttachmentPath &&
    tab.returnedRevert?.path !== tab.pendingRevertAttachmentPath
      ? { pendingRevertAttachmentPath: tab.pendingRevertAttachmentPath }
      : {}),
    ...(pendingClaudeTerminalWatcherMessages?.length
      ? { pendingClaudeTerminalWatcherMessages }
      : {}),
    ...(tab.scheduledSendDraft?.runAt
      ? { scheduledSendDraft: { runAt: tab.scheduledSendDraft.runAt } }
      : {}),
    ...(tab.readOnly ? { readOnly: true } : {}),
    ...(tab.importedFrom ? { importedFrom: tab.importedFrom } : {}),
    ...(tab.staleSessionDetected
      ? { staleSessionDetected: tab.staleSessionDetected }
      : {}),
    ...(tab.llmProviderUsageLimitBanner
      ? { llmProviderUsageLimitBanner: tab.llmProviderUsageLimitBanner }
      : {}),
    ...(tab.dismissedLlmProviderUsageLimitBannerKey
      ? {
          dismissedLlmProviderUsageLimitBannerKey:
            tab.dismissedLlmProviderUsageLimitBannerKey,
        }
      : {}),
    ...(tab.aiCreditsNoBillingSource
      ? { aiCreditsNoBillingSource: tab.aiCreditsNoBillingSource }
      : {}),
    ...(tab.aiCreditsRouting ? { aiCreditsRouting: tab.aiCreditsRouting } : {}),
    ...(typeof tab.aiCreditsRouted === 'boolean'
      ? { aiCreditsRouted: tab.aiCreditsRouted }
      : {}),
    ...(tab.subscriptionBillingOverride
      ? { subscriptionBillingOverride: tab.subscriptionBillingOverride }
      : {}),
    ...(shouldPersistPluginSelections
      ? { pluginSelections: normalizedPluginSelections }
      : {}),
    ...(hasAnyTombstones(tab.disabledGlobalPluginSelections)
      ? { disabledGlobalPluginSelections: tab.disabledGlobalPluginSelections }
      : {}),
    ...(tab.inheritedPluginDefaultsVersion !== undefined
      ? { inheritedPluginDefaultsVersion: tab.inheritedPluginDefaultsVersion }
      : {}),
    ...(typeof tab.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: tab.deferredToolsAllowed }
      : {}),
    ...(tab.discovery ? { discovery: tab.discovery } : {}),
    ...(tab.usage ? { usage: tab.usage } : {}),
    ...(tab.agentUsage && Object.keys(tab.agentUsage).length > 0
      ? { agentUsage: tab.agentUsage }
      : {}),
    ...(tab.turnDiffs && Object.keys(tab.turnDiffs).length > 0
      ? { turnDiffs: tab.turnDiffs }
      : {}),
    ...(tab.turnFeedback && Object.keys(tab.turnFeedback).length > 0
      ? { turnFeedback: tab.turnFeedback }
      : {}),
    ...(tab.attentionDismissedAt !== undefined
      ? { attentionDismissedAt: tab.attentionDismissedAt }
      : {}),
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    ...(tab.adhocMigrationSource
      ? { adhocMigrationSource: tab.adhocMigrationSource }
      : {}),
    ...(tab.forkedFrom ? { forkedFrom: tab.forkedFrom } : {}),
    ...(tab.sharedRun ? { sharedRun: tab.sharedRun } : {}),
    ...(tab.interfaceMode ? { interfaceMode: tab.interfaceMode } : {}),
    ...(tab.claudeTerminal ? { claudeTerminal: tab.claudeTerminal } : {}),
  };
}

export function toPersistedTabs(
  state: WorktreeChatState,
  options?: {
    projectId: string;
    worktreeId: string;
    pendingQuestions: Record<string, PendingQuestion>;
    pendingApprovals?: Record<string, ApprovalRequestEvent>;
  },
): ChatTabsFile {
  const persistableTabs = state.tabs.filter(
    (tab) => tab.queuedHookPlaceholder !== true,
  );
  const persistedActiveTabId = persistableTabs.some(
    (tab) => tab.id === state.activeTabId,
  )
    ? state.activeTabId
    : (persistableTabs[persistableTabs.length - 1]?.id ?? '');

  const tabs: PersistedChatTab[] = persistableTabs.map(toPersistedTab);
  const pendingQuestions = options
    ? toPersistedPendingQuestions(
        options.projectId,
        options.worktreeId,
        { ...state, tabs: persistableTabs },
        options.pendingQuestions,
      )
    : undefined;
  const pendingApprovals = options
    ? toPersistedPendingApprovals(
        options.projectId,
        options.worktreeId,
        { ...state, tabs: persistableTabs },
        options.pendingApprovals ?? {},
      )
    : undefined;

  return {
    version: 1,
    tabs,
    activeTabId: persistedActiveTabId,
    ...(state.lastActiveEditableChatId &&
    persistableTabs.some(
      (tab) =>
        tab.id === state.lastActiveEditableChatId &&
        tab.kind !== 'file' &&
        !tab.readOnly,
    )
      ? { lastActiveEditableChatId: state.lastActiveEditableChatId }
      : {}),
    ...(state.lastActiveChatProvider
      ? { lastActiveChatProvider: state.lastActiveChatProvider }
      : {}),
    ...(pendingQuestions ? { pendingQuestions } : {}),
    ...(pendingApprovals ? { pendingApprovals } : {}),
  };
}

export interface PersistedTabsChangedEntry {
  tab: ChatTab;
  persisted: PersistedChatTab;
}

export interface PersistedTabsDelta {
  file: ChatTabsFile;
  changedEntries: PersistedTabsChangedEntry[];
  removedTabIds: string[];
}

export function toPersistedTabsWithCache(
  state: WorktreeChatState,
  options: {
    projectId: string;
    worktreeId: string;
    pendingQuestions: Record<string, PendingQuestion>;
    pendingApprovals?: Record<string, ApprovalRequestEvent>;
  },
  cache: WeakMap<ChatTab, PersistedChatTab>,
  previousTabIds: ReadonlySet<string>,
): PersistedTabsDelta {
  const persistableTabs = state.tabs.filter(
    (tab) => tab.queuedHookPlaceholder !== true,
  );
  const persistedActiveTabId = persistableTabs.some(
    (tab) => tab.id === state.activeTabId,
  )
    ? state.activeTabId
    : (persistableTabs[persistableTabs.length - 1]?.id ?? '');

  const changedEntries: PersistedTabsChangedEntry[] = [];
  const tabs: PersistedChatTab[] = persistableTabs.map((tab) => {
    const cached = cache.get(tab);
    if (cached) {
      return cached;
    }
    const persisted = toPersistedTab(tab);
    changedEntries.push({ tab, persisted });
    return persisted;
  });

  const currentTabIds = new Set(tabs.map((tab) => tab.id));
  const removedTabIds = Array.from(previousTabIds).filter(
    (id) => !currentTabIds.has(id),
  );

  const pendingQuestions = toPersistedPendingQuestions(
    options.projectId,
    options.worktreeId,
    { ...state, tabs: persistableTabs },
    options.pendingQuestions,
  );
  const pendingApprovals = toPersistedPendingApprovals(
    options.projectId,
    options.worktreeId,
    { ...state, tabs: persistableTabs },
    options.pendingApprovals ?? {},
  );

  return {
    file: {
      version: 1,
      tabs,
      activeTabId: persistedActiveTabId,
      ...(state.lastActiveEditableChatId &&
      persistableTabs.some(
        (tab) =>
          tab.id === state.lastActiveEditableChatId &&
          tab.kind !== 'file' &&
          !tab.readOnly,
      )
        ? { lastActiveEditableChatId: state.lastActiveEditableChatId }
        : {}),
      ...(state.lastActiveChatProvider
        ? { lastActiveChatProvider: state.lastActiveChatProvider }
        : {}),
      ...(pendingQuestions ? { pendingQuestions } : {}),
      ...(pendingApprovals ? { pendingApprovals } : {}),
    },
    changedEntries,
    removedTabIds,
  };
}

function shownFilePath(
  pt: PersistedChatTab,
  unreadMarker: unknown,
): string | undefined {
  if (pt.filePath) return pt.filePath;
  if (pt.kind !== 'file') return undefined;
  return pt.filePath === undefined &&
    Array.isArray(unreadMarker) &&
    unreadMarker.includes('filePath')
    ? undefined
    : '';
}

export function fromPersistedTab(
  pt: PersistedChatTab,
  defaults?: { modelConfig?: AgentModelConfig; thinkingLevel?: ThinkingLevel },
  unreadMarker: unknown = Reflect.get(
    pt,
    CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
  ),
): ChatTab {
  const filePath = shownFilePath(pt, unreadMarker);
  const validModel = pt.model ? resolveKnownModel(pt.model) : undefined;
  const hydratedModel = validModel ?? pt.model;
  const hydratedDefaultStampModel = pt.defaultStampModel
    ? (resolveKnownModel(pt.defaultStampModel) ?? pt.defaultStampModel)
    : undefined;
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
  const messages = sanitizePersistedChatMessages(pt.messages).map(
    toPersistedMessage,
  );
  const userMessageIds = new Set(
    messages
      .filter((message) => message.role === 'user')
      .map((message) => message.id),
  );
  const persistedMemory = readPersistedMemoryByMessageId(
    pt,
    pt.transcript ? undefined : userMessageIds,
  );
  const artifactCarry = normalizeAgentArtifactCarryByTurn(
    pt.agentArtifactCarryByTurn,
    pt.transcript ? undefined : userMessageIds,
  );
  const currentTodos = pt.transcript
    ? pt.transcript.todos
    : deriveCurrentTodosFromMessages(messages);
  const currentTaskTodos = pt.transcript
    ? pt.transcript.taskTodos
    : deriveCurrentTaskTodosFromMessages(messages);
  const pendingClaudeTerminalWatcherMessages =
    normalizePendingClaudeTerminalWatcherMessages(
      pt.pendingClaudeTerminalWatcherMessages,
    );

  const providerType: AgentProviderType | undefined =
    pt.providerType ??
    (validModel ? getProviderForModel(validModel) : undefined);
  const executionHarness =
    (pt.transcript?.messageCount ??
      pt.transcript?.committedMessageCount ??
      messages.length) > 0 || pt.executionHarnessExplicitlyChosen === true
      ? (pt.executionHarness ??
        inferLegacyExecutionHarness({
          model: hydratedModel,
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
    persistedSpeed ?? readCodexSpeedRecord(defaults?.modelConfig);
  const modelConfigInput: AgentModelConfig = {
    ...withoutCodexSpeed(defaults?.modelConfig),
    ...withoutCodexSpeed(persistedModelConfig),
    ...(requestedSpeed === undefined ? {} : codexSpeedFields(requestedSpeed)),
  };
  const fastModeExplicit = persistedSpeed !== undefined;
  const thinkingLevel: ThinkingLevel = normalizePersistedChatThinkingLevel(
    persistedModelConfig?.thinkingLevel ?? pt.thinkingLevel,
    modelConfigInput.thinkingLevel ?? defaults?.thinkingLevel ?? 'high',
  );
  const modelConfig = resolveProviderModelConfig(
    executionHarness ?? providerType ?? 'claude',
    {
      thinkingLevel,
      modelConfig: {
        ...modelConfigInput,
        thinkingLevel: persistedModelConfig?.thinkingLevel ?? thinkingLevel,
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
  const sessionApprovalRules = normalizeApprovalRules(pt.sessionApprovalRules);

  return {
    transcript: pt.transcript,
    transcriptLoaded: pt.transcriptLoaded,
    ...(pt.capturedHarness === undefined
      ? {}
      : { capturedHarness: pt.capturedHarness }),
    transcriptWindow: pt.transcriptWindow,
    id: pt.id,
    title: pt.title,
    ...(pt.kind === 'file' ? { kind: pt.kind } : {}),
    ...(filePath === undefined ? {} : { filePath }),
    ...(isFileTabViewMode(pt.fileViewMode)
      ? { fileViewMode: pt.fileViewMode }
      : {}),
    ...(isFileDiffContext(pt.fileDiffContext)
      ? { fileDiffContext: pt.fileDiffContext }
      : {}),
    ...(pt.pinned ? { pinned: true } : {}),
    ...(pt.role === 'primary' ? { role: pt.role } : {}),
    ...(pt.customTitle ? { customTitle: pt.customTitle } : {}),
    ...(pt.automaticTitleState === 'pending' ||
    pt.automaticTitleState === 'closed'
      ? { automaticTitleState: pt.automaticTitleState }
      : {}),
    ...(pt.description ? { description: pt.description } : {}),
    messages,
    ...(persistedMemory ? { memoryByMessageId: persistedMemory } : {}),
    ...(artifactCarry ? { agentArtifactCarryByTurn: artifactCarry } : {}),
    ...(pt.inputDelivery ? { inputDelivery: pt.inputDelivery } : {}),
    ...(pt.terminalPlanDeliveries && {
      terminalPlanDeliveries: pt.terminalPlanDeliveries,
    }),
    status: 'idle',
    error: null,
    createdAt: pt.createdAt,
    queuedMessages: [],
    planMode: pt.planMode ?? false,
    ...(isApprovalMode(pt.approvalMode)
      ? { approvalMode: pt.approvalMode }
      : {}),
    ...(sessionApprovalRules.length ? { sessionApprovalRules } : {}),
    proposalMode: pt.proposalMode ?? 'optional',
    thinkingLevel: modelConfig.thinkingLevel,
    modelConfig,
    fastModeExplicit,
    ...(pt.claudeConnectorAvailability
      ? { claudeConnectorAvailability: pt.claudeConnectorAvailability }
      : {}),
    ...(pt.kind !== 'file' && providerType === 'codex'
      ? { codexFastModeEnabled: modelConfig.fastMode }
      : {}),
    ...retainedCodexSpeedFields(pt.retainedCodexSpeed),
    ...(pt.autoArchive === true ? { autoArchive: true } : {}),
    ...(hydratedModel ? { model: hydratedModel } : {}),
    ...(pt.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(pt.autoRoutedModels ? { autoRoutedModels: pt.autoRoutedModels } : {}),
    ...(pt.lastAcceptedUserMessageId !== undefined
      ? { lastAcceptedUserMessageId: pt.lastAcceptedUserMessageId }
      : {}),
    ...(pt.turnEnds ? { turnEnds: pt.turnEnds } : {}),
    ...(pt.unacceptedTurnEnds
      ? { unacceptedTurnEnds: pt.unacceptedTurnEnds }
      : {}),
    ...(pt.interruptedTurns ? { interruptedTurns: pt.interruptedTurns } : {}),
    ...(pt.modelExplicitlyChosen ? { modelExplicitlyChosen: true } : {}),
    ...(pt.billingExplicitlyChosen ? { billingExplicitlyChosen: true } : {}),
    ...(pt.thinkingLevelExplicit ? { thinkingLevelExplicit: true } : {}),
    ...(hydratedDefaultStampModel
      ? { defaultStampModel: hydratedDefaultStampModel }
      : {}),
    ...(providerType ? { providerType } : {}),
    ...(executionHarness ? { executionHarness } : {}),
    ...(pt.executionHarnessExplicitlyChosen === true
      ? { executionHarnessExplicitlyChosen: true }
      : {}),
    ...(pt.unread === true ? { unread: true } : {}),
    ...(pt.unread === true && pt.unreadMarkedManually === true
      ? { unreadMarkedManually: true }
      : {}),
    ...(pt.markerRevision !== undefined
      ? { markerRevision: pt.markerRevision }
      : {}),
    ...(pt.pendingPlanExit ? { pendingPlanExit: pt.pendingPlanExit } : {}),
    ...(pt.pendingPlanExitRequestId
      ? { pendingPlanExitRequestId: pt.pendingPlanExitRequestId }
      : {}),
    ...(pt.trackedPlanId ? { trackedPlanId: pt.trackedPlanId } : {}),
    ...(pt.trackedPlanImplementation
      ? { trackedPlanImplementation: pt.trackedPlanImplementation }
      : {}),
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
    ...(pt.codexReconstructionSeedId
      ? { codexReconstructionSeedId: pt.codexReconstructionSeedId }
      : {}),
    ...(pt.claudeForkSessionOnNextSend
      ? { claudeForkSessionOnNextSend: true }
      : {}),
    ...(pt.newChatStartedWatcherPending
      ? { newChatStartedWatcherPending: true }
      : {}),
    ...(pt.newChatStartedWatcherFiredAt
      ? { newChatStartedWatcherFiredAt: pt.newChatStartedWatcherFiredAt }
      : {}),
    ...(pt.adhocMigrationSource
      ? { adhocMigrationSource: pt.adhocMigrationSource }
      : {}),
    ...(pt.forkedFrom ? { forkedFrom: pt.forkedFrom } : {}),
    ...(pt.sharedRun ? { sharedRun: pt.sharedRun } : {}),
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
    ...(isExternalProjectProvider(pt.importedFrom)
      ? { importedFrom: pt.importedFrom }
      : {}),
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
    ...(typeof pt.aiCreditsRouted === 'boolean' || aiCreditsRouted
      ? { aiCreditsRouted }
      : {}),
    ...(pt.subscriptionBillingOverride && !pt.aiCreditsRouting?.active
      ? { subscriptionBillingOverride: pt.subscriptionBillingOverride }
      : {}),
    ...(pt.pluginSelections
      ? { pluginSelections: normalizePluginSelections(pt.pluginSelections) }
      : {}),
    ...(pt.disabledGlobalPluginSelections
      ? { disabledGlobalPluginSelections: pt.disabledGlobalPluginSelections }
      : {}),
    ...(pt.inheritedPluginDefaultsVersion !== undefined
      ? { inheritedPluginDefaultsVersion: pt.inheritedPluginDefaultsVersion }
      : {}),
    ...(typeof pt.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: pt.deferredToolsAllowed }
      : {}),
    ...(pt.discovery ? { discovery: pt.discovery } : {}),
    ...(usage ? { usage } : {}),
    ...(pt.agentUsage ? { agentUsage: pt.agentUsage } : {}),
    ...(currentTodos && currentTodos.length > 0 ? { currentTodos } : {}),
    ...(currentTaskTodos && currentTaskTodos.length > 0
      ? { currentTaskTodos }
      : {}),
    ...(pt.turnDiffs ? { turnDiffs: pt.turnDiffs } : {}),
    ...(pt.turnFeedback ? { turnFeedback: pt.turnFeedback } : {}),
    ...(pt.attentionDismissedAt !== undefined
      ? { attentionDismissedAt: pt.attentionDismissedAt }
      : {}),
    ...(pt.selectedRepoId ? { selectedRepoId: pt.selectedRepoId } : {}),
    ...(pt.interfaceMode && isClaudeTerminalEligibleChatTab(pt)
      ? { interfaceMode: pt.interfaceMode }
      : {}),
    ...(pt.claudeTerminal ? { claudeTerminal: pt.claudeTerminal } : {}),
  };
}

export function applyQueuedHookPlaceholderTabSettings(
  nextTab: ChatTab,
  placeholderTab?: ChatTab,
): ChatTab {
  if (placeholderTab?.queuedHookPlaceholder !== true) {
    return nextTab;
  }

  return {
    ...nextTab,
    planMode: placeholderTab.planMode,
    thinkingLevel: placeholderTab.thinkingLevel,
    modelConfig: placeholderTab.modelConfig,
    fastModeExplicit: placeholderTab.fastModeExplicit,
    proposalMode: placeholderTab.proposalMode,
    codexFastModeEnabled: placeholderTab.codexFastModeEnabled,
    ...(placeholderTab.model ? { model: placeholderTab.model } : {}),
    ...(placeholderTab.providerType
      ? { providerType: placeholderTab.providerType }
      : {}),
    ...(placeholderTab.pluginSelections
      ? { pluginSelections: placeholderTab.pluginSelections }
      : {}),
    ...(placeholderTab.selectedRepoId
      ? { selectedRepoId: placeholderTab.selectedRepoId }
      : {}),
  };
}

export function keepUnsentAttachments(
  nextTab: ChatTab,
  shownTab?: ChatTab,
): ChatTab {
  return shownTab?.pendingAttachments?.length
    ? { ...nextTab, pendingAttachments: shownTab.pendingAttachments }
    : nextTab;
}

export function splitFilePathSegments(filePath: string): string[] {
  const windowsPath =
    /^[a-z]:[\\/]/i.test(filePath) ||
    filePath.startsWith('\\\\') ||
    filePath.startsWith('//');
  return filePath
    .split(windowsPath ? /[\\/]+/ : /\/+/)
    .filter((segment) => segment.length > 0);
}

export function getFilePathSuffix(
  filePath: string,
  segmentCount: number,
): string {
  const segments = splitFilePathSegments(filePath);
  return segments.slice(-segmentCount).join('/');
}

export function buildFileTabTitle(
  filePath: string,
  allFilePaths: readonly string[],
): string {
  const segments = splitFilePathSegments(filePath);
  if (segments.length === 0) {
    return filePath;
  }

  for (
    let segmentCount = 1;
    segmentCount <= segments.length;
    segmentCount += 1
  ) {
    const suffix = getFilePathSuffix(filePath, segmentCount);
    const duplicateCount = allFilePaths.filter(
      (candidatePath) =>
        getFilePathSuffix(candidatePath, segmentCount) === suffix,
    ).length;
    if (duplicateCount === 1) {
      return suffix;
    }
  }

  return filePath;
}

export function relabelFileTabs(tabs: readonly ChatTab[]): ChatTab[] {
  const filePaths = tabs.flatMap((tab) =>
    tab.kind === 'file' && tab.filePath ? [tab.filePath] : [],
  );

  return tabs.map((tab) => {
    if (tab.kind !== 'file' || !tab.filePath) {
      return tab;
    }

    const title = buildFileTabTitle(tab.filePath, filePaths);
    const description = tab.filePath;
    if (tab.title === title && tab.description === description) {
      return tab;
    }

    return {
      ...tab,
      title,
      description,
    };
  });
}

export function fromPersistedTabs(
  file: ChatTabsFile,
  defaultPluginSelections?: ChatTabPluginSelections,
  defaultModel?: ChatModel,
  defaultThinking?: ThinkingLevel,
  defaultChatInterfaceMode?: ChatInterfaceMode,
  defaultModelConfig?: AgentModelConfig,
  defaultDeferredToolsAllowed = true,
  defaultBillingSeed?: ChatBillingFramework,
  defaultProviderType?: AgentProviderType,
  materializeEmpty = true,
  newTabPluginDefaultsStamp: { inheritedPluginDefaultsVersion?: number } = {},
): WorktreeChatState {
  if (file.tabs.length === 0) {
    if (!materializeEmpty) {
      return { tabs: [], activeTabId: '' };
    }
    return emptyWorktreeChat({
      pluginSelections: defaultPluginSelections,
      model: defaultModel,
      thinkingLevel: defaultThinking,
      defaultChatInterfaceMode,
      modelConfig: defaultModelConfig,
      deferredToolsAllowed: defaultDeferredToolsAllowed,
      billingSeed: defaultBillingSeed,
      providerTypeHint: defaultProviderType,
      ...newTabPluginDefaultsStamp,
    });
  }

  const tabs = relabelFileTabs(
    file.tabs.map((tab) =>
      fromPersistedTab(tab, {
        modelConfig: defaultModelConfig,
        thinkingLevel: defaultThinking,
      }),
    ),
  );

  const activeTabId =
    tabs.find((t) => t.id === file.activeTabId)?.id ?? tabs[0].id;

  const activeChatProvider = resolveTabProviderType(
    tabs.find((tab) => tab.id === activeTabId),
  );
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const editableTabs = tabs.filter(
    (tab) => tab.kind !== 'file' && !tab.readOnly,
  );
  const lastActiveEditableChatId =
    activeTab && activeTab.kind !== 'file' && !activeTab.readOnly
      ? activeTab.id
      : editableTabs.some((tab) => tab.id === file.lastActiveEditableChatId)
        ? file.lastActiveEditableChatId
        : editableTabs.length === 1
          ? editableTabs[0]?.id
          : undefined;
  const lastActiveChatProvider =
    activeChatProvider ?? file.lastActiveChatProvider;

  return {
    tabs,
    activeTabId,
    ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
    ...(lastActiveChatProvider ? { lastActiveChatProvider } : {}),
  };
}
