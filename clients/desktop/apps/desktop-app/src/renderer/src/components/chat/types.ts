import {
  presentedMessages,
  presentedQueueMessages,
  runningCanonicalTurn,
  withStartingTurnTimer,
} from '@/stores/chat/optimistic-presentation';
import {
  startingTurnUserMessageId,
  isProvisionalFirstSendAdmissionPending,
} from '@/stores/chat/provisional-first-send';
import type { ProvisionalFirstSendFailure } from '@/stores/chat/types';
import {
  getLockedLeftoverHarness,
  getLockedProvider,
  getPickerLockedHarness,
} from '@/lib/chatProviderLock';
import type {
  ChatMessage,
  ChatTab,
  QueuedChatMessage,
} from '@/stores/chatStore';
import type {
  AgentProviderType,
  ApprovalMode,
  ResolvedAgentModelConfig,
  AgentUsage,
  AiCreditsNoBillingSourceState,
  AiCreditsRoutingState,
  ChatInterfaceMode,
  ChatModel,
  ChatTabPluginSelections,
  PluginSelectionTombstones,
  ChatTabUsage,
  ChatRuntimeState,
  LlmProviderUsageLimitBannerState,
  StaleSessionInfo,
  ThinkingLevel,
  TurnDiffData,
  WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import {
  TASK_MGMT_TOOLS,
  type TurnGroup,
  type TurnGroupOrMessage,
  type TurnMessage,
  type TurnSummaryCounts,
} from '@canopy/desktop-shared/lib/turn-utils';
import { hasUnresolvedToolUseInCurrentTurn } from '@/stores/chat/messages';
import { latestCreditRefusalInterrupted } from '@canopy/ui-shared/lib';
import { computeEmptyCompletionRecoveryView } from '@/stores/chat/empty-completion';
import { presentableStoppedTurnResume } from '@/stores/chat/stopped-turn-resume';
import {
  presentableInterruptedTurnResume,
  type InterruptedTurnResumePromptKind,
} from '@/stores/chat/interrupted-turn-resume';

export type {
  ToolResult,
  DisplayBlock,
  DisplayMessage,
} from '@canopy/desktop-shared/types/message-display';

export interface ActiveTranscriptView {
  pendingUserMessages?: ChatTab['pendingUserMessages'];
  transcript?: ChatTab['transcript'];
  transcriptLoaded?: boolean;
  transcriptWindow?: ChatTab['transcriptWindow'];
  id: string;
  messages: ChatMessage[];
  pendingTurnTimerId?: string;
  startingTurnUserMessageId?: string;
  startingTurnPresentationKey?: string;
  queuedMessages: QueuedChatMessage[];
  agentUsage?: Record<string, AgentUsage>;
  turnDiffs?: Record<string, TurnDiffData>;
  memoryByMessageId?: ChatTab['memoryByMessageId'];
  editingQueuedMessageIndex?: number;
  editingQueuedMessageFocusAllowed?: boolean;
  pendingQueuedMessageEditId?: string;
}

export interface ActiveComposerView {
  claudeConnectorAvailability?: ChatTab['claudeConnectorAvailability'];
  firstSendPreparing?: boolean;
  failedFirstSend?: Pick<
    ProvisionalFirstSendFailure,
    'failureId' | 'message'
  > & {
    userMessageId: string;
  };
  queuedHookPlaceholder?: boolean;
  executionHarness?: ChatTab['executionHarness'];
  executionHarnessExplicitlyChosen?: boolean;
  capturedHarness?: ChatTab['capturedHarness'];
  id: string;
  title: string;
  status: ChatTab['status'];
  error: ChatTab['error'];
  readOnly?: boolean;
  importedFrom?: ChatTab['importedFrom'];
  planMode: boolean;
  approvalMode?: ApprovalMode;
  proposalMode: 'optional' | 'required';
  thinkingLevel: ThinkingLevel;
  modelConfig: ResolvedAgentModelConfig;
  model?: ChatModel;
  providerType?: AgentProviderType;
  pendingPlanExit?: ChatTab['pendingPlanExit'];
  pendingPlanExitRequestId?: ChatTab['pendingPlanExitRequestId'];
  emptyCompletionTurnUserMessageId?: string;
  emptyCompletionRepeatsToolActivity?: boolean;
  emptyCompletionCanRetryPrompt?: boolean;
  stoppedTurnResumeUserMessageId?: string;
  stoppedTurnResumeError?: string;
  interruptedTurnResumeUserMessageId?: string;
  interruptedTurnResumePromptKind?: InterruptedTurnResumePromptKind;
  interruptedTurnResumesAutomaticMessage?: boolean;
  staleSessionDetected?: StaleSessionInfo;
  pluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  inheritedPluginDefaultsVersion?: number;
  deferredToolsAllowed?: boolean;
  usage?: ChatTabUsage;
  trackedPlanId?: string;
  trackedPlanSource?: ChatTab['trackedPlanSource'];
  trackedPlanReviewStatus?: ChatTab['trackedPlanReviewStatus'];
  latestRevisionNumber?: number;
  discovery?: WorktreeDiscovery;
  hasActiveAgentStep?: boolean;
  lockedProvider?: AgentProviderType;
  queuedMessageCount?: number;
  queuedCreditHeld?: boolean;
  queuedHeldUntilRetry?: boolean;
  queuedMemoryHeldCount?: number;
  queuedMemoryHeldOldestIndex?: number;
  lockedHarness?:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  leftoverHarness?: ActiveComposerView['lockedHarness'];
  selectedRepoId?: string;
  interfaceMode?: ChatInterfaceMode;
  llmProviderUsageLimitBanner?: LlmProviderUsageLimitBannerState;
  dismissedLlmProviderUsageLimitBannerKey?: string;
  aiCreditsNoBillingSource?: AiCreditsNoBillingSourceState;
  aiCreditsRefusalInterrupted?: boolean;
  aiCreditsRouting?: AiCreditsRoutingState;
  accountProxyRouted?: boolean;
  subscriptionBillingOverride?: boolean;
  pendingRevertAttachmentPath?: string;
  scheduledSendDraft?: { runAt: string };
  hasStartedSession: boolean;
  modelSelectionMode?: 'auto';
  sharedRun?: ChatTab['sharedRun'];
  shareSessionBusy: boolean;
}

interface ActiveComposerProjectionOptions {
  includeActiveAgentStep?: boolean;
}

function queuedMemoryHeldProjection(
  rows: readonly QueuedChatMessage[],
): Pick<
  ActiveComposerView,
  'queuedMemoryHeldCount' | 'queuedMemoryHeldOldestIndex'
> {
  const oldestIndex = rows.findIndex((row) => row.waitingReason === 'memory');
  const oldest = rows[oldestIndex];
  if (oldest === undefined) return {};
  const count = rows.filter((row) => row.waitingReason === 'memory').length;
  if (oldest.forceLocked ?? oldest.editLocked) {
    return { queuedMemoryHeldCount: count };
  }
  return {
    queuedMemoryHeldCount: count,
    queuedMemoryHeldOldestIndex: oldestIndex,
  };
}

export function toActiveTranscriptView(
  tab: ChatTab,
  runtime?: Pick<ChatRuntimeState, 'status' | 'activeTurn'>,
): ActiveTranscriptView {
  const provisionalStartingId = tab.provisionalFirstSend
    ? startingTurnUserMessageId(tab)
    : undefined;
  const canonicalRunning =
    provisionalStartingId === undefined && tab.status !== 'error'
      ? runningCanonicalTurn(tab, runtime)
      : undefined;
  const canonicalStarting =
    runtime?.status === 'starting' ? canonicalRunning : undefined;
  const presented = presentedMessages(tab);
  const messages = canonicalRunning
    ? withStartingTurnTimer(presented, canonicalRunning)
    : presented;
  const canonicalStartingId =
    canonicalStarting &&
    messages.some((message) => message.id === canonicalStarting.userMessageId)
      ? canonicalStarting.userMessageId
      : undefined;
  return {
    transcript: tab.transcript,
    transcriptLoaded: tab.transcriptLoaded,
    transcriptWindow: tab.transcriptWindow,
    id: tab.id,
    messages,
    pendingUserMessages: tab.pendingUserMessages,
    pendingTurnTimerId:
      tab.status !== 'error' ? tab.pendingTurn?.timerMessage.id : undefined,
    ...(canonicalStartingId
      ? { startingTurnUserMessageId: canonicalStartingId }
      : tab.provisionalFirstSend
        ? {
            startingTurnUserMessageId: provisionalStartingId,
            startingTurnPresentationKey: tab.provisionalFirstSend.userMessageId,
          }
        : {}),
    queuedMessages: presentedQueueMessages(tab),
    ...(tab.agentUsage ? { agentUsage: tab.agentUsage } : {}),
    ...(tab.turnDiffs ? { turnDiffs: tab.turnDiffs } : {}),
    ...(tab.memoryByMessageId
      ? { memoryByMessageId: tab.memoryByMessageId }
      : {}),
    pendingQueuedMessageEditId: tab.pendingQueuedMessageEditId,
    ...(tab.editingQueuedMessageIndex !== undefined
      ? {
          editingQueuedMessageIndex: tab.editingQueuedMessageIndex,
          editingQueuedMessageFocusAllowed:
            tab.editingQueuedMessageFocusAllowed,
        }
      : {}),
  };
}

export interface ChatShareState {
  title: string;
  hasMessages: boolean;
  busy: boolean;
  sharedRun: ChatTab['sharedRun'];
}

export function toChatShareState(tab: ChatTab): ChatShareState {
  return {
    title: tab.title,
    hasMessages: tab.messages.length > 0,
    busy:
      tab.status === 'streaming' ||
      tab.pendingPlanExit != null ||
      (tab.queuedMessages.length > 0 &&
        !(
          tab.kind !== 'file' &&
          tab.queuedHookPlaceholder === true &&
          tab.messages.length === 0 &&
          tab.queuedMessages.length === 1
        )),
    sharedRun: tab.sharedRun,
  };
}

export function toActiveComposerView(
  tab: ChatTab,
  options: ActiveComposerProjectionOptions = {},
): ActiveComposerView {
  const lockedProvider = getLockedProvider(tab);
  const lockedHarness = getPickerLockedHarness(tab);
  const leftoverHarness = getLockedLeftoverHarness(tab);
  const shareState = toChatShareState(tab);

  const emptyCompletionRecovery = computeEmptyCompletionRecoveryView(
    tab.emptyCompletionRecovery,
    tab.messages,
  );
  const stoppedTurnResume = presentableStoppedTurnResume(tab);
  const interruptedTurnResume = presentableInterruptedTurnResume(tab);

  return {
    claudeConnectorAvailability: tab.claudeConnectorAvailability,
    id: tab.id,
    ...(tab.queuedHookPlaceholder === true
      ? { queuedHookPlaceholder: true }
      : {}),
    title: shareState.title,
    firstSendPreparing:
      tab.provisionalFirstSend?.phase !== 'failed' &&
      isProvisionalFirstSendAdmissionPending(tab),
    ...(tab.provisionalFirstSend?.phase === 'failed' &&
    tab.provisionalFirstSend.failure
      ? {
          failedFirstSend: {
            userMessageId: tab.provisionalFirstSend.userMessageId,
            failureId: tab.provisionalFirstSend.failure.failureId,
            message: tab.provisionalFirstSend.failure.message,
          },
        }
      : {}),
    status: tab.status,
    error: tab.error,
    ...(tab.readOnly ? { readOnly: true } : {}),
    ...(tab.importedFrom ? { importedFrom: tab.importedFrom } : {}),
    planMode: tab.planMode,
    ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
    proposalMode: tab.proposalMode,
    thinkingLevel: tab.thinkingLevel,
    modelConfig: tab.modelConfig,
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.executionHarness ? { executionHarness: tab.executionHarness } : {}),
    ...(tab.executionHarnessExplicitlyChosen === true
      ? { executionHarnessExplicitlyChosen: true }
      : {}),
    ...(tab.capturedHarness ? { capturedHarness: tab.capturedHarness } : {}),
    ...(tab.pendingPlanExit ? { pendingPlanExit: tab.pendingPlanExit } : {}),
    ...(tab.pendingPlanExitRequestId
      ? { pendingPlanExitRequestId: tab.pendingPlanExitRequestId }
      : {}),
    ...(emptyCompletionRecovery
      ? {
          emptyCompletionTurnUserMessageId:
            emptyCompletionRecovery.turnUserMessageId,
          emptyCompletionRepeatsToolActivity:
            emptyCompletionRecovery.repeatsToolActivity,
          emptyCompletionCanRetryPrompt: emptyCompletionRecovery.canRetryPrompt,
        }
      : {}),
    ...(stoppedTurnResume
      ? {
          stoppedTurnResumeUserMessageId: stoppedTurnResume.userMessageId,
          ...(stoppedTurnResume.error
            ? { stoppedTurnResumeError: stoppedTurnResume.error }
            : {}),
        }
      : {}),
    ...(interruptedTurnResume
      ? {
          interruptedTurnResumeUserMessageId:
            interruptedTurnResume.userMessageId,
          ...(interruptedTurnResume.promptKind
            ? {
                interruptedTurnResumePromptKind:
                  interruptedTurnResume.promptKind,
              }
            : {}),
          ...(interruptedTurnResume.resumesAutomaticMessage
            ? { interruptedTurnResumesAutomaticMessage: true }
            : {}),
        }
      : {}),
    ...(tab.staleSessionDetected
      ? { staleSessionDetected: tab.staleSessionDetected }
      : {}),
    ...(tab.pluginSelections ? { pluginSelections: tab.pluginSelections } : {}),
    ...(tab.disabledGlobalPluginSelections
      ? { disabledGlobalPluginSelections: tab.disabledGlobalPluginSelections }
      : {}),
    ...(tab.inheritedPluginDefaultsVersion !== undefined
      ? { inheritedPluginDefaultsVersion: tab.inheritedPluginDefaultsVersion }
      : {}),
    ...(typeof tab.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: tab.deferredToolsAllowed }
      : {}),
    ...(tab.usage ? { usage: tab.usage } : {}),
    ...(tab.trackedPlanId ? { trackedPlanId: tab.trackedPlanId } : {}),
    ...(tab.trackedPlanSource
      ? { trackedPlanSource: tab.trackedPlanSource }
      : {}),
    ...(tab.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: tab.trackedPlanReviewStatus }
      : {}),
    ...(tab.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: tab.latestRevisionNumber }
      : {}),
    ...(tab.discovery ? { discovery: tab.discovery } : {}),
    hasActiveAgentStep:
      options.includeActiveAgentStep === true &&
      tab.status === 'streaming' &&
      hasUnresolvedToolUseInCurrentTurn(tab.messages),
    ...(lockedProvider ? { lockedProvider } : {}),
    queuedMessageCount: presentedQueueMessages(tab).length,
    queuedCreditHeld: presentedQueueMessages(tab).some(
      (row) => row.retryBlockedReason === 'insufficient_credits',
    ),
    ...(presentedQueueMessages(tab).some((row) => row.heldUntilRetry)
      ? { queuedHeldUntilRetry: true }
      : {}),
    ...queuedMemoryHeldProjection(presentedQueueMessages(tab)),
    ...(lockedHarness ? { lockedHarness } : {}),
    ...(leftoverHarness ? { leftoverHarness } : {}),
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    ...(tab.interfaceMode ? { interfaceMode: tab.interfaceMode } : {}),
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
      ? {
          aiCreditsNoBillingSource: tab.aiCreditsNoBillingSource,
          ...(latestCreditRefusalInterrupted(tab.messages)
            ? { aiCreditsRefusalInterrupted: true }
            : {}),
        }
      : {}),
    ...(tab.aiCreditsRouting ? { aiCreditsRouting: tab.aiCreditsRouting } : {}),
    ...(typeof tab.accountProxyRouted === 'boolean'
      ? { accountProxyRouted: tab.accountProxyRouted }
      : {}),
    ...(tab.subscriptionBillingOverride
      ? { subscriptionBillingOverride: tab.subscriptionBillingOverride }
      : {}),
    ...(tab.pendingRevertAttachmentPath
      ? { pendingRevertAttachmentPath: tab.pendingRevertAttachmentPath }
      : {}),
    ...(tab.scheduledSendDraft
      ? { scheduledSendDraft: tab.scheduledSendDraft }
      : {}),
    hasStartedSession: shareState.hasMessages,
    ...(tab.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(shareState.sharedRun ? { sharedRun: shareState.sharedRun } : {}),
    shareSessionBusy: shareState.busy,
  };
}

export { TASK_MGMT_TOOLS };
export type { TurnGroup, TurnGroupOrMessage, TurnMessage, TurnSummaryCounts };
