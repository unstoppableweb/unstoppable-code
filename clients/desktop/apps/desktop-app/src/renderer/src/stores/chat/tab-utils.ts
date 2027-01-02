import { noteChatCreatedInSession } from './created-in-session';
import type { StateCreator } from 'zustand';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
  type ChatBannerTarget,
} from '../aiCreditsBannerStore';
import type { ChatState } from './state';
import type { ChatCommandDisposition } from './revisioned-commands';
import { chatStoreApi } from './store-ref';
import {
  getProviderForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type AgentProviderType,
  type AiCreditsRoutingState,
  type ChatBillingFramework,
  type ChatInterfaceMode,
  type ChatModel,
  type ChatTabPluginSelections,
  isTerminalBackedInterfaceMode,
  type ModelHarness,
  type PluginSelectionTombstones,
  type SidebarItem,
  STANDALONE_CHAT_PROJECT_ID,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { useProjectsStore } from '../projectsStore';
import { nextTabId } from './ids';
import { sanitizePluginSelectionsWithCachedSupport } from './plugin-provider-support';
import type { WorktreeChatState } from './types';
import {
  CHAT_UNIT_LABEL,
  getModelCatalogProviderLabel,
} from '@canopy/protocol';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { normalizeAgentArtifactCarryByTurn } from '@canopy/desktop-shared/lib/agent-artifacts';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  PERSONAL_CONNECTOR_SCOPE,
  connectorScopeForOwnership,
  type ConnectorScope,
} from '@canopy/desktop-shared/lib/connector-scope';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { isClaudeTerminalEligibleChatTab } from '@/lib/chat-provider';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import { draftHasContent } from '@/lib/chat-draft-content';
import {
  usageLimitNoticeEnds,
  type UsageLimitNoticeEnd,
  type UsageLimitNoticeIdentity,
} from '@/lib/usageLimitResumePlan';
import { codexSpeedFields, retainedCodexSpeedFields } from './codex-speed';
import { readPromptStash } from '@/lib/promptStashStorage';
import type {
  ChatMessage,
  ChatTab,
  QueuedChatDispatchOptions,
  QueuedChatMessage,
  SendMessageDispatchOptions,
} from './types';

export function isTabAiCreditsRouted(
  tab: Pick<ChatTab, 'aiCreditsRouted' | 'aiCreditsRouting' | 'model'>,
): boolean {
  return (
    tab.aiCreditsRouted ??
    (tab.aiCreditsRouting?.active === true ||
      (tab.model !== undefined && isGatewayOnlyModel(tab.model)))
  );
}

export const WATCHER_TERMINAL_ONLY_MESSAGE =
  'This window delivers watcher messages only to terminal chats.';

export function isClaudeTerminalBackedChatTab(
  tab: Pick<ChatTab, 'interfaceMode' | 'model' | 'providerType'>,
): boolean {
  return (
    isClaudeTerminalEligibleChatTab(tab) &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

export function isEditableChatTab(tab: ChatTab | undefined): tab is ChatTab {
  return tab !== undefined && tab.kind !== 'file' && !tab.readOnly;
}

export function buildClosedTabsState(
  current: WorktreeChatState,
  tabs: ChatTab[],
  activeTabId: string,
): WorktreeChatState {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const rememberedTab = tabs.find(
    (tab) => tab.id === current.lastActiveEditableChatId,
  );
  const fallbackTab = [...tabs].reverse().find(isEditableChatTab);
  const lastActiveEditableChatId = isEditableChatTab(activeTab)
    ? activeTab.id
    : isEditableChatTab(rememberedTab)
      ? rememberedTab.id
      : fallbackTab?.id;

  return {
    tabs,
    activeTabId,
    ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
    ...(current.lastActiveChatProvider
      ? { lastActiveChatProvider: current.lastActiveChatProvider }
      : {}),
  };
}

export function createForkTabTitle(source: ChatTab): string {
  const generatedDescription =
    source.customTitle?.trim() || source.description?.trim();
  const fallbackTitle = source.title.trim() || CHAT_UNIT_LABEL;
  const forkLabel = generatedDescription || fallbackTitle;
  return forkLabel.startsWith('Fork: ') ? forkLabel : `Fork: ${forkLabel}`;
}

export function createContinuedTabTitle(
  source: ChatTab,
  targetProviderLabel: string,
): string {
  const generatedDescription =
    source.customTitle?.trim() || source.description?.trim();
  const fallbackTitle = source.title.trim() || CHAT_UNIT_LABEL;
  const currentProviderPrefix =
    source.forkedFrom?.continuedFromProvider && source.providerType
      ? `${getModelCatalogProviderLabel(source.providerType)}: `
      : undefined;
  const label =
    generatedDescription ||
    (currentProviderPrefix && fallbackTitle.startsWith(currentProviderPrefix)
      ? fallbackTitle.slice(currentProviderPrefix.length).trim() ||
        CHAT_UNIT_LABEL
      : fallbackTitle);
  const prefix = `${targetProviderLabel}: `;
  return label.startsWith(prefix) ? label : `${prefix}${label}`;
}

export function resetPersistentForModelChange(
  source: ChatTab,
  model: ChatModel | undefined,
  provider: AgentProviderType,
  fallback?: ThinkingLevel,
):
  | Pick<ChatTab, 'thinkingLevel' | 'modelConfig' | 'codexFastModeEnabled'>
  | undefined {
  if (
    (source.modelConfig?.thinkingLevel ?? source.thinkingLevel) !==
      'persistent' ||
    (model === source.model && provider === 'codex')
  )
    return undefined;
  const modelConfig = resolveProviderModelConfig(
    provider,
    {
      modelConfig: {
        ...source.modelConfig,
        thinkingLevel:
          fallback && fallback !== 'persistent' ? fallback : 'high',
      },
    },
    undefined,
  );
  return {
    modelConfig,
    thinkingLevel: modelConfig.thinkingLevel,
    codexFastModeEnabled: modelConfig.fastMode,
  };
}

export function createBranchTabTitle(source: ChatTab): string {
  const generatedDescription =
    source.customTitle?.trim() || source.description?.trim();
  const fallbackTitle = source.title.trim() || CHAT_UNIT_LABEL;
  const branchLabel = generatedDescription || fallbackTitle;
  return branchLabel.startsWith('Fork: ')
    ? branchLabel.slice('Fork: '.length).trim() || CHAT_UNIT_LABEL
    : branchLabel;
}

export interface ForkTranscriptSelection {
  messagesToClone: ChatMessage[];
  truncated: boolean;
  activeSnapshot: boolean;
}

export interface ChatTabTranscriptClone {
  messages: ChatMessage[];
  agentArtifactCarryByTurn?: ChatTab['agentArtifactCarryByTurn'];
  discovery?: ChatTab['discovery'];
  pluginSelections?: ChatTab['pluginSelections'];
  usage?: ChatTab['usage'];
  agentUsage?: ChatTab['agentUsage'];
  turnDiffs?: ChatTab['turnDiffs'];
}

export function cloneChatTabTranscript(
  source: ChatTab,
  messagesToClone: readonly ChatMessage[],
): ChatTabTranscriptClone {
  const messages: ChatMessage[] = structuredClone([...messagesToClone]);
  const usage = source.usage ? structuredClone(source.usage) : undefined;
  if (usage && messagesToClone.length < source.messages.length) {
    delete usage.cursorReportedUsage;
    if (usage.reportedTurnUsage !== undefined) usage.reportedTurnUsage = null;
    if (usage.opencodeReportedUsage) {
      delete usage.opencodeReportedUsage;
      usage.contextTokens = 0;
      usage.contextWindow = 0;
    }
  }
  const artifactCarry = normalizeAgentArtifactCarryByTurn(
    source.agentArtifactCarryByTurn,
    new Set(
      messages
        .filter((message) => message.role === 'user')
        .map((message) => message.id),
    ),
  );

  return {
    messages,
    ...(artifactCarry ? { agentArtifactCarryByTurn: artifactCarry } : {}),
    ...(source.discovery
      ? { discovery: structuredClone(source.discovery) }
      : {}),
    ...(source.pluginSelections
      ? { pluginSelections: structuredClone(source.pluginSelections) }
      : {}),
    ...(usage ? { usage } : {}),
    ...(source.agentUsage
      ? { agentUsage: structuredClone(source.agentUsage) }
      : {}),
    ...(source.turnDiffs
      ? { turnDiffs: structuredClone(source.turnDiffs) }
      : {}),
  };
}

export function selectMessagesForForkOrBranch(
  source: ChatTab,
  options?: {
    forkAfterUserMessageId?: string;
    includeActiveTurn?: boolean;
  },
): ForkTranscriptSelection | null {
  const forkAfterUserMessageId = options?.forkAfterUserMessageId;
  const includeActiveTurn = options?.includeActiveTurn === true;
  if (forkAfterUserMessageId === undefined) {
    return source.status === 'streaming' && !includeActiveTurn
      ? null
      : {
          messagesToClone: source.messages,
          truncated: false,
          activeSnapshot: source.status === 'streaming',
        };
  }

  const userIdx = source.messages.findIndex(
    (m) => m.id === forkAfterUserMessageId,
  );
  if (userIdx < 0) return null;

  const promptIds = new Set(
    source.messages.filter(isUserTurnBoundary).map((message) => message.id),
  );
  for (let i = userIdx + 1; i < source.messages.length; i++) {
    const message = source.messages[i];
    const block = message.blocks[0];
    const startsAutonomousReply =
      block?.type === 'turn_timer' &&
      block.turnId !== undefined &&
      block.spawnedBy !== undefined &&
      (block.userMessageId === undefined ||
        !promptIds.has(block.userMessageId) ||
        block.spawnedBy.toolsLoaded === true);
    if (isUserTurnBoundary(message) || startsAutonomousReply) {
      return {
        messagesToClone: source.messages.slice(0, i),
        truncated: true,
        activeSnapshot: false,
      };
    }
  }

  return source.status === 'streaming'
    ? null
    : {
        messagesToClone: source.messages,
        truncated: false,
        activeSnapshot: false,
      };
}

export function shouldGenerateTitleFromFirstMessage(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === '' || normalized === 'new chat';
}

export function firstMessageTitlePatch(
  tab: Pick<ChatTab, 'title' | 'automaticTitleState'>,
  text: string,
): Pick<ChatTab, 'title' | 'automaticTitleState'> | null {
  if (!shouldGenerateTitleFromFirstMessage(tab.title) || !text.trim()) {
    return null;
  }
  return {
    title: text.slice(0, 40) + (text.length > 40 ? '...' : ''),
    automaticTitleState:
      tab.automaticTitleState === 'closed' ? 'closed' : 'pending',
  };
}

export function chatTabHasConversationContent(
  tab: ChatTab | undefined,
): boolean {
  if (!tab || tab.kind === 'file') return false;
  return (
    (tab.transcript?.messageCount ??
      tab.transcript?.committedMessageCount ??
      tab.messages.length) > 0 || tab.queuedMessages.length > 0
  );
}

export function usesStampedChatDefault(tab: ChatTab): boolean {
  return (
    tab.modelExplicitlyChosen !== true &&
    tab.billingExplicitlyChosen !== true &&
    tab.interfaceMode !== 'claude-code' &&
    (tab.model === undefined || tab.model === tab.defaultStampModel)
  );
}

export type UnsentChatDraftState = Pick<
  ChatState,
  'tabDrafts' | 'composerTextPresent' | 'worktreeChats'
>;

export function hasUnsentChatDraft(state: UnsentChatDraftState): boolean {
  return (
    Object.keys(state.composerTextPresent).length > 0 ||
    Object.values(state.tabDrafts).some(draftHasContent) ||
    Object.values(state.worktreeChats).some((chats) =>
      chats.tabs.some((tab) => (tab.pendingAttachments?.length ?? 0) > 0),
    )
  );
}

export type PristineChatTabComposerState = Pick<
  ChatState,
  'tabDrafts' | 'composerTextPresent' | 'pendingEditorSelections'
>;

export function isPristineChatTab(
  tab: ChatTab | undefined,
  composer: PristineChatTabComposerState,
): tab is ChatTab {
  if (!tab || tab.kind === 'file') return false;
  if (tab.status !== 'idle' || chatTabHasConversationContent(tab)) {
    return false;
  }
  if (tab.pendingPlanExit !== undefined) return false;
  if ((tab.pendingAttachments?.length ?? 0) > 0) return false;
  if (tab.pendingRevertAttachmentPath !== undefined) return false;
  if (tab.scheduledSendDraft !== undefined) return false;
  if (composer.composerTextPresent[tab.id] === true) return false;
  const draft = composer.tabDrafts[tab.id];
  if (draft !== undefined && draftHasContent(draft)) return false;
  if (readPromptStash(tab.id).length > 0) return false;
  return (composer.pendingEditorSelections[tab.id]?.length ?? 0) === 0;
}

export type QueuedHookPlaceholderTab = Pick<
  ChatTab,
  'kind' | 'queuedHookPlaceholder' | 'queuedMessages'
> &
  (
    | { readonly messages: readonly unknown[] }
    | { readonly hasMessages: boolean }
  );

function tabHasMessages(tab: QueuedHookPlaceholderTab): boolean {
  return 'messages' in tab ? tab.messages.length > 0 : tab.hasMessages;
}

export function getOnlyQueuedHookPlaceholderQueueId(
  tab: QueuedHookPlaceholderTab | undefined,
): string | null {
  if (
    !tab ||
    tab.kind === 'file' ||
    tab.queuedHookPlaceholder !== true ||
    tabHasMessages(tab) ||
    tab.queuedMessages.length !== 1
  ) {
    return null;
  }

  return tab.queuedMessages[0]?.queuedHookQueueId ?? null;
}

export interface FilePathRewrite {
  fromRoot: string;
  toRoot: string;
}

export function rewriteFilePathForAdhocMigration(
  filePath: string,
  rewrites: readonly FilePathRewrite[],
): string | null {
  for (const rewrite of rewrites) {
    const { fromRoot, toRoot } = rewrite;
    if (!fromRoot) continue;
    if (filePath === fromRoot) {
      return toRoot;
    }
    if (
      filePath.startsWith(fromRoot) &&
      (filePath[fromRoot.length] === '/' || filePath[fromRoot.length] === '\\')
    ) {
      return `${toRoot}${filePath.slice(fromRoot.length)}`;
    }
  }
  return null;
}

export function appendQueuedMessageToTab(
  tab: ChatTab,
  message: QueuedChatMessage,
  executionHarness?: ModelHarness,
  preservePendingAttachments = false,
): ChatTab {
  return {
    ...tab,
    queuedMessages: [...tab.queuedMessages, message],
    pendingAttachments: preservePendingAttachments
      ? tab.pendingAttachments
      : undefined,
    ...(tab.executionHarness === undefined && executionHarness
      ? { executionHarness }
      : {}),
  };
}

export function clearUsageLimitBannerForNewUserMessage(
  tab: ChatTab,
  preserveCreditWarning = false,
): ChatTab {
  if (
    tab.llmProviderUsageLimitBanner === undefined &&
    tab.dismissedLlmProviderUsageLimitBannerKey === undefined &&
    (preserveCreditWarning || tab.aiCreditsNoBillingSource === undefined)
  ) {
    return tab;
  }

  const nextTab: ChatTab = { ...tab };
  delete nextTab.llmProviderUsageLimitBanner;
  delete nextTab.dismissedLlmProviderUsageLimitBannerKey;
  if (!preserveCreditWarning) delete nextTab.aiCreditsNoBillingSource;
  return nextTab;
}

function clearNoBillingSourceForNewUserMessage(
  tab: ChatTab,
  preserveCreditWarning: boolean,
): ChatTab {
  if (preserveCreditWarning || tab.aiCreditsNoBillingSource === undefined) {
    return tab;
  }
  const nextTab: ChatTab = { ...tab };
  delete nextTab.aiCreditsNoBillingSource;
  return nextTab;
}

export function toQueuedDispatchOptions(
  options?: SendMessageDispatchOptions,
  includeDispatchAcceptance = true,
): QueuedChatDispatchOptions | undefined {
  if (!options) return undefined;
  const queuedOptions: QueuedChatDispatchOptions = {
    ...(options.localAccountEpoch !== undefined &&
    !options.acceptedInputId &&
    !options.agentSent &&
    !options.watcherFired &&
    (options.initiationSource ?? 'user') === 'user'
      ? {
          localAccountEpoch: options.localAccountEpoch,
          ...(options.personalPrompt
            ? {
                personalPrompt: true as const,
                userMessageId: options.userMessageId,
              }
            : {}),
          ...(options.textKeptByCaller
            ? { textKeptByCaller: true as const }
            : {}),
        }
      : {}),
    ...(options.assistantMode ? { assistantMode: options.assistantMode } : {}),
    ...(options.pressedBilling
      ? { pressedBilling: options.pressedBilling }
      : {}),
    ...(options.hiddenContext ? { hiddenContext: options.hiddenContext } : {}),
    ...(options.activePlan ? { activePlan: options.activePlan } : {}),
    ...(options.contextProjectId
      ? { contextProjectId: options.contextProjectId }
      : {}),
    ...(options.appAdvisorContext
      ? { appAdvisorContext: options.appAdvisorContext }
      : {}),
    ...(options.initiationSource
      ? { initiationSource: options.initiationSource }
      : {}),
    ...(options.routedBotModeOrigins
      ? { routedBotModeOrigins: options.routedBotModeOrigins }
      : {}),
    ...(options.writtenByPerson ? { writtenByPerson: true as const } : {}),
    ...(options.automationName
      ? { automationName: options.automationName }
      : {}),
    ...(options.watcherFired ? { watcherFired: options.watcherFired } : {}),
    ...(options.watcherDeliveryId
      ? { watcherDeliveryId: options.watcherDeliveryId }
      : {}),
    ...(options.acceptedInputId
      ? {
          acceptedInputId: options.acceptedInputId,
          userMessageId: options.acceptedInputId,
        }
      : {}),
    ...(options.agentSent ? { agentSent: options.agentSent } : {}),
    ...(includeDispatchAcceptance && options.onDispatchAccepted
      ? { onDispatchAccepted: options.onDispatchAccepted }
      : {}),
    ...(includeDispatchAcceptance && options.onDispatchRejected
      ? { onDispatchRejected: options.onDispatchRejected }
      : {}),
  };
  return Object.keys(queuedOptions).length > 0 ? queuedOptions : undefined;
}

export function billingSeedFields(
  billingSeed?: ChatBillingFramework,
):
  | Pick<ChatTab, 'aiCreditsRouting'>
  | Pick<ChatTab, 'subscriptionBillingOverride'>
  | Record<string, never> {
  if (billingSeed === 'ai-credits') {
    const aiCreditsRouting: AiCreditsRoutingState = {
      active: true,
      scope: 'persistent',
      activatedAt: Date.now(),
    };
    return { aiCreditsRouting };
  }
  if (billingSeed === 'subscription') {
    return { subscriptionBillingOverride: true };
  }
  return {};
}

export interface CreateEmptyTabOptions {
  pluginSelections?: ChatTabPluginSelections;
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
  defaultChatInterfaceMode?: ChatInterfaceMode;
  modelConfig?: AgentModelConfig;
  fastModeExplicit?: boolean;
  deferredToolsAllowed?: boolean;
  billingSeed?: ChatBillingFramework;
  providerTypeHint?: AgentProviderType;
  modelExplicitlyChosen?: boolean;
  defaultStampModel?: ChatModel;
  inheritedPluginDefaultsVersion?: number;
}

export function createEmptyTab(options: CreateEmptyTabOptions = {}): ChatTab {
  const {
    pluginSelections,
    model,
    thinkingLevel,
    defaultChatInterfaceMode,
    modelConfig,
    fastModeExplicit = readCodexSpeedRecord(modelConfig) !== undefined,
    deferredToolsAllowed = true,
    billingSeed,
    providerTypeHint,
    modelExplicitlyChosen = false,
    defaultStampModel,
    inheritedPluginDefaultsVersion,
  } = options;
  const id = nextTabId();
  noteChatCreatedInSession(id);
  const providerType = model
    ? (getProviderForModel(model) ?? providerTypeHint)
    : providerTypeHint;
  const interfaceMode =
    defaultChatInterfaceMode &&
    defaultChatInterfaceMode !== 'canopy' &&
    isClaudeTerminalEligibleChatTab({ model, providerType })
      ? defaultChatInterfaceMode
      : undefined;
  const resolvedModelConfig = providerType
    ? resolveProviderModelConfig(
        providerType,
        { thinkingLevel, modelConfig },
        undefined,
      )
    : {
        thinkingLevel: modelConfig?.thinkingLevel ?? thinkingLevel ?? 'high',
        ...codexSpeedFields(DEFAULT_CODEX_SPEED),
      };
  const effectivePluginSelections = sanitizePluginSelectionsWithCachedSupport(
    pluginSelections,
    providerType,
  );
  return {
    id,
    title: `New ${CHAT_UNIT_LABEL}`,
    messages: [],
    status: 'idle',
    error: null,
    createdAt: new Date().toISOString(),
    datedHere: true,
    newChatStartedWatcherPending: true,
    queuedMessages: [],
    planMode: false,
    proposalMode: 'optional',
    thinkingLevel: resolvedModelConfig.thinkingLevel,
    modelConfig: resolvedModelConfig,
    fastModeExplicit,
    deferredToolsAllowed,
    ...(model ? { model, providerType } : {}),
    ...(defaultStampModel ? { defaultStampModel } : {}),
    ...(modelExplicitlyChosen ? { modelExplicitlyChosen: true } : {}),
    ...(providerType === 'codex'
      ? { codexFastModeEnabled: resolvedModelConfig.fastMode }
      : {}),
    ...(effectivePluginSelections
      ? { pluginSelections: effectivePluginSelections }
      : {}),
    ...(inheritedPluginDefaultsVersion !== undefined
      ? { inheritedPluginDefaultsVersion }
      : {}),
    ...(interfaceMode ? { interfaceMode } : {}),
    ...(providerType === 'cursor' ||
    providerType === 'copilot' ||
    providerType === 'antigravity' ||
    providerType === 'opencode'
      ? {}
      : billingSeedFields(billingSeed)),
  };
}

export function resolveTabProviderType(
  tab: ChatTab | undefined,
): AgentProviderType | undefined {
  if (!tab || tab.kind === 'file') return undefined;
  return (
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined)
  );
}

export type EmptyWorktreeChatOptions = Omit<
  CreateEmptyTabOptions,
  'fastModeExplicit'
>;

export function emptyWorktreeChat(
  options: EmptyWorktreeChatOptions = {},
): WorktreeChatState {
  const tab = createEmptyTab({
    ...options,
    defaultStampModel: options.defaultStampModel ?? options.model,
    fastModeExplicit: readCodexSpeedRecord(options.modelConfig) !== undefined,
  });
  const lastActiveChatProvider = resolveTabProviderType(tab);
  return {
    tabs: [tab],
    activeTabId: tab.id,
    lastActiveEditableChatId: tab.id,
    ...(lastActiveChatProvider ? { lastActiveChatProvider } : {}),
  };
}

function projectPluginDefaultsFor(
  projectId: string,
  worktreeId: string,
  worktreeDefaultPlugins: Record<string, ChatTabPluginSelections>,
): ChatTabPluginSelections | undefined {
  const override = worktreeDefaultPlugins[`${projectId}/${worktreeId}`];
  if (override) return override;

  const projects = useProjectsStore.getState().projects;
  const project = projects.find((p) => p.id === projectId);
  return project?.defaultPluginSelections;
}

export function getDefaultPlugins(
  projectId: string,
  worktreeId: string,
  worktreeDefaultPlugins: Record<string, ChatTabPluginSelections>,
): ChatTabPluginSelections | undefined {
  if (chatSurfaceUsesGlobalPluginDefaults(projectId)) return undefined;
  return projectPluginDefaultsFor(
    projectId,
    worktreeId,
    worktreeDefaultPlugins,
  );
}

export function getProjectPluginDefaults(
  projectId: string,
  worktreeId: string,
  worktreeDefaultPlugins: Record<string, ChatTabPluginSelections>,
): ChatTabPluginSelections | undefined {
  if (!chatSurfaceUsesGlobalPluginDefaults(projectId)) return undefined;
  return projectPluginDefaultsFor(
    projectId,
    worktreeId,
    worktreeDefaultPlugins,
  );
}

export function getProjectPluginTombstones(
  projectId: string,
): PluginSelectionTombstones | undefined {
  if (!chatSurfaceUsesGlobalPluginDefaults(projectId)) return undefined;
  return useProjectsStore
    .getState()
    .projects.find((project) => project.id === projectId)
    ?.disabledGlobalPluginSelections;
}

export function connectorScopeWorkspaceId(
  projectId: string,
  worktreeId: string,
): string | undefined {
  if (!chatSurfaceUsesGlobalPluginDefaults(projectId)) return undefined;
  return projectId === STANDALONE_CHAT_PROJECT_ID ? worktreeId : projectId;
}

export function connectorScopeForOwner(
  owner: SidebarItem['owner'] | undefined,
): ConnectorScope {
  return connectorScopeForOwnership({
    authority: 'ok',
    ...(owner ? { owner } : {}),
  });
}

export function getProjectConnectorScope(
  projectId: string,
  worktreeId: string,
): ConnectorScope {
  const workspaceId = connectorScopeWorkspaceId(projectId, worktreeId);
  if (workspaceId === undefined) return PERSONAL_CONNECTOR_SCOPE;
  return connectorScopeForOwner(
    useProjectsStore
      .getState()
      .projects.find((project) => project.id === workspaceId)?.owner,
  );
}

export function inheritedPluginDefaultsCarry(
  source: Pick<
    ChatTab,
    'disabledGlobalPluginSelections' | 'inheritedPluginDefaultsVersion'
  >,
): Pick<
  ChatTab,
  'disabledGlobalPluginSelections' | 'inheritedPluginDefaultsVersion'
> {
  return {
    ...(source.disabledGlobalPluginSelections
      ? {
          disabledGlobalPluginSelections: structuredClone(
            source.disabledGlobalPluginSelections,
          ),
        }
      : {}),
    ...(source.inheritedPluginDefaultsVersion !== undefined
      ? {
          inheritedPluginDefaultsVersion: source.inheritedPluginDefaultsVersion,
        }
      : {}),
  };
}

export interface ChatTabClonePolicy {
  titleOverride?: string;
  selectedRepoId?: string;
  adhocMigrationSource?: {
    projectId: string;
    worktreeId: string;
    tabId: string;
  };
}

export function cloneChatTabForWorktree(
  source: ChatTab,
  policy: ChatTabClonePolicy = {},
): ChatTab {
  const clonedMessages: ChatMessage[] = structuredClone(source.messages);
  const clonedDiscovery = source.discovery
    ? structuredClone(source.discovery)
    : undefined;
  const clonedPluginSelections = source.pluginSelections
    ? structuredClone(source.pluginSelections)
    : undefined;
  const clonedUsage = source.usage ? structuredClone(source.usage) : undefined;
  const clonedAgentUsage = source.agentUsage
    ? structuredClone(source.agentUsage)
    : undefined;
  const clonedTurnDiffs = source.turnDiffs
    ? structuredClone(source.turnDiffs)
    : undefined;
  const clonedPendingPlanExit = source.pendingPlanExit
    ? structuredClone(source.pendingPlanExit)
    : undefined;
  const clonedArtifactCarry = normalizeAgentArtifactCarryByTurn(
    source.agentArtifactCarryByTurn,
    new Set(
      clonedMessages
        .filter((message) => message.role === 'user')
        .map((message) => message.id),
    ),
  );

  const sourceProviderType = resolveTabProviderType(source) ?? 'claude';
  const carriedSdkSessionId =
    sourceProviderType === 'claude' ? source.sdkSessionId : undefined;

  const title = policy.titleOverride ?? source.title;
  const selectedRepoId = policy.selectedRepoId;

  return {
    id: nextTabId(),
    title,
    messages: clonedMessages,
    status: 'idle',
    error: null,
    createdAt: new Date().toISOString(),
    datedHere: true,
    queuedMessages: [],
    planMode: source.planMode,
    proposalMode: source.proposalMode,
    thinkingLevel: source.thinkingLevel,
    modelConfig: source.modelConfig,
    fastModeExplicit: source.fastModeExplicit,
    ...(sourceProviderType === 'codex'
      ? { codexFastModeEnabled: Boolean(source.codexFastModeEnabled) }
      : {}),
    ...retainedCodexSpeedFields(source.retainedCodexSpeed),
    ...(source.description ? { description: source.description } : {}),
    ...(source.model ? { model: source.model } : {}),
    providerType: sourceProviderType,
    ...(source.executionHarness
      ? { executionHarness: source.executionHarness }
      : {}),
    ...(carriedSdkSessionId ? { sdkSessionId: carriedSdkSessionId } : {}),
    ...(carriedSdkSessionId && source.globalInstructionsSnapshot !== undefined
      ? { globalInstructionsSnapshot: source.globalInstructionsSnapshot }
      : {}),
    ...(carriedSdkSessionId ? { claudeForkSessionOnNextSend: true } : {}),
    ...(policy.adhocMigrationSource
      ? { adhocMigrationSource: policy.adhocMigrationSource }
      : {}),
    ...(clonedPluginSelections
      ? { pluginSelections: clonedPluginSelections }
      : {}),
    ...inheritedPluginDefaultsCarry(source),
    ...(clonedDiscovery ? { discovery: clonedDiscovery } : {}),
    ...(clonedUsage ? { usage: clonedUsage } : {}),
    ...(clonedAgentUsage ? { agentUsage: clonedAgentUsage } : {}),
    ...(clonedTurnDiffs ? { turnDiffs: clonedTurnDiffs } : {}),
    ...(clonedPendingPlanExit
      ? { pendingPlanExit: clonedPendingPlanExit }
      : {}),
    ...(clonedArtifactCarry
      ? { agentArtifactCarryByTurn: clonedArtifactCarry }
      : {}),
    ...(source.trackedPlanId ? { trackedPlanId: source.trackedPlanId } : {}),
    ...(source.trackedPlanSource
      ? { trackedPlanSource: source.trackedPlanSource }
      : {}),
    ...(source.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: source.trackedPlanReviewStatus }
      : {}),
    ...(source.hasOutstandingProposal !== undefined
      ? { hasOutstandingProposal: source.hasOutstandingProposal }
      : {}),
    ...(source.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: source.latestRevisionNumber }
      : {}),
    ...(selectedRepoId ? { selectedRepoId } : {}),
  };
}

type ShownFileFields = Pick<
  ChatTab,
  'title' | 'filePath' | 'description' | 'fileViewMode' | 'fileDiffContext'
>;

const shownFileOf = (tab: ShownFileFields): ShownFileFields => ({
  title: tab.title,
  filePath: tab.filePath,
  description: tab.description,
  fileViewMode: tab.fileViewMode,
  fileDiffContext: tab.fileDiffContext,
});

interface PendingFilePick {
  filePath: string;
  unread: boolean;
  baseline: { saved: ShownFileFields; savedBy: number };
}
const pendingFilePicks = new Map<number, PendingFilePick>();
let filePickSequence = 0;

export function beginFilePick(
  tab: ChatTab,
  picked: ShownFileFields & { filePath: string },
): {
  id: number;
  settle: (
    disposition: ChatCommandDisposition,
    sent: boolean,
  ) => ShownFileFields | undefined;
} {
  const id = ++filePickSequence;
  const earlier =
    tab.pendingFilePick === undefined
      ? undefined
      : pendingFilePicks.get(tab.pendingFilePick);
  const baseline =
    earlier && earlier.filePath === tab.filePath
      ? earlier.baseline
      : { saved: shownFileOf(tab), savedBy: 0 };
  const pick = { filePath: picked.filePath, unread: false, baseline };
  pendingFilePicks.set(id, pick);
  return {
    id,
    settle: (disposition, sent): ShownFileFields | undefined => {
      pendingFilePicks.delete(id);
      const lost = disposition === 'transport_failed';
      const keep = disposition === 'accepted' || (lost && sent && pick.unread);
      if (keep && id > baseline.savedBy) {
        baseline.saved = shownFileOf(picked);
        baseline.savedBy = id;
      }
      return keep || (lost && !sent) ? undefined : baseline.saved;
    },
  };
}

export function markFilePickUnread(id: number): void {
  const pick = pendingFilePicks.get(id);
  if (pick) pick.unread = true;
}

export function saveMovedFilePick(tab: ChatTab): void {
  const id = tab.pendingFilePick;
  if (id === undefined) return;
  const pick = pendingFilePicks.get(id);
  if (!pick || pick.filePath !== tab.filePath) return;
  pick.baseline.saved = shownFileOf(tab);
  pick.baseline.savedBy = id;
}

const acceptedFilePicks = new WeakMap<ChatTab, ChatTab>();

export function recordAcceptedFilePick(
  before: ChatTab,
  published: ChatTab,
): void {
  acceptedFilePicks.set(before, published);
}

export function isAcceptedFilePick(
  before: ChatTab | undefined,
  tab: ChatTab,
): boolean {
  return before !== undefined && acceptedFilePicks.get(before) === tab;
}

export function cloneFileTabForPathRewrite(
  source: ChatTab,
  rewrites: readonly FilePathRewrite[],
): ChatTab | null {
  if (source.kind !== 'file' || !source.filePath) {
    return null;
  }
  const nextPath = rewriteFilePathForAdhocMigration(source.filePath, rewrites);
  if (nextPath === null) {
    return null;
  }
  const clone: ChatTab = {
    ...source,
    id: nextTabId(),
    filePath: nextPath,
    description: nextPath,
    title: nextPath,
    messages: [],
    queuedMessages: [],
    status: 'idle',
    error: null,
  };
  delete clone.pendingFilePick;
  return clone;
}

export function clearUsageLimitBannerForDispatchedUserMessage(
  projectId: string,
  worktreeId: string,
  chatId: string,
  set: Parameters<StateCreator<ChatState>>[0],
  end: UsageLimitNoticeEnd,
): void {
  const key = `${projectId}/${worktreeId}`;
  const bannerTarget = { projectId, worktreeId, chatId };
  const bannerKey = chatBannerKey(bannerTarget);
  const bannerStoreState = useAiCreditsBannerStore.getState();
  const endsNotice = usageLimitNoticeEnds(
    bannerStoreState.usageLimitByChat[bannerKey],
    end,
  );
  if (
    endsNotice &&
    (bannerStoreState.usageLimitByChat[bannerKey] !== undefined ||
      bannerStoreState.dismissedUsageLimitKeyByChat[bannerKey] !== undefined)
  ) {
    bannerStoreState.clearUsageLimitForChat(bannerTarget);
  }
  if (bannerStoreState.noBillingSourceByChat[bannerKey] !== undefined) {
    bannerStoreState.clearNoBillingSourceForChat(bannerTarget);
  }
  set((state) => {
    const currentWc = state.worktreeChats[key];
    if (!currentWc) return state;
    const sync = state.chatStateSync[key];
    const usesCommittedChatState =
      sync !== undefined && sync.phase !== 'hydrating';
    let changed = false;
    const tabs = currentWc.tabs.map((tab) => {
      if (tab.id !== chatId) return tab;
      const saved = tab.llmProviderUsageLimitBanner;
      const endsSavedNotice =
        saved === undefined
          ? endsNotice
          : usageLimitNoticeEnds(
              {
                provider: saved.provider,
                ...(saved.interruptedTurnId === undefined
                  ? {}
                  : { interruptedTurnId: saved.interruptedTurnId }),
              },
              end,
            );
      const nextTab = endsSavedNotice
        ? clearUsageLimitBannerForNewUserMessage(tab, usesCommittedChatState)
        : clearNoBillingSourceForNewUserMessage(tab, usesCommittedChatState);
      if (nextTab !== tab) {
        changed = true;
      }
      return nextTab;
    });
    if (!changed) return state;
    const updated: WorktreeChatState = { ...currentWc, tabs };
    return {
      worktreeChats: { ...state.worktreeChats, [key]: updated },
    };
  });
}

export function clearResumedChatUsageLimitBanner(
  target: ChatBannerTarget,
  answered: UsageLimitNoticeIdentity | undefined,
): void {
  clearUsageLimitBannerForDispatchedUserMessage(
    target.projectId,
    target.worktreeId,
    target.chatId,
    chatStoreApi().setState,
    { kind: 'answered', notice: answered },
  );
}

export function isEmptyFileTab(
  tab: Pick<ChatTab, 'kind' | 'filePath'> | undefined,
): boolean {
  return tab?.kind === 'file' && tab.filePath === '';
}
