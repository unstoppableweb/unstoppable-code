import { liftLiveShareComments } from '@/live-share/live-share-comment-rows';
import {
  AutomaticResumesProvider,
  automaticPersistedResumes,
  outputlessPersistedAutoResumes,
} from '@canopy/ui-shared/components/chat';
import { useQueuedHeldOn } from '@/lib/remote-control/queued-held-on';
import {
  SIGN_IN_HOLD_MESSAGE,
  SIGN_IN_HOLD_STALL,
  useSignInQueueHold,
} from '@/hooks/useSignInQueueHold';
import { resolveTabProviderType } from '@/stores/chat/tab-utils';
import {
  QueuedMessagesStallNotice,
  queuedMessagesStall,
  TranscriptTurnSection,
  TranscriptReadingColumn,
  StickyPromptBacking,
  StickyPromptFade,
  StickyPromptSurface,
} from '@canopy/ui-shared/components/chat';
import { setTurnHover } from '@canopy/ui-shared/components/chat/TurnHoverScope';
import {
  BotSilentRunFold,
  ChatDetailProvider,
  InterruptedCreditRefusalsProvider,
} from '@canopy/ui-shared/components';
import { findBotSilentRuns, type BotSilentRun } from '@/lib/bots/bot-workspace';
import { usePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import { waitsForCreditsOnly } from '@canopy/ui-shared/lib/queued-message-force';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  usePairedChatVisualReads,
  usePairedToolOutputReads,
} from '@/components/activity/usePairedActivityReads';
import {
  pairedToolOutputReader,
  pairedVisualRangeReader,
} from '@/stores/chat/paired-computer/tool-output-seam';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  chatsOwnDelegationIds,
  useCloudDelegationLiveState,
} from '@/cloud-chats/cloud-delegation-stop';
import type { TranscriptSearchSelection } from '@/hooks/useTranscriptSearch';
import { partitionRecoveredCreditHoldArtifacts } from '@canopy/ui-shared/lib';
import {
  collectDesktopChatVisualOwners,
  createDesktopChatVisualHost,
  desktopChatVisualsKey,
} from '@/lib/desktop-chat-visual-host';
import { CHAT_TURN_FOCUS_HIGHLIGHT_MS } from './chat-call-focus';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { useMountedAfterFirstPaint } from '@/lib/useMountedAfterFirstPaint';
import { useActivityStore } from '@/stores/activityStore';
import {
  useChatStore,
  useChatTabRenderState,
  type AppliedOrgMemoryTurn,
  type ChatMessage,
  type ChatRenderTarget,
  type PendingQuestion,
  type QueuedChatMessage,
} from '@/stores/chatStore';
import type { DelegationTranscriptSource } from '@/stores/delegationTranscriptStore';
import type { TranscriptTurnSummary } from '@canopy/agent-transcript/transcript-storage';
import { detectSentPrompt, type SentPromptSummary } from '@canopy/app-state';
import { inputDeliveryViews } from '@canopy/desktop-shared/chat-input-delivery';
import {
  PAIRED_DELIVERY_ROW_ACTIONS,
  PAIRED_TOKENED_DELIVERY_ROW_ACTIONS,
} from '@/lib/paired-computer-scope-capabilities';
import type {
  ChatInputDeliveryAction,
  ChatInputDeliveryView,
} from '@canopy/protocol/remote-control/shell';
import type {
  AgentArtifactCarryByTurn,
  AgentArtifactReceiptV1,
  AgentUsage,
  ChatToolOutputResponse,
  PipelineRunArtifactReceiptV1,
  TurnDiffData,
} from '@canopy/desktop-shared/types';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  ChatVisualHostProvider,
  ClaudeModLogNotices,
  QueuedMessageStack,
  useChatVisualsPublisher,
  ToolOutputReaderContext,
  type ToolOutputReader,
} from '@canopy/ui-app';
import { useArtifactShareHostAvailable } from '@/stores/shareRequestStore';
import {
  AgentSentReceivingContextProvider,
  AgentSentRunsContextProvider,
  StreamingTranscript,
  agentSentRuns,
  queuedEntryMoves,
  useAgentSentReceivingContext,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import {
  useVirtualizer,
  type Range,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual';
import type {
  FocusEvent as ReactFocusEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
} from 'react';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type RefCallback,
  type RefObject,
} from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  standaloneWorkCardStackRow,
  useWorkCardStackSlots,
  WorkCardStackContext,
} from './work-card-stack';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/shallow';
import { WaitingDelegationsContext } from './ChatBlockRenderer';
import {
  DelegationSourcesProvider,
  resolveDelegationTranscriptSource,
} from './delegated-agent-transcript';
import { PinUserMessagesContext } from './pin-user-messages-context';
import { TranscriptFooterContext } from './transcriptFooterContext';
import { placeSafetyDenialReceipts } from './safety-denial-placement';
import { omitLegacySetupAnnotations } from './legacy-setup-annotation';

import {
  SubagentEntryActionsContext,
  useSubagentEntryActionsValue,
} from '@/components/subagents/subagent-entry-actions';
import { useInvocableInventory } from '@/hooks/useInvocableInventory';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { useValueHeldWhile } from '@/hooks/useValueHeldWhile';
import { isAskUserQuestionToolName } from '@/lib/canopy-tool-aliases';
import { getCwdFromFileIndex } from '@/lib/file-reference-paths';
import {
  getFilePathMentionIndex,
  type FilePathMentionIndex,
} from '@/lib/filePathMentionIndex';
import {
  invocableMentionIndexFor,
  type InvocableMentionIndex,
} from '@/lib/invocableMentionIndex';
import {
  getChatScrollPosition,
  getSavedChatScrollPosition,
  saveChatScrollPosition,
  type ChatScrollPositionTarget,
} from '@/lib/tab-scroll-positions';
import {
  beginTranscriptPerformanceStage,
  createTranscriptPerformanceFrameQueue,
  finishTranscriptPerformanceCommit,
  registerTranscriptPerformanceCommitTarget,
  scheduleTranscriptPerformanceSnapshot,
  setTranscriptPerformanceCounter,
  type TranscriptPerformanceFrameQueue,
} from '@/lib/transcript-performance';
import type { ScheduledQueuedMessage } from '@/lib/worktreeSessionPromptAutomations';
import { getLockedHarness } from '@/lib/chatProviderLock';
import { hydratedKeys } from '@/stores/chat/hydration';
import {
  EMPTY_WAITING_DELEGATION_IDS,
  queuedRowForceAction,
  queuedRowTurnPhase,
} from '@/stores/chat/queue-mirror';
import { localTurnActivity } from '@/stores/chat/turn-activity';
import { runPairedQueueAction } from '@/stores/chat/slices/queue';
import {
  chatBackgroundWorkKey,
  publishChatBackgroundAgents,
  publishChatBackgroundRuns,
  useChatHeldRunKeys,
} from '@/stores/chatBackgroundWorkStore';
import {
  getWorktreeCacheKey,
  useFileListStore,
  useRetainFileIndex,
} from '@/stores/fileListStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  Stack,
  ChatMessageLinkActionsProvider,
  ChatMessageLookUpProvider,
  ComposerTray,
  InputDeliveryList,
  Notice,
  OverlayScrollArea,
  QUEUED_MESSAGE_EDITING_TOOLTIP,
  QUEUED_MESSAGE_SENDING_TOOLTIP,
  resolveTurnStartingStatus,
  useCompactQueue,
  type InputDeliverySteeringStatusProps,
  type TurnStartingSetup,
} from '@canopy/ui-shared/components';
import {
  PANEL_CONTENT_ADOPTED_EVENT,
  PANEL_CONTENT_HOST_ATTRIBUTE,
} from '@canopy/ui-shared/panels';
import { AgentArtifactTileHostProvider } from '@canopy/ui-app/agent-activity';
import { PAIRED_AGENT_ARTIFACT_TILE_HOST } from './paired-agent-artifact-tile-host';
import { WatchedRunCarryRecorder } from './useRecordWatchedRunCarry';
import { BackgroundTrayDelegateSteps } from './BackgroundTrayDelegateSteps';
import { backgroundTrayAgents } from './background-tray-agents';
import {
  useLiveAgentRunKeys,
  useMissingPipelineRunKeys,
} from './useLiveAgentRunKeys';
import {
  placeAgentActivity,
  type AgentActivityPlacement,
} from '@canopy/protocol/agent-artifacts';
import {
  createEmptyAgentArtifactProjectionCache,
  projectAgentArtifactsWithCarry,
  selectActiveAgentBlocks,
  type AgentArtifactProjection,
  type AgentArtifactProjectionCache,
} from './agent-artifact-projection';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';
import {
  CloudChatFileTargetContext,
  cloudChatFileTarget,
} from '@/cloud-chats/cloud-chat-file-target';
import { ChatMessageAttachmentInteractionProvider } from '@canopy/ui-app';
import { FirstSteerNoteOr } from '@canopy/ui-app/onboarding-tips';
import { SendWhileRunningTipToggle } from '@/components/settings/SendWhileRunningSettingsRow';
import { useReadAloudActiveKey, useVoiceFeatures } from '@canopy/ui-app/voice';
import { useCloudChatAttachmentInteraction } from '@/cloud-chats/cloud-message-attachments';
import {
  chatMessageLookUpSelection,
  useChatMessageLinkActions,
} from './chat-message-link-actions';
import {
  estimateTranscriptSectionHeight,
  followsBottomAfterScroll,
  presentVirtualItems,
  progressiveTranscriptRange,
  recalledTranscriptViewportRect,
  rememberTranscriptViewportRect,
  shouldPreloadTranscriptFileIndex,
  shouldVirtualizeTranscript,
  transcriptIndexesInRange,
  transcriptOverscanLimits,
  type TranscriptOverscanLimits,
  type TranscriptViewportRect,
} from './chat-message-list-state';
import { ChatMessageItem, type SpawningCallTarget } from './ChatMessageItem';
import { TranscriptScrollToBottom } from './TranscriptScrollToBottom';
import { createScrollButtonVisibility } from './transcript-scroll-button-visibility';
import { ForkedFromLink } from './ForkedFromLink';
import {
  computeIncrementalTurnGroups,
  rowIdsByTurnGroup,
  runPromptIdsByTurnGroup,
  indexedRunDenialsByTurnGroup,
  type IndexedRunDenials,
  wakeGroupPromptRuns,
  createEmptyTurnGroupCache,
  findLastForkableTurnGroupIndex,
  searchTurnGroupId,
} from './incremental-turn-groups';
import {
  ManagedDelegationStopContext,
  selectManagedDelegationIds,
  selectManagedDelegationStopState,
  type ManagedDelegationStopControls,
} from './managed-delegation-stop';
import {
  deriveNativeTaskStopTarget,
  NativeTaskStopContext,
  reportNativeTaskStopFailure,
  type NativeTaskStopControls,
  useReconcileNativeTaskStops,
} from './native-task-stop';
import { QueuedMessageBubble } from './QueuedMessageBubble';
import { QueuedMessageCompactRow } from './QueuedMessageCompactRow';
import { UnsavedQueuedEdits } from './UnsavedQueuedEdits';
import { useComposerWorkDrawerLink } from './composer-work-drawer-context';
import { scheduledMessageAsQueuedMessage } from './scheduledMessageAsQueuedMessage';
import { useQueuedMessageKey } from './useQueuedMessageKey';
import { computeRevertedUserMessageIds } from './revert-region';
import {
  publishStickyUserHeight,
  readStickyUserHeight,
} from './sticky-user-height';
import { StickyTurnHeaderSlotScope } from './sticky-turn-header-slot';
import {
  computeTranscriptStickySections,
  type TranscriptStickySection,
} from './transcriptStickySections';
import { TurnGroupRenderer } from './TurnGroupRenderer';
import { BotApprovalWaitingStrip } from './BotApprovalWaitingStrip';
import { DesktopBotModeNudge } from '@/components/bots/DesktopBotModeNudge';
import { DesktopBotModeIntroInline } from '@/components/bots/DesktopBotModeIntroHost';
import {
  DisplayedTranscriptContext,
  useDisplayedTranscriptHandle,
} from './displayed-transcript';
import type { TurnGroup, TurnGroupOrMessage } from './types';
import {
  agentSentDrawnRows,
  readAloudFooterHolder,
  readAloudHolder,
  readAloudHolders,
  sectionIndexOfItem,
} from './agent-sent-drawn-rows';
import { userMessageCopyText } from './user-message-presentation';
import {
  activeContinuationPromptIds,
  continuationDiffOwners,
  continuationPromptId,
  spanTurnFiles,
  continuationTranscriptTurns,
  promptTurnOwnerId,
} from './continuation-transcript-turns';

const EMPTY_AGENT_ARTIFACTS: readonly AgentArtifactReceiptV1[] = [];
const NO_RUN_KEYS: ReadonlySet<string> = new Set();
const NO_DELIVERY_ACTIONS: ReadonlySet<ChatInputDeliveryAction> = new Set();
const NO_VIRTUAL_ITEMS: VirtualItem[] = [];
const NO_MOUNTED_TRANSCRIPT_SECTIONS: ReadonlySet<number> = new Set();
const NO_SAVED_TRANSCRIPT_MEASUREMENT_KEYS: ReadonlySet<VirtualItem['key']> =
  new Set();
const NO_TRANSCRIPT_VIEWPORT_RECT: TranscriptViewportRect = {
  width: 0,
  height: 0,
};
const NEAR_BOTTOM_THRESHOLD = 80;
const TRANSCRIPT_OVERSCAN_ITEMS = 2;
const MAX_VIRTUALIZED_STICKY_SECTION_ITEMS = 20;
const CHAT_TURN_FOCUS_MAX_PAGE_LOADS = 64;
const TRANSCRIPT_ROWS_DEFER_MIN_MESSAGES = 4;

const transcriptTailStarts = new WeakMap<
  readonly TurnGroupOrMessage[],
  number
>();
const MAX_OPENING_SECTIONS = 6;

function measureTranscriptTail(
  list: HTMLElement,
  viewportHeight: number,
  count: number,
): number | undefined {
  const rows = list.querySelectorAll<HTMLElement>('[data-chat-sticky-section]');
  if (rows.length !== count) return undefined;
  const top = rows[count - 1].getBoundingClientRect().bottom - viewportHeight;
  for (let i = count - 1; i > 0 && i >= count - MAX_OPENING_SECTIONS; --i) {
    if (rows[i].getBoundingClientRect().top <= top) return i;
  }
  return undefined;
}

interface TranscriptMessageAnchor {
  chatId: string;
  messageId: string;
  offset: number;
  scrollTarget: ChatScrollPositionTarget;
  scrollVersion: number;
}

function FirstSteerStatus({
  rowId,
  label,
}: InputDeliverySteeringStatusProps): JSX.Element {
  return (
    <FirstSteerNoteOr
      messageId={rowId}
      placement="pending-row"
      toggle={<SendWhileRunningTipToggle />}
    >
      <span role="status" aria-live="polite">
        {label}
      </span>
    </FirstSteerNoteOr>
  );
}

function stickySectionContainsMessage(
  section: TranscriptStickySection,
  messageId: string,
): boolean {
  return section.items.some((item) =>
    item.kind === 'turn-group'
      ? item.userMessage.id === messageId ||
        item.assistantMessages.some((message) => message.id === messageId) ||
        item.timerMessage.id === messageId ||
        item.foldedTimerIds?.includes(messageId) === true
      : item.message.id === messageId,
  );
}

function turnHoldingMessage(
  section: TranscriptStickySection,
  messageId: string,
): string | undefined {
  for (const item of section.items) {
    if (item.kind !== 'turn-group' || item.userMessage.id === messageId)
      continue;
    if (
      item.assistantMessages.some((message) => message.id === messageId) ||
      item.timerMessage.id === messageId ||
      item.foldedTimerIds?.includes(messageId) === true
    )
      return item.userMessage.id;
  }
  return undefined;
}

interface RevealLocation {
  sectionIndex: number;
  sectionKey: string;
  ownerItemId: string | undefined;
  foldedHead: boolean;
  holderReverted: boolean;
}

function findToolCall(
  sections: readonly TranscriptStickySection[],
  toolUseId: string,
): { sectionIndex: number; groupId: string; messageId: string } | undefined {
  for (
    let sectionIndex = 0;
    sectionIndex < sections.length;
    sectionIndex += 1
  ) {
    for (const item of sections[sectionIndex].items) {
      if (item.kind !== 'turn-group') continue;
      const message = item.assistantMessages.find((candidate) =>
        candidate.blocks.some(
          (block) =>
            (block.type === 'tool_use' ||
              block.type === 'agent' ||
              block.type === 'workflow') &&
            block.toolUseId === toolUseId,
        ),
      );
      if (message)
        return {
          sectionIndex,
          groupId: item.userMessage.id,
          messageId: message.id,
        };
    }
  }
  return undefined;
}

function sameMessageOrder(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((messageId, index) => messageId === right[index])
  );
}

interface StickyUserMessageHeaderProps {
  group: TurnGroup;
  outputlessAutoResume: boolean;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  appliedMemory?: AppliedOrgMemoryTurn;
  chatPendingQuestions: PendingQuestion[];
  invocableMentionIndex: InvocableMentionIndex | null;
  filePathMentionIndex: FilePathMentionIndex | null;
  chatId: string;
  forceExpandedUserMessage: boolean;
  onJumpToMessage?: (element: HTMLElement) => void;
  headerSlotRef: RefCallback<HTMLDivElement>;
}

function reportTurnPointerEnter(event: ReactMouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', true);
}

function reportTurnPointerLeave(event: ReactMouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', false);
}

function reportTurnFocus(event: ReactFocusEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'focus', true);
}

function reportTurnBlur(event: ReactFocusEvent<HTMLElement>): void {
  const next = event.relatedTarget;
  if (next instanceof Node && event.currentTarget.contains(next)) return;
  setTurnHover(event.currentTarget, 'focus', false);
}

function isNearBottom(el: HTMLElement): boolean {
  return (
    el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_THRESHOLD
  );
}

function useIncrementalTurnGroups(
  chatId: string,
  messages: ChatMessage[],
  agentUsage: Record<string, AgentUsage> | undefined,
  trailingTurnSettled: boolean,
  compactedTurnIds: ReadonlySet<string>,
): TurnGroupOrMessage[] {
  const cacheRef = useRef(createEmptyTurnGroupCache());
  return useMemo(
    (): TurnGroupOrMessage[] =>
      computeIncrementalTurnGroups(
        chatId,
        messages,
        agentUsage,
        cacheRef.current,
        trailingTurnSettled,
        compactedTurnIds,
      ),
    [chatId, messages, agentUsage, trailingTurnSettled, compactedTurnIds],
  );
}

function useAgentArtifactProjection(
  chatId: string,
  messages: ChatMessage[],
  carryByTurn: AgentArtifactCarryByTurn | undefined,
): AgentArtifactProjection {
  const cacheRef = useRef<{
    chatId: string;
    cache: AgentArtifactProjectionCache;
  }>({ chatId, cache: createEmptyAgentArtifactProjectionCache() });
  return useMemo((): AgentArtifactProjection => {
    if (cacheRef.current.chatId !== chatId) {
      cacheRef.current = {
        chatId,
        cache: createEmptyAgentArtifactProjectionCache(),
      };
    }
    return projectAgentArtifactsWithCarry(
      messages,
      carryByTurn,
      cacheRef.current.cache,
    );
  }, [chatId, messages, carryByTurn]);
}

const StickyUserMessageHeader = memo(function StickyUserMessageHeader({
  group,
  outputlessAutoResume,
  onResetToPoint,
  appliedMemory,
  chatPendingQuestions,
  invocableMentionIndex,
  filePathMentionIndex,
  chatId,
  forceExpandedUserMessage,
  onJumpToMessage,
  headerSlotRef,
}: StickyUserMessageHeaderProps): JSX.Element {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return undefined;
    const section = wrapper.closest('[data-chat-sticky-section]');
    if (!(section instanceof HTMLElement)) return undefined;

    let content = wrapper.querySelector<HTMLElement>(
      '[data-testid="user-message-content"]',
    );
    let height = 0;
    let contentHeight = 0;
    const syncStickyGeometry = (entries: ResizeObserverEntry[]): void => {
      for (const entry of entries) {
        const measuredHeight = Math.round(
          entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height,
        );
        if (entry.target === wrapper) height = measuredHeight;
        if (entry.target === content) contentHeight = measuredHeight;
      }
      const nextContent = wrapper.querySelector<HTMLElement>(
        '[data-testid="user-message-content"]',
      );
      if (nextContent !== content) {
        if (content) resizeObserver.unobserve(content);
        content = nextContent;
        contentHeight = 0;
        if (content) resizeObserver.observe(content, { box: 'border-box' });
      }
      let stickyTop = 0;
      if (
        content &&
        content.dataset.collapsible === 'true' &&
        content.dataset.collapsed === 'false'
      ) {
        const collapsedMax = Number.parseFloat(
          content.dataset.collapsedMaxPx ?? '',
        );
        if (Number.isFinite(collapsedMax)) {
          stickyTop = -Math.max(0, contentHeight - collapsedMax);
        }
      }
      const top = `${stickyTop}px`;
      if (wrapper.style.top !== top) wrapper.style.top = top;
      publishStickyUserHeight(section, `${height + stickyTop}px`);
    };
    const resizeObserver = new ResizeObserver(syncStickyGeometry);
    resizeObserver.observe(wrapper, { box: 'border-box' });
    if (content) resizeObserver.observe(content, { box: 'border-box' });
    const collapseObserver = new MutationObserver(() => syncStickyGeometry([]));
    collapseObserver?.observe(wrapper, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-collapsible', 'data-collapsed'],
    });
    return (): void => {
      resizeObserver.disconnect();
      collapseObserver?.disconnect();
      publishStickyUserHeight(section, undefined);
    };
  }, []);

  const promptHoveredTurnRef = useRef<HTMLElement | null>(null);
  const setPromptHover = useCallback(
    (hovered: boolean): void => {
      const entered = promptHoveredTurnRef.current;
      promptHoveredTurnRef.current = null;
      if (entered) setTurnHover(entered, 'prompt', false);
      if (!hovered) return;
      const section = wrapperRef.current?.closest('[data-chat-sticky-section]');
      if (!(section instanceof HTMLElement)) return;
      const turn = section.querySelector<HTMLElement>(
        `[data-chat-turn-group="${CSS.escape(group.userMessage.id)}"]`,
      );
      if (!turn) return;
      promptHoveredTurnRef.current = turn;
      setTurnHover(turn, 'prompt', true);
    },
    [group.userMessage.id],
  );
  useEffect(() => (): void => setPromptHover(false), [setPromptHover]);

  return (
    <StickyPromptSurface
      ref={wrapperRef}
      onMouseEnter={(): void => setPromptHover(true)}
      onMouseLeave={(): void => setPromptHover(false)}
      data-testid="sticky-user-message"
      data-sticky-user-message-id={group.userMessage.id}
    >
      <StickyPromptBacking>
        <StickyPromptFade />
        <ChatMessageItem
          message={group.userMessage}
          outputlessAutoResume={outputlessAutoResume}
          appliedMemory={appliedMemory}
          chatPendingQuestions={chatPendingQuestions}
          onResetToPoint={onResetToPoint}
          invocableMentionIndex={invocableMentionIndex}
          filePathMentionIndex={filePathMentionIndex}
          originChatTabId={chatId}
          forceExpandedUserMessage={forceExpandedUserMessage}
          onJumpToMessage={onJumpToMessage}
        />
        <div
          ref={headerSlotRef}
          className="pt-2 empty:hidden"
          data-testid="sticky-turn-header"
        />
      </StickyPromptBacking>
    </StickyPromptSurface>
  );
});

const NO_SILENT_RUNS: ReadonlyMap<string, BotSilentRun> = new Map();
const NO_OPEN_SILENT_RUNS: ReadonlySet<string> = new Set();

function useStartingTurnSetup(
  target: { projectId: string; worktreeId: string } | null | undefined,
  messageTimestamp: number | undefined,
  starting: boolean,
): TurnStartingSetup | undefined {
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const { setupPhase, createdAt, projectName } = useProjectsStore(
    useShallow(
      (
        state,
      ): {
        setupPhase?: string;
        createdAt?: string;
        projectName?: string;
      } => {
        if (!starting || !projectId || !worktreeId) return {};
        const project = state.projects.find(
          (candidate) => candidate.id === projectId,
        );
        const worktree =
          project && project.type !== 'cowork'
            ? project.worktrees.find(
                (candidate) => candidate.uuid === worktreeId,
              )
            : undefined;
        return {
          setupPhase: worktree?.setupPhase,
          createdAt: worktree?.splitRecoveryRequired
            ? undefined
            : worktree?.createdAt,
          projectName: project?.name,
        };
      },
    ),
  );
  return useMemo(() => {
    const status = resolveTurnStartingStatus({
      starting,
      worktreeSetupPhase: setupPhase,
      worktreeCreatedAt: createdAt,
      fallbackStartedAtMs: messageTimestamp,
      projectName,
      nowMs: Date.now(),
    });
    return status?.kind === 'setup'
      ? {
          ...(status.projectName ? { projectName: status.projectName } : {}),
          startedAtMs: status.startedAtMs,
        }
      : undefined;
  }, [createdAt, messageTimestamp, projectName, setupPhase, starting]);
}

function openScheduleWorkflow(scheduled: ScheduledQueuedMessage): void {
  if (scheduled.workflowPipelineId === undefined) return;
  useNavigationStore.getState().openWorkflowEdit({
    kind: 'pipeline',
    pipelineId: scheduled.workflowPipelineId,
  });
}

export function ChatMessageList({
  pagingControls,
  transcriptTurns,
  transcriptMessageOrdinals,
  turnPageId,
  onLoadTurn,
  turnLoading,
  turnError,
  messages,
  loadedBytesEstimate = 0,
  pendingTurnTimerId,
  startingTurnUserMessageId,
  startingTurnPresentationKey,
  waitingForApproval = false,
  queuedMessages,
  chatId,
  agentUsage,
  turnDiffs,
  memoryByMessageId,
  onClearQueuedMessage,
  onForceQueuedMessage,
  onEditQueuedMessage,
  editingQueuedMessageIndex,
  pendingQueuedMessageEditId,
  onResetToPoint,
  targetOverride: targetOverrideProp,
  archivedContainerId,
  standaloneHistory,
  hideBranchActions = false,
  detachedFromWorkspace = false,
  containerRef,
  searchActive = false,
  canonicalSearch = false,
  searchSelection,
  materializeAllTranscriptItems = false,
  suppressAutoScroll = false,
  scheduledMessages = [],
  onEditScheduledMessage,
  onClearScheduledMessage,
  onSendScheduledMessageNow,
  editingScheduledMessageId = null,
  runningScheduledMessageIds,
  enableForkedFromLink = false,
  composerBelow = false,
}: {
  pagingControls?: ReactNode;
  transcriptTurns?: TranscriptTurnSummary[];
  transcriptMessageOrdinals?: Readonly<Record<string, number>>;
  turnPageId?: string | null;
  onLoadTurn?: (id: string) => void | Promise<void>;
  turnLoading?: boolean;
  turnError?: string | null;
  messages: ChatMessage[];
  loadedBytesEstimate?: number;
  pendingTurnTimerId?: string;
  startingTurnUserMessageId?: string;
  startingTurnPresentationKey?: string;
  waitingForApproval?: boolean;
  queuedMessages: QueuedChatMessage[];
  chatId: string;
  agentUsage?: Record<string, AgentUsage>;
  turnDiffs?: Record<string, TurnDiffData>;
  memoryByMessageId?: Record<string, AppliedOrgMemoryTurn>;
  onClearQueuedMessage?: (index: number) => void;
  onForceQueuedMessage?: (index: number) => void;
  onEditQueuedMessage?: (index: number, message?: QueuedChatMessage) => void;
  editingQueuedMessageIndex?: number;
  pendingQueuedMessageEditId?: string;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  targetOverride?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  };
  hideBranchActions?: boolean;
  detachedFromWorkspace?: boolean;
  containerRef?: RefObject<HTMLDivElement | null>;
  searchActive?: boolean;
  canonicalSearch?: boolean;
  searchSelection?: TranscriptSearchSelection | null;
  materializeAllTranscriptItems?: boolean;
  suppressAutoScroll?: boolean;
  scheduledMessages?: ScheduledQueuedMessage[];
  onEditScheduledMessage?: (automationId: string) => void;
  onClearScheduledMessage?: (automationId: string) => void;
  onSendScheduledMessageNow?: (automationId: string) => void;
  editingScheduledMessageId?: string | null;
  runningScheduledMessageIds?: ReadonlySet<string>;
  enableForkedFromLink?: boolean;
  composerBelow?: boolean;
}): JSX.Element {
  const oneTimeScheduledMessages = useMemo(
    (): ScheduledQueuedMessage[] =>
      scheduledMessages.filter(
        (scheduled) => scheduled.scheduleKind === 'one_time',
      ),
    [scheduledMessages],
  );
  const transcriptMessageIds = useMemo(
    () => messages.map((message) => message.id),
    [messages],
  );
  const renderedTranscriptIdentityRef = useRef<{
    chatId: string;
    messageIds: readonly string[];
  } | null>(null);
  const preMutationAnchorRef = useRef<TranscriptMessageAnchor | null>(null);
  const pendingTranscriptAnchorRef = useRef<TranscriptMessageAnchor | null>(
    null,
  );
  const userScrollVersionRef = useRef(0);
  const anyQueuedEditOpen =
    editingQueuedMessageIndex !== undefined ||
    pendingQueuedMessageEditId !== undefined ||
    (editingScheduledMessageId !== null &&
      oneTimeScheduledMessages.some(
        (scheduled) => scheduled.automationId === editingScheduledMessageId,
      ));
  const scrollRef = useRef<HTMLDivElement>(null);
  const performanceFrameQueueRef =
    useRef<TranscriptPerformanceFrameQueue | null>(null);
  if (__CANOPY_E2E__ && performanceFrameQueueRef.current === null)
    performanceFrameQueueRef.current = createTranscriptPerformanceFrameQueue();
  const pageViewportRef = useRef({ height: 0, top: 0 });
  const contentRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const lastScrollTargetRef = useRef<ChatScrollPositionTarget | null>(null);
  const activeScrollTargetRef = useRef<ChatScrollPositionTarget>(chatId);
  const pendingScrollTopRef = useRef<number | null>(null);
  const observedViewportHeightRef = useRef<number | null>(null);
  const lastSavedScrollSourceRef = useRef<'user' | 'programmatic' | null>(null);
  const isApplyingScrollRef = useRef(false);
  const lastAppliedScrollTopRef = useRef<number | null>(null);
  const releaseScrollGuardFrameRef = useRef<number | null>(null);
  const targetOverrideProjectId = targetOverrideProp?.projectId;
  const targetOverrideWorktreeId = targetOverrideProp?.worktreeId;
  const targetOverrideChatId = targetOverrideProp?.chatId;
  const readOnlyScope = useWorkspaceIsReadOnly();
  const targetOverride = useMemo(
    () =>
      targetOverrideProjectId !== undefined &&
      targetOverrideWorktreeId !== undefined &&
      targetOverrideChatId !== undefined
        ? {
            projectId: targetOverrideProjectId,
            worktreeId: targetOverrideWorktreeId,
            chatId: targetOverrideChatId,
          }
        : undefined,
    [targetOverrideChatId, targetOverrideProjectId, targetOverrideWorktreeId],
  );
  const outputProjectId = useChatStore(
    (state) => targetOverride?.projectId ?? state.selectedWorktree?.projectId,
  );
  const outputWorktreeId = useChatStore(
    (state) => targetOverride?.worktreeId ?? state.selectedWorktree?.worktreeId,
  );
  const outputWorktreeKey =
    outputProjectId && outputWorktreeId
      ? `${outputProjectId}/${outputWorktreeId}`
      : undefined;
  const waitingDelegationIds = useChatStore(
    useShallow((state) => {
      if (!outputWorktreeKey) return EMPTY_WAITING_DELEGATION_IDS;
      return (
        state.worktreeChats[outputWorktreeKey]?.tabs.find(
          (tab) => tab.id === chatId,
        )?.waitingDelegationIds ?? EMPTY_WAITING_DELEGATION_IDS
      );
    }),
  );
  const waitingDelegations = useMemo<ReadonlySet<string>>(
    () => new Set(waitingDelegationIds),
    [waitingDelegationIds],
  );
  const pairedToolOutputServed =
    usePairedToolOutputReads(outputProjectId ?? '') === 'served';
  const localReadToolOutput = useMemo<ToolOutputReader | null>(
    () =>
      outputProjectId &&
      outputWorktreeId &&
      chatId &&
      !isPairedComputerId(outputProjectId)
        ? async (identity, offset, signal): Promise<ChatToolOutputResponse> => {
            if (identity.kind !== 'reference')
              throw new Error("Couldn't load full output in this view.");
            const { messageId, toolUseId, reference } = identity;
            signal.throwIfAborted();
            const requestId = crypto.randomUUID();
            const cancel = (): void => {
              void window.api.chat
                .cancelToolOutput({ requestId })
                .catch(() => undefined);
            };
            signal.addEventListener('abort', cancel, { once: true });
            try {
              return await window.api.chat.readToolOutput({
                projectId: outputProjectId,
                worktreeId: outputWorktreeId,
                chatId,
                messageId,
                toolUseId,
                requestId,
                archivedContainerId,
                standaloneHistory,
                reference,
                offset,
                limit: 65536,
              });
            } finally {
              signal.removeEventListener('abort', cancel);
            }
          }
        : null,
    [
      outputProjectId,
      outputWorktreeId,
      chatId,
      archivedContainerId,
      standaloneHistory,
    ],
  );
  const readToolOutput = useMemo<ToolOutputReader | null>(
    () =>
      outputProjectId &&
      outputWorktreeId &&
      chatId &&
      isPairedComputerId(outputProjectId)
        ? pairedToolOutputReader(
            pairedToolOutputServed &&
              !archivedContainerId &&
              !standaloneHistory,
            {
              projectId: outputProjectId,
              worktreeId: outputWorktreeId,
              chatId,
            },
          )
        : localReadToolOutput,
    [
      outputProjectId,
      outputWorktreeId,
      chatId,
      archivedContainerId,
      standaloneHistory,
      pairedToolOutputServed,
      localReadToolOutput,
    ],
  );
  const chatVisualsKey =
    outputProjectId &&
    !isBotProjectId(outputProjectId) &&
    !isPairedComputerId(outputProjectId) &&
    outputWorktreeId &&
    chatId &&
    !archivedContainerId &&
    !standaloneHistory
      ? desktopChatVisualsKey({
          projectId: outputProjectId,
          worktreeId: outputWorktreeId,
          chatId,
        })
      : null;
  const shareHostAvailable = useArtifactShareHostAvailable();
  const pairedChatVisualsServed =
    usePairedChatVisualReads(outputProjectId ?? '') === 'served';
  const chatVisualHost = useMemo(() => {
    if (!outputProjectId || !outputWorktreeId || !chatId) return null;
    const scope = {
      projectId: outputProjectId,
      worktreeId: outputWorktreeId,
      chatId,
    };
    if (isPairedComputerId(outputProjectId)) {
      const readRange = pairedVisualRangeReader(
        pairedChatVisualsServed && !archivedContainerId && !standaloneHistory,
        scope,
      );
      return readRange ? createDesktopChatVisualHost(scope, readRange) : null;
    }
    return isBotProjectId(outputProjectId)
      ? null
      : createDesktopChatVisualHost(
          { ...scope, archivedContainerId, standaloneHistory },
          undefined,
          undefined,
          { expandInPanel: chatVisualsKey !== null, share: shareHostAvailable },
        );
  }, [
    outputProjectId,
    outputWorktreeId,
    chatId,
    archivedContainerId,
    standaloneHistory,
    chatVisualsKey,
    shareHostAvailable,
    pairedChatVisualsServed,
  ]);
  const chatVisualOwners = useMemo(
    () =>
      chatVisualsKey === null ? [] : collectDesktopChatVisualOwners(messages),
    [chatVisualsKey, messages],
  );
  useChatVisualsPublisher(chatVisualsKey, chatVisualOwners, chatVisualHost);
  const delegationTranscriptSource = useMemo<DelegationTranscriptSource | null>(
    () =>
      resolveDelegationTranscriptSource({
        projectId: outputProjectId,
        worktreeId: outputWorktreeId,
        chatId,
        archivedContainerId,
        standaloneHistory,
      }),
    [
      outputProjectId,
      outputWorktreeId,
      chatId,
      archivedContainerId,
      standaloneHistory,
    ],
  );
  const suppressAutoScrollRef = useRef(suppressAutoScroll);
  suppressAutoScrollRef.current = suppressAutoScroll;
  const [scrollButtonVisibility] = useState(createScrollButtonVisibility);
  const [retainedInteractionKeys, setRetainedInteractionKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const outputlessResumes = useMemo(() => {
    const partialTurns = new Set(
      transcriptTurns?.filter((turn) => turn.before).map((turn) => turn.id),
    );
    if (startingTurnUserMessageId) partialTurns.add(startingTurnUserMessageId);
    return outputlessPersistedAutoResumes(messages, partialTurns);
  }, [messages, startingTurnUserMessageId, transcriptTurns]);
  const automaticResumes = useMemo(
    () => automaticPersistedResumes(messages),
    [messages],
  );
  const creditHold = useMemo(
    () =>
      partitionRecoveredCreditHoldArtifacts(
        omitLegacySetupAnnotations(messages),
      ),
    [messages],
  );
  const framedMessages = useMemo(() => {
    const placedMessages = placeSafetyDenialReceipts(
      creditHold.messages.length === messages.length
        ? messages
        : creditHold.messages,
    );
    const frames = new Map(
      transcriptTurns?.flatMap((turn) =>
        turn.before !== undefined && turn.frameTimer
          ? [[turn.id, turn.frameTimer] as const]
          : [],
      ),
    );
    if (frames.size === 0) return placedMessages;
    let owner: string | undefined;
    for (const message of placedMessages) {
      if (isUserTurnBoundary(message)) owner = message.id;
      if (message.blocks.some((block) => block.type === 'turn_timer') && owner)
        frames.delete(owner);
    }
    return placedMessages.flatMap((message) => {
      const frame = frames.get(message.id);
      return frame ? [message, frame] : [message];
    });
  }, [creditHold.messages, messages, transcriptTurns]);
  const selectedWorktree = useChatStore((s) => s.selectedWorktree);
  const worktreeTarget = detachedFromWorkspace
    ? null
    : (targetOverride ?? selectedWorktree);
  const chatTarget = useMemo(
    (): ChatRenderTarget | null =>
      worktreeTarget
        ? {
            projectId: worktreeTarget.projectId,
            worktreeId: worktreeTarget.worktreeId,
            chatId,
          }
        : null,
    [worktreeTarget, chatId],
  );
  const queuedHeldOn = useQueuedHeldOn(worktreeTarget?.projectId);
  const cloudFileTarget = useMemo(
    () => cloudChatFileTarget(chatTarget),
    [chatTarget],
  );
  const cloudAttachmentInteraction =
    useCloudChatAttachmentInteraction(cloudFileTarget);
  const transcriptFooter = useContext(TranscriptFooterContext);
  const trailingTurnSettled = useChatTabRenderState(
    chatTarget,
    ({ tab, runtime }) =>
      tab !== undefined &&
      tab.kind !== 'file' &&
      localTurnActivity(tab, Date.now(), runtime) === 'idle',
  );
  const compactedTurnIds = useMemo(
    () =>
      new Set(
        transcriptTurns
          ?.filter((turn) => turn.complete && turn.before !== undefined)
          .map((turn) => turn.id),
      ),
    [transcriptTurns],
  );
  const groupedTurns = useIncrementalTurnGroups(
    chatId,
    framedMessages,
    agentUsage,
    trailingTurnSettled,
    compactedTurnIds,
  );
  const turnGroups = useMemo(
    () => liftLiveShareComments(groupedTurns),
    [groupedTurns],
  );
  const primaryBot = usePrimaryPresentationBot(
    worktreeTarget?.projectId ?? null,
  );
  const chatIsPrimary = useChatTabRenderState(
    chatTarget,
    ({ tab }) =>
      tab !== undefined && tab.kind !== 'file' && tab.role === 'primary',
  );
  const botChat = primaryBot !== null;
  const silentRuns = useMemo(
    () => (botChat ? findBotSilentRuns(turnGroups) : NO_SILENT_RUNS),
    [botChat, turnGroups],
  );
  const [openSilentRuns, setOpenSilentRuns] =
    useState<ReadonlySet<string>>(NO_OPEN_SILENT_RUNS);
  const setSilentRunOpen = useCallback(
    (headId: string, open: boolean): void => {
      setOpenSilentRuns((current) => {
        if (current.has(headId) === open) return current;
        const next = new Set(current);
        if (open) next.add(headId);
        else next.delete(headId);
        return next;
      });
    },
    [],
  );
  const continuationDiffOwnerByPrompt = useMemo(
    () => continuationDiffOwners(turnGroups),
    [turnGroups],
  );
  const activeContinuationPrompts = useMemo(
    () => activeContinuationPromptIds(turnGroups),
    [turnGroups],
  );
  const lastTurnGroupIndex = useMemo(() => {
    for (let index = turnGroups.length - 1; index >= 0; index -= 1) {
      if (turnGroups[index]?.kind === 'turn-group') return index;
    }
    return -1;
  }, [turnGroups]);
  const lastForkableTurnGroupIndex = useMemo(
    () => findLastForkableTurnGroupIndex(turnGroups),
    [turnGroups],
  );
  const searchGroupId = useMemo(
    () => searchTurnGroupId(turnGroups, searchSelection),
    [turnGroups, searchSelection],
  );
  const startingTurnSentAt = useMemo(
    () =>
      startingTurnUserMessageId
        ? messages.find((message) => message.id === startingTurnUserMessageId)
            ?.timestamp
        : undefined,
    [messages, startingTurnUserMessageId],
  );
  const startingSetup = useStartingTurnSetup(
    worktreeTarget,
    startingTurnSentAt,
    startingTurnUserMessageId !== undefined,
  );
  const receivingProjectId = worktreeTarget?.projectId;
  const receivingContext = useMemo<AgentSentReceivingContext | undefined>(():
    | AgentSentReceivingContext
    | undefined => {
    if (!receivingProjectId) return undefined;
    const botId = botIdForProjectId(receivingProjectId);
    return botId
      ? { kind: 'bot', botId }
      : { kind: 'project', projectId: receivingProjectId };
  }, [receivingProjectId]);
  useReconcileNativeTaskStops(chatTarget);
  const linkActions = useChatMessageLinkActions(worktreeTarget);
  const lookUpSelection = useMemo(chatMessageLookUpSelection, []);
  const {
    sourceSdkSessionId,
    sourceIsClaudeTerminal,
    lockedHarness,
    forkedFrom,
    selectedRepoId,
    agentArtifactCarryByTurn,
    turnSubmissions,
    inputDelivery,
    terminalPlanDeliveries,
    steeringCapabilities,
    localTurn,
    chatIsOpen,
    tabReadOnly,
    tabProvider,
  } = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab, runtime }) => {
      if (!tab || tab.kind === 'file') {
        return {
          sourceSdkSessionId: undefined,
          sourceIsClaudeTerminal: false,
          lockedHarness: undefined,
          forkedFrom: undefined,
          selectedRepoId: undefined,
          agentArtifactCarryByTurn: undefined,
          turnSubmissions: undefined,
          localTurn: 'idle' as const,
          chatIsOpen: false,
          tabReadOnly: false,
          tabProvider: undefined,
        };
      }
      return {
        sourceSdkSessionId: tab.sdkSessionId,
        sourceIsClaudeTerminal:
          tab.interfaceMode === 'claude-code' ||
          tab.claudeTerminal !== undefined,
        lockedHarness: Array.isArray(tab.messages)
          ? getLockedHarness(tab)
          : undefined,
        forkedFrom: tab.forkedFrom,
        selectedRepoId: tab.selectedRepoId,
        agentArtifactCarryByTurn: tab.agentArtifactCarryByTurn,
        turnSubmissions: tab.turnSubmissions,
        chatIsOpen: true,
        inputDelivery: tab.inputDelivery,
        terminalPlanDeliveries: tab.terminalPlanDeliveries,
        steeringCapabilities: runtime?.steeringCapabilities,
        localTurn: localTurnActivity(tab, Date.now(), runtime),
        tabReadOnly: tab.readOnly === true,
        tabProvider: resolveTabProviderType(tab),
      };
    }),
  );
  const isPairedScope =
    worktreeTarget !== null && isPairedComputerId(worktreeTarget.projectId);
  const startSignInHeldQueue = useSignInQueueHold(
    chatTarget,
    tabProvider,
    !readOnlyScope &&
      !tabReadOnly &&
      worktreeTarget !== null &&
      !isPairedScope &&
      !isWebCoreScope(worktreeTarget.projectId) &&
      localTurn !== 'streaming' &&
      localTurn !== 'dispatching' &&
      queuedMessages.some((message) => message.hostQueueEntryId !== undefined),
  );
  const withPairedTileHost = (node: ReactElement): ReactElement =>
    isPairedScope ? (
      <AgentArtifactTileHostProvider host={PAIRED_AGENT_ARTIFACT_TILE_HOST}>
        {node}
      </AgentArtifactTileHostProvider>
    ) : (
      node
    );
  const subagentEntryActions = useSubagentEntryActionsValue(
    worktreeTarget,
    chatId,
    !readOnlyScope && !isPairedScope && worktreeTarget !== null && chatIsOpen,
  );
  const artifactProjection = useAgentArtifactProjection(
    chatId,
    messages,
    agentArtifactCarryByTurn,
  );
  const activeTurn = useMemo(
    () =>
      [...turnGroups]
        .reverse()
        .find((item) => item.kind === 'turn-group' && !item.isComplete),
    [turnGroups],
  );
  const lastTurnGroup =
    lastTurnGroupIndex >= 0 ? turnGroups[lastTurnGroupIndex] : undefined;
  const carryOwnerUserMessageId =
    activeTurn?.kind === 'turn-group'
      ? activeTurn.userMessage.id
      : lastTurnGroup?.kind === 'turn-group'
        ? lastTurnGroup.userMessage.id
        : '';
  const backgroundProcesses = useActivityStore(
    useShallow((state) =>
      worktreeTarget
        ? state.bgProcesses[
            `${worktreeTarget.projectId}/${worktreeTarget.worktreeId}`
          ]
        : undefined,
    ),
  );
  const activeAgents = useMemo(
    () =>
      selectActiveAgentBlocks(turnGroups, backgroundProcesses ?? [], chatId),
    [turnGroups, backgroundProcesses, chatId],
  );
  const artifactProjectId = worktreeTarget?.projectId;
  const artifactWorktreeId = worktreeTarget?.worktreeId;
  const artifactChatTarget = useMemo(
    () =>
      artifactProjectId !== undefined && artifactWorktreeId !== undefined
        ? {
            projectId: artifactProjectId,
            worktreeId: artifactWorktreeId,
            chatId,
          }
        : undefined,
    [artifactProjectId, artifactWorktreeId, chatId],
  );
  const chatPipelineRuns = useMemo(
    () =>
      Object.values(artifactProjection.byTurn).flatMap((receipts) =>
        receipts.filter(
          (receipt): receipt is PipelineRunArtifactReceiptV1 =>
            receipt.kind === 'pipeline_run',
        ),
      ),
    [artifactProjection.byTurn],
  );
  const liveRunKeys = useLiveAgentRunKeys(
    artifactChatTarget,
    artifactProjection.chatInitiatedPipelineRuns,
    chatPipelineRuns,
  );
  const backgroundWorkChatKey =
    !readOnlyScope &&
    !isPairedScope &&
    !tabReadOnly &&
    chatIsOpen &&
    worktreeTarget !== null
      ? chatBackgroundWorkKey(
          worktreeTarget.projectId,
          worktreeTarget.worktreeId,
          chatId,
        )
      : null;
  const groupedWorkDrawer = useCompactQueue();
  const heldRunKeys = useChatHeldRunKeys(backgroundWorkChatKey);
  const missingRunKeys = useMissingPipelineRunKeys(backgroundWorkChatKey);
  const drawerRunKeys = useMemo((): ReadonlySet<string> => {
    if (backgroundWorkChatKey === null) return NO_RUN_KEYS;
    if (groupedWorkDrawer || heldRunKeys.size === 0) return liveRunKeys;
    const keys = new Set(liveRunKeys);
    heldRunKeys.forEach((key) => {
      if (!missingRunKeys.has(key)) keys.add(key);
    });
    return keys;
  }, [
    backgroundWorkChatKey,
    groupedWorkDrawer,
    heldRunKeys,
    liveRunKeys,
    missingRunKeys,
  ]);
  const placementRef = useRef<AgentActivityPlacement | undefined>(undefined);
  const placement = useMemo(() => {
    const turnIds = turnGroups.flatMap((item) =>
      item.kind === 'turn-group' ? [item.userMessage.id] : [],
    );
    const next = placeAgentActivity(
      artifactProjection.byTurn,
      turnIds,
      drawerRunKeys,
      placementRef.current,
    );
    placementRef.current = next;
    return next;
  }, [artifactProjection.byTurn, drawerRunKeys, turnGroups]);
  const {
    chatQueueEdits,
    chatQueueSteerAndMove,
    chatDeliveryActions,
    chatDeliveryEditTokens,
    delegationStop,
    delegationWorktreeDetails,
  } = useScopeCapabilities({
    projectId: worktreeTarget?.projectId ?? '',
  });
  const canEditQueue = chatQueueEdits !== false;
  const canArrangeQueue = chatQueueSteerAndMove ?? canEditQueue;
  const canStopDelegations =
    !readOnlyScope && worktreeTarget !== null && delegationStop === true;
  const cloudStopTarget = useMemo(
    () =>
      canStopDelegations &&
      worktreeTarget !== null &&
      isWebCoreScope(worktreeTarget.projectId)
        ? {
            projectId: worktreeTarget.projectId,
            worktreeId: worktreeTarget.worktreeId,
            chatId,
          }
        : null,
    [canStopDelegations, chatId, worktreeTarget],
  );
  const delegationIds = useMemo(
    () => selectManagedDelegationIds(turnGroups),
    [turnGroups],
  );
  const cloudDelegations = useCloudDelegationLiveState(
    cloudStopTarget,
    delegationIds,
    {
      parentActive: localTurn === 'streaming' || localTurn === 'dispatching',
      changeKey: `${messages.length}:${activeTurn?.kind === 'turn-group' ? activeTurn.userMessage.id : ''}`,
    },
  );
  const cloudDelegationSnapshots = cloudDelegations?.snapshots ?? null;
  const ownCloudDelegationIds = useMemo(
    () => (cloudStopTarget === null ? null : chatsOwnDelegationIds(messages)),
    [cloudStopTarget, messages],
  );
  const delegationStopState = useMemo(
    () =>
      selectManagedDelegationStopState(
        turnGroups,
        cloudDelegationSnapshots ?? undefined,
      ),
    [cloudDelegationSnapshots, turnGroups],
  );
  useEffect(() => {
    if (backgroundWorkChatKey === null) return;
    publishChatBackgroundRuns(backgroundWorkChatKey, placement.live);
  }, [backgroundWorkChatKey, placement.live]);
  const liveDescendantKey = delegationStopState.withLiveDescendants.join('\n');
  const trayAgents = useMemo(
    () =>
      cloudDelegationSnapshots === null
        ? activeAgents
        : selectActiveAgentBlocks(
            turnGroups,
            backgroundProcesses ?? [],
            chatId,
            cloudDelegationSnapshots,
          ),
    [
      activeAgents,
      backgroundProcesses,
      chatId,
      cloudDelegationSnapshots,
      turnGroups,
    ],
  );
  const backgroundTrayAgentRows = useMemo(
    () =>
      backgroundTrayAgents(trayAgents, backgroundProcesses ?? [], chatId, {
        withLiveDescendants: new Set(
          liveDescendantKey ? liveDescendantKey.split('\n') : [],
        ),
        canStopDelegates: delegationStop === true,
      }),
    [
      trayAgents,
      backgroundProcesses,
      chatId,
      delegationStop,
      liveDescendantKey,
    ],
  );
  useEffect(() => {
    if (backgroundWorkChatKey === null) return;
    publishChatBackgroundAgents(backgroundWorkChatKey, backgroundTrayAgentRows);
  }, [backgroundWorkChatKey, backgroundTrayAgentRows]);
  const stopTargetProjectId = worktreeTarget?.projectId;
  const stopTargetWorktreeId = worktreeTarget?.worktreeId;
  const delegationStopControls =
    useMemo((): ManagedDelegationStopControls | null => {
      if (
        !canStopDelegations ||
        stopTargetProjectId === undefined ||
        stopTargetWorktreeId === undefined
      ) {
        return null;
      }
      return {
        target: {
          projectId: stopTargetProjectId,
          worktreeId: stopTargetWorktreeId,
          chatId,
        },
        withLiveDescendants: new Set(
          liveDescendantKey ? liveDescendantKey.split('\n') : [],
        ),
        worktreeDetails: delegationWorktreeDetails === true,
        ...(cloudDelegations === null
          ? {}
          : {
              liveSnapshots: cloudDelegations.snapshots,
              liveEpochs: cloudDelegations.epochs,
            }),
        ...(ownCloudDelegationIds === null
          ? {}
          : { ownDelegationIds: ownCloudDelegationIds }),
      };
    }, [
      canStopDelegations,
      chatId,
      cloudDelegations,
      delegationWorktreeDetails,
      ownCloudDelegationIds,
      liveDescendantKey,
      stopTargetProjectId,
      stopTargetWorktreeId,
    ]);
  const nativeStopTargetProjectId = worktreeTarget?.projectId;
  const nativeStopTargetWorktreeId = worktreeTarget?.worktreeId;
  const nativeTaskStopControls = useMemo((): NativeTaskStopControls | null => {
    const target = deriveNativeTaskStopTarget({
      readOnly: readOnlyScope,
      target:
        nativeStopTargetProjectId !== undefined &&
        nativeStopTargetWorktreeId !== undefined
          ? {
              projectId: nativeStopTargetProjectId,
              worktreeId: nativeStopTargetWorktreeId,
              chatId,
            }
          : null,
      lockedHarness,
    });
    if (target === null) return null;
    return {
      target,
      onError: (error: unknown): void =>
        reportNativeTaskStopFailure(target, error),
    };
  }, [
    chatId,
    lockedHarness,
    nativeStopTargetProjectId,
    nativeStopTargetWorktreeId,
    readOnlyScope,
  ]);
  const forkDividerIndex = useMemo((): number | null => {
    if (!enableForkedFromLink || !forkedFrom) return null;
    const atId = forkedFrom.atMessageId;
    if (!atId) return -1;
    for (let i = 0; i < turnGroups.length; i += 1) {
      const item = turnGroups[i];
      if (item.kind === 'turn-group') {
        if (
          item.userMessage.id === atId ||
          item.assistantMessages.some((m) => m.id === atId) ||
          item.timerMessage.id === atId ||
          item.foldedTimerIds?.includes(atId) === true
        ) {
          return i;
        }
      } else if (item.message.id === atId) {
        return i;
      }
    }
    return null;
  }, [enableForkedFromLink, forkedFrom, turnGroups]);

  const getQueuedMessageKey = useQueuedMessageKey();
  const compactQueue = useValueHeldWhile(
    useCompactQueue(),
    editingQueuedMessageIndex !== undefined,
  );
  const composerWorkDrawerLink = useComposerWorkDrawerLink();
  const composerWorkDrawer = compactQueue ? composerWorkDrawerLink : null;
  const drawerQueuedCount =
    composerWorkDrawer === null
      ? 0
      : queuedMessages.length -
        (editingQueuedMessageIndex !== undefined &&
        editingQueuedMessageIndex < queuedMessages.length
          ? 1
          : 0);
  const setDrawerQueuedCount = composerWorkDrawerLink?.setQueuedCount;
  useEffect(() => {
    if (!setDrawerQueuedCount) return;
    setDrawerQueuedCount(drawerQueuedCount);
  }, [drawerQueuedCount, setDrawerQueuedCount]);
  useEffect(
    () => (): void => setDrawerQueuedCount?.(0),
    [setDrawerQueuedCount],
  );
  const drawerQueueWaiting =
    composerWorkDrawer !== null &&
    queuedMessages.some(
      (message, index) =>
        index !== editingQueuedMessageIndex &&
        message.waitingReason === 'background_work',
    );
  const setDrawerQueueWaiting =
    composerWorkDrawerLink?.setQueuedWaitingForBackgroundWork;
  useEffect(() => {
    setDrawerQueueWaiting?.(drawerQueueWaiting);
  }, [drawerQueueWaiting, setDrawerQueueWaiting]);
  useEffect(
    () => (): void => setDrawerQueueWaiting?.(false),
    [setDrawerQueueWaiting],
  );
  const invocableInventory = useInvocableInventory(null);
  const invocableMentionIndex = useMemo(
    () =>
      !isPairedScope && invocableInventory.entries.length > 0
        ? invocableMentionIndexFor(invocableInventory.entries)
        : null,
    [invocableInventory.entries, isPairedScope],
  );
  const fileListKey =
    worktreeTarget && !isPairedComputerId(worktreeTarget.projectId)
      ? getWorktreeCacheKey(worktreeTarget.projectId, worktreeTarget.worktreeId)
      : null;
  useRetainFileIndex(fileListKey);
  const { fileIndexEntry, fileIndexError, fileIndexLoading, fetchFileIndex } =
    useFileListStore(
      useShallow((state) => ({
        fileIndexEntry: fileListKey ? state.indexCache[fileListKey] : undefined,
        fileIndexError: fileListKey
          ? state.indexErrors[fileListKey]
          : undefined,
        fileIndexLoading: fileListKey
          ? state.indexLoading.has(fileListKey)
          : false,
        fetchFileIndex: state.fetchFileIndex,
      })),
    );
  useEffect(() => {
    if (
      !worktreeTarget ||
      !fileListKey ||
      !shouldPreloadTranscriptFileIndex(
        messages.length > 0,
        fileIndexEntry,
        fileIndexLoading,
        fileIndexError,
      )
    ) {
      return;
    }
    void fetchFileIndex(worktreeTarget.projectId, worktreeTarget.worktreeId);
  }, [
    fetchFileIndex,
    fileIndexEntry,
    fileIndexError,
    fileIndexLoading,
    fileListKey,
    messages.length,
    worktreeTarget,
  ]);
  const computedFilePathMentionIndex = useMemo(() => {
    const repos = fileIndexEntry?.data.repos ?? [];
    const cwd = getCwdFromFileIndex(repos, selectedRepoId);
    return getFilePathMentionIndex(repos, cwd);
  }, [fileIndexEntry, selectedRepoId]);
  const filePathMentionCacheKey = fileListKey
    ? `${fileListKey}:${selectedRepoId ?? ''}`
    : null;
  const filePathMentionCacheRef = useRef<{
    key: string | null;
    index: FilePathMentionIndex | null;
  }>({ key: null, index: null });
  let filePathMentionIndex = computedFilePathMentionIndex;
  if (filePathMentionCacheRef.current.key !== filePathMentionCacheKey) {
    filePathMentionCacheRef.current = {
      key: filePathMentionCacheKey,
      index: computedFilePathMentionIndex,
    };
  } else if (computedFilePathMentionIndex) {
    filePathMentionCacheRef.current.index = computedFilePathMentionIndex;
  } else {
    filePathMentionIndex = filePathMentionCacheRef.current.index;
  }
  const revertedUserMessageIds = useMemo(
    () => computeRevertedUserMessageIds(messages),
    [messages],
  );
  const isTurnReverted = useCallback(
    (group: TurnGroup): boolean =>
      revertedUserMessageIds.has(
        promptTurnOwnerId(group, continuationDiffOwnerByPrompt),
      ),
    [revertedUserMessageIds, continuationDiffOwnerByPrompt],
  );
  const virtualizationEnabled = useMemo(
    () => shouldVirtualizeTranscript(turnGroups),
    [turnGroups],
  );
  const transcriptKey = `${worktreeTarget?.projectId ?? ''}/${worktreeTarget?.worktreeId ?? ''}/${chatId}`;
  const transcriptRowsMounted = useMountedAfterFirstPaint(
    transcriptKey,
    messages.length >= TRANSCRIPT_ROWS_DEFER_MIN_MESSAGES,
  );
  const pinUserMessages = useContext(PinUserMessagesContext);
  const stickySections = useMemo((): TranscriptStickySection[] => {
    const sections = computeTranscriptStickySections(
      turnGroups,
      revertedUserMessageIds,
      virtualizationEnabled
        ? MAX_VIRTUALIZED_STICKY_SECTION_ITEMS
        : Number.POSITIVE_INFINITY,
    );
    if (
      !startingTurnPresentationKey ||
      startingTurnPresentationKey === startingTurnUserMessageId
    )
      return sections;
    return sections.map((section) =>
      section.key === startingTurnUserMessageId
        ? { ...section, key: startingTurnPresentationKey }
        : section,
    );
  }, [
    turnGroups,
    revertedUserMessageIds,
    virtualizationEnabled,
    startingTurnUserMessageId,
    startingTurnPresentationKey,
  ]);
  const voice = useVoiceFeatures();
  const readAloudItems = useMemo(
    () => readAloudHolders(turnGroups),
    [turnGroups],
  );
  const readingKey = useReadAloudActiveKey(
    voice,
    useCallback(
      (key: string) => readAloudHolder(readAloudItems, key) !== undefined,
      [readAloudItems],
    ),
  );
  const readingItemId = readAloudHolder(readAloudItems, readingKey);
  const readingSectionIndex = useMemo(
    () => sectionIndexOfItem(stickySections, readingItemId),
    [stickySections, readingItemId],
  );
  const isSilentRunOpen = useCallback(
    (run: BotSilentRun): boolean =>
      openSilentRuns.has(run.headId) ||
      (searchGroupId !== undefined &&
        searchGroupId !== null &&
        run.memberIds.includes(searchGroupId)) ||
      (readingItemId !== undefined && run.memberIds.includes(readingItemId)),
    [openSilentRuns, searchGroupId, readingItemId],
  );
  const agentSentRows = useMemo(
    () =>
      agentSentDrawnRows(stickySections, {
        pinUserMessages,
        forkDividerIndex,
        silentRuns,
        silentRunOpen: isSilentRunOpen,
        turnReverted: isTurnReverted,
      }),
    [
      stickySections,
      pinUserMessages,
      forkDividerIndex,
      silentRuns,
      isSilentRunOpen,
      isTurnReverted,
    ],
  );
  const agentSentReceivingContext =
    useAgentSentReceivingContext(receivingContext);
  const agentSentRunsOfRows = useMemo(
    () =>
      agentSentRuns(
        agentSentRows,
        agentSentReceivingContext,
        userMessageCopyText,
      ),
    [agentSentRows, agentSentReceivingContext],
  );
  const readingFooterItemId = readAloudFooterHolder(
    readAloudItems,
    agentSentRunsOfRows,
    readingKey,
  );
  const readingFooterSectionIndex = useMemo(
    () => sectionIndexOfItem(stickySections, readingFooterItemId),
    [stickySections, readingFooterItemId],
  );
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const standaloneWorkCardRows = useMemo(
    () =>
      botsEnabled
        ? stickySections.flatMap((section) => [
            null,
            ...section.items.flatMap((item, offset) => {
              const row =
                item.kind === 'turn-group'
                  ? null
                  : standaloneWorkCardStackRow(item.message);
              return forkDividerIndex === section.startIndex + offset &&
                forkedFrom
                ? [row, null]
                : [row];
            }),
          ])
        : [],
    [botsEnabled, stickySections, forkDividerIndex, forkedFrom],
  );
  const standaloneWorkCardSlots = useWorkCardStackSlots(
    standaloneWorkCardRows,
    botsEnabled,
  );
  const scrollProjectId = worktreeTarget?.projectId;
  const scrollWorktreeId = worktreeTarget?.worktreeId;
  const scrollTarget = useMemo<ChatScrollPositionTarget>(
    () =>
      scrollProjectId && scrollWorktreeId
        ? {
            projectId: scrollProjectId,
            worktreeId: scrollWorktreeId,
            chatId,
          }
        : chatId,
    [chatId, scrollProjectId, scrollWorktreeId],
  );
  const getTranscriptScrollElement = useCallback(
    (): HTMLDivElement | null => scrollRef.current,
    [],
  );
  const getTranscriptItemKey = useCallback(
    (index: number): string => {
      const item = turnGroups[index];
      if (!item) return `transcript-item-${index}`;
      const id =
        item.kind === 'turn-group' ? item.userMessage.id : item.message.id;
      return id === startingTurnUserMessageId
        ? (startingTurnPresentationKey ?? id)
        : id;
    },
    [turnGroups, startingTurnUserMessageId, startingTurnPresentationKey],
  );
  const getStickySectionKey = useCallback(
    (index: number): string =>
      stickySections[index]?.key ?? `transcript-section-${index}`,
    [stickySections],
  );
  const chatPendingQuestions = useChatStore(
    useShallow((s): PendingQuestion[] =>
      Object.values(s.pendingQuestions).filter((pq) => pq.chatId === chatId),
    ),
  );
  const retainedInteractionTargetRef =
    useRef<ChatScrollPositionTarget>(scrollTarget);
  useEffect(() => {
    if (retainedInteractionTargetRef.current === scrollTarget) return;
    retainedInteractionTargetRef.current = scrollTarget;
    setRetainedInteractionKeys(new Set());
  }, [scrollTarget]);
  const retainedInteractionIndexes = useMemo((): number[] => {
    const hasPendingQuestion = chatPendingQuestions.some(
      (question) => question.answeredAt === undefined,
    );
    if (retainedInteractionKeys.size === 0 && !hasPendingQuestion) return [];
    const pendingQuestionIds = new Set(
      chatPendingQuestions
        .filter((question) => question.answeredAt === undefined)
        .map((question) => question.requestId),
    );
    const pendingToolUseIds = new Set(
      chatPendingQuestions.flatMap((question) =>
        question.answeredAt === undefined && question.toolUseId
          ? [question.toolUseId]
          : [],
      ),
    );
    const hasUncorrelatedPendingQuestion = chatPendingQuestions.some(
      (question) =>
        question.answeredAt === undefined && question.toolUseId === undefined,
    );
    const indexes: number[] = [];
    for (let index = 0; index < stickySections.length; index += 1) {
      const section = stickySections[index];
      const messages = section.items.flatMap((item) =>
        item.kind === 'turn-group'
          ? [item.userMessage, ...item.assistantMessages, item.timerMessage]
          : [item.message],
      );
      const containsPendingQuestion = messages.some((message) =>
        message.blocks.some(
          (block) =>
            (block.type === 'text' &&
              block.asyncQuestion !== undefined &&
              pendingQuestionIds.has(block.asyncQuestion.requestId)) ||
            (block.type === 'tool_use' &&
              block.result === undefined &&
              isAskUserQuestionToolName(block.toolName) &&
              (hasUncorrelatedPendingQuestion ||
                pendingToolUseIds.has(block.toolUseId))),
        ),
      );
      if (containsPendingQuestion || retainedInteractionKeys.has(section.key)) {
        indexes.push(index);
      }
    }
    return indexes;
  }, [chatPendingQuestions, retainedInteractionKeys, stickySections]);
  const materializeTranscriptItems =
    (searchActive && !canonicalSearch) || materializeAllTranscriptItems;
  const allTranscriptIndexes = useMemo(
    (): number[] =>
      Array.from({ length: stickySections.length }, (_, index) => index),
    [stickySections.length],
  );
  const initialTranscriptMeasurements = useMemo(
    (): VirtualItem[] =>
      getSavedChatScrollPosition(scrollTarget)?.measurements ?? [],
    [scrollTarget],
  );
  const savedTranscriptMeasurementKeys = useMemo(
    (): ReadonlySet<VirtualItem['key']> =>
      getSavedChatScrollPosition(scrollTarget)?.atBottom === true
        ? NO_SAVED_TRANSCRIPT_MEASUREMENT_KEYS
        : new Set(initialTranscriptMeasurements.map((item) => item.key)),
    [initialTranscriptMeasurements, scrollTarget],
  );
  const isTranscriptSectionMeasured = useCallback(
    (index: number): boolean =>
      savedTranscriptMeasurementKeys.has(getStickySectionKey(index)),
    [getStickySectionKey, savedTranscriptMeasurementKeys],
  );
  const mountedTranscriptSectionsRef = useRef<{
    target: ChatScrollPositionTarget;
    indexes: ReadonlySet<number>;
  } | null>(null);
  const [transcriptOverscanPass, setTranscriptOverscanPass] = useState(0);
  const [transcriptAnchorSectionIndex, setTranscriptAnchorSectionIndex] =
    useState<number | null>(null);
  const transcriptVirtualizerRef = useRef<Virtualizer<
    HTMLDivElement,
    Element
  > | null>(null);
  const transcriptOverscanRef = useRef<{
    target: ChatScrollPositionTarget;
    startIndex: number;
    endIndex: number;
    limits: TranscriptOverscanLimits;
  } | null>(null);
  const transcriptOverscanLimitsFor = useCallback(
    (
      range: Range,
      target: ChatScrollPositionTarget,
      scrollTop?: number,
    ): TranscriptOverscanLimits => {
      const virtualizer = transcriptVirtualizerRef.current;
      if (!virtualizer) {
        return { before: range.overscan, after: range.overscan };
      }
      const height = virtualizer.scrollRect?.height ?? 0;
      const top = Math.max(
        0,
        Math.min(
          scrollTop ?? virtualizer.scrollOffset ?? 0,
          virtualizer.getTotalSize() - height,
        ),
      );
      const limits = transcriptOverscanLimits(range, { top, height }, (index) =>
        index >= 0 && index < range.count
          ? virtualizer.measurementsCache[index]
          : undefined,
      );
      const granted = transcriptOverscanRef.current;
      if (
        granted?.target !== target ||
        granted.startIndex !== range.startIndex ||
        granted.endIndex !== range.endIndex
      ) {
        return limits;
      }
      return {
        before: Math.max(limits.before, granted.limits.before),
        after: Math.max(limits.after, granted.limits.after),
      };
    },
    [],
  );
  const extractTranscriptRange = useCallback(
    (range: Range): number[] => {
      if (materializeTranscriptItems) return allTranscriptIndexes;
      const mountedSections = mountedTranscriptSectionsRef.current;
      const indexes = new Set(
        progressiveTranscriptRange(
          range,
          mountedSections?.target === scrollTarget
            ? mountedSections.indexes
            : NO_MOUNTED_TRANSCRIPT_SECTIONS,
          isTranscriptSectionMeasured,
          transcriptOverscanLimitsFor(range, scrollTarget),
        ),
      );
      if (searchSelection)
        stickySections.forEach((section, index) => {
          if (
            section.items.some((item) =>
              item.kind === 'turn-group'
                ? item.userMessage.id === searchGroupId
                : item.message.id === searchSelection.messageId,
            )
          )
            indexes.add(index);
        });
      for (const index of retainedInteractionIndexes) {
        indexes.add(index);
      }
      if (readingSectionIndex >= 0) indexes.add(readingSectionIndex);
      if (readingFooterSectionIndex >= 0)
        indexes.add(readingFooterSectionIndex);
      if (transcriptAnchorSectionIndex !== null) {
        indexes.add(transcriptAnchorSectionIndex);
      }
      return transcriptIndexesInRange(indexes, range.count);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      searchSelection,
      searchGroupId,
      stickySections,
      allTranscriptIndexes,
      materializeTranscriptItems,
      retainedInteractionIndexes,
      readingSectionIndex,
      readingFooterSectionIndex,
      isTranscriptSectionMeasured,
      scrollTarget,
      transcriptOverscanLimitsFor,
      transcriptOverscanPass,
      transcriptAnchorSectionIndex,
    ],
  );
  const retainInteractiveTranscriptItem = useCallback(
    (index: number): void => {
      const key = getStickySectionKey(index);
      setRetainedInteractionKeys((current) => {
        if (current.has(key)) return current;
        const next = new Set(current);
        next.add(key);
        return next;
      });
    },
    [getStickySectionKey],
  );
  const initialTranscriptOffset = useMemo((): number => {
    const saved = getSavedChatScrollPosition(scrollTarget);
    if (!saved) return Number.MAX_SAFE_INTEGER;
    return saved.atBottom ? Number.MAX_SAFE_INTEGER : saved.top;
  }, [scrollTarget]);
  const pendingChatTurnFocus = useNavigationStore(
    (s) => s.pendingChatTurnFocus,
  );
  const canShowTail =
    !virtualizationEnabled &&
    trailingTurnSettled &&
    !materializeTranscriptItems &&
    !searchActive &&
    !pendingChatTurnFocus &&
    readingItemId === undefined &&
    retainedInteractionIndexes.length === 0 &&
    !botChat &&
    stickySections.length > MAX_OPENING_SECTIONS &&
    initialTranscriptOffset === Number.MAX_SAFE_INTEGER;
  const tailStart = canShowTail
    ? transcriptTailStarts.get(turnGroups)
    : undefined;
  const tailFillsViewport = useCallback((): boolean => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return false;
    const height = viewport.clientHeight;
    return height > 0 && content.clientHeight >= height;
  }, []);
  const fullPageMounted = useMountedAfterFirstPaint(
    transcriptKey,
    tailStart !== undefined,
    { waiting: !transcriptRowsMounted, canDefer: tailFillsViewport },
  );
  const showingTail = transcriptRowsMounted && !fullPageMounted;
  const renderedSections = showingTail
    ? stickySections.slice(tailStart)
    : stickySections;
  const rememberTail = useEffectEvent(
    (el: HTMLElement, height: number): void => {
      if (!transcriptRowsMounted || !fullPageMounted || !canShowTail) return;
      const start = measureTranscriptTail(el, height, stickySections.length);
      if (start !== undefined) transcriptTailStarts.set(turnGroups, start);
      else transcriptTailStarts.delete(turnGroups);
    },
  );
  const estimateTranscriptSectionSize = useCallback(
    (index: number): number =>
      estimateTranscriptSectionHeight(stickySections[index]?.items ?? []),
    [stickySections],
  );
  const initialTranscriptRect = useMemo(
    (): TranscriptViewportRect =>
      recalledTranscriptViewportRect(scrollTarget) ??
      NO_TRANSCRIPT_VIEWPORT_RECT,
    [scrollTarget],
  );
  const transcriptVirtualizer = useVirtualizer({
    count: virtualizationEnabled ? stickySections.length : 0,
    getScrollElement: getTranscriptScrollElement,
    estimateSize: estimateTranscriptSectionSize,
    getItemKey: getStickySectionKey,
    rangeExtractor: extractTranscriptRange,
    overscan: TRANSCRIPT_OVERSCAN_ITEMS,
    initialMeasurementsCache: initialTranscriptMeasurements,
    initialOffset: initialTranscriptOffset,
    initialRect: initialTranscriptRect,
    anchorTo: 'end',
    useAnimationFrameWithResizeObserver: true,
  });
  useLayoutEffect(() => {
    transcriptVirtualizerRef.current = transcriptVirtualizer;
  }, [transcriptVirtualizer]);
  const growTranscriptOverscan = useCallback(
    (scrollTop: number): void => {
      const granted = transcriptOverscanRef.current;
      const range = transcriptVirtualizerRef.current?.range;
      if (
        !granted ||
        !range ||
        range.startIndex !== granted.startIndex ||
        range.endIndex !== granted.endIndex
      ) {
        return;
      }
      const limits = transcriptOverscanLimitsFor(
        {
          startIndex: range.startIndex,
          endIndex: range.endIndex,
          overscan: TRANSCRIPT_OVERSCAN_ITEMS,
          count: transcriptVirtualizerRef.current?.options.count ?? 0,
        },
        granted.target,
        scrollTop,
      );
      if (
        limits.before <= granted.limits.before &&
        limits.after <= granted.limits.after
      ) {
        return;
      }
      transcriptOverscanRef.current = { ...granted, limits };
      setTranscriptOverscanPass((pass) => pass + 1);
    },
    [transcriptOverscanLimitsFor],
  );
  const [positionedScrollTarget, setPositionedScrollTarget] =
    useState(scrollTarget);
  if (positionedScrollTarget !== scrollTarget) {
    setPositionedScrollTarget(scrollTarget);
    transcriptVirtualizer.scrollOffset = null;
  }
  const measureTranscriptElement = useCallback(
    (element: HTMLDivElement | null): void => {
      const finishPerformanceStage = beginTranscriptPerformanceStage(
        'virtual_measure',
        { elements: element ? 1 : 0 },
      );
      transcriptVirtualizer.measureElement(element);
      finishPerformanceStage();
    },
    [transcriptVirtualizer],
  );
  const transcriptTotalSize = transcriptVirtualizer.getTotalSize();
  const transcriptMeasurementSnapshotRef = useRef<{
    target: ChatScrollPositionTarget;
    measurements: VirtualItem[];
  } | null>(null);
  useLayoutEffect(() => {
    if (!virtualizationEnabled) return;
    transcriptMeasurementSnapshotRef.current = {
      target: scrollTarget,
      measurements: transcriptVirtualizer.takeSnapshot(),
    };
  }, [
    scrollTarget,
    transcriptTotalSize,
    transcriptVirtualizer,
    virtualizationEnabled,
  ]);

  const updateScrollState = useCallback(
    (el: HTMLElement): void => {
      const nearBottom = isNearBottom(el);
      isNearBottomRef.current = nearBottom;
      scrollButtonVisibility.set(!nearBottom);
    },
    [scrollButtonVisibility],
  );

  const updateStickyHeadState = useCallback((el: HTMLElement): void => {
    const sections = el.querySelectorAll<HTMLElement>(
      '[data-chat-sticky-section]',
    );
    const finishPerformanceStage = beginTranscriptPerformanceStage(
      'sticky_geometry',
      { sections: sections.length },
    );
    const changes: { fade: HTMLElement; stuck: boolean }[] = [];
    sections.forEach((section) => {
      const header = section.querySelector<HTMLElement>(
        '[data-testid="sticky-user-message"]',
      );
      if (!header) return;
      const stuck =
        header.getBoundingClientRect().top >
        section.getBoundingClientRect().top + 1;
      const fade = header.querySelector<HTMLElement>('[data-sticky-fade]');
      if (fade && fade.hasAttribute('data-stuck') !== stuck) {
        changes.push({ fade, stuck });
      }
    });
    for (const { fade, stuck } of changes) {
      fade.toggleAttribute('data-stuck', stuck);
    }
    finishPerformanceStage();
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) updateStickyHeadState(el);
  }, [stickySections, updateStickyHeadState]);

  const applyScrollTop = useCallback(
    (el: HTMLElement, top: number): void => {
      isApplyingScrollRef.current = true;
      el.scrollTop = top;
      lastAppliedScrollTopRef.current = el.scrollTop;
      updateScrollState(el);
      if (releaseScrollGuardFrameRef.current !== null) {
        cancelAnimationFrame(releaseScrollGuardFrameRef.current);
      }
      releaseScrollGuardFrameRef.current = requestAnimationFrame(() => {
        releaseScrollGuardFrameRef.current = null;
        isApplyingScrollRef.current = false;
      });
    },
    [updateScrollState],
  );

  const captureTranscriptAnchor = (
    nextMessageIds: readonly string[],
  ): TranscriptMessageAnchor | null => {
    const el = scrollRef.current;
    if (!el || isNearBottomRef.current) return null;
    const survivingIds = new Set(nextMessageIds);
    const viewport = el.getBoundingClientRect();
    const rows = el.querySelectorAll<HTMLElement>('[data-chat-message-id]');
    for (const row of Array.from(rows)) {
      const messageId = row.dataset.chatMessageId;
      if (!messageId || !survivingIds.has(messageId)) continue;
      if (row.closest('[data-sticky-user-message-id]')) continue;
      const rect = row.getBoundingClientRect();
      if (rect.height === 0) continue;
      if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      return {
        chatId,
        messageId,
        offset: rect.top - viewport.top,
        scrollTarget,
        scrollVersion: userScrollVersionRef.current,
      };
    }
    return null;
  };

  const renderedTranscript = renderedTranscriptIdentityRef.current;
  if (
    renderedTranscript?.chatId === chatId &&
    !sameMessageOrder(renderedTranscript.messageIds, transcriptMessageIds)
  ) {
    const pendingAnchor = pendingTranscriptAnchorRef.current;
    preMutationAnchorRef.current =
      pendingAnchor?.chatId === chatId &&
      pendingAnchor.scrollTarget === scrollTarget &&
      pendingAnchor.scrollVersion === userScrollVersionRef.current &&
      transcriptMessageIds.includes(pendingAnchor.messageId)
        ? pendingAnchor
        : captureTranscriptAnchor(transcriptMessageIds);
  }

  useLayoutEffect(() => {
    const previous = renderedTranscriptIdentityRef.current;
    const changedOrder =
      previous?.chatId === chatId &&
      !sameMessageOrder(previous.messageIds, transcriptMessageIds);
    const candidate = changedOrder ? preMutationAnchorRef.current : null;
    preMutationAnchorRef.current = null;
    renderedTranscriptIdentityRef.current = {
      chatId,
      messageIds: transcriptMessageIds,
    };

    if (
      candidate &&
      candidate.chatId === chatId &&
      candidate.scrollTarget === scrollTarget &&
      candidate.scrollVersion === userScrollVersionRef.current &&
      !isNearBottomRef.current
    ) {
      const sectionIndex = stickySections.findIndex((section) =>
        stickySectionContainsMessage(section, candidate.messageId),
      );
      const restoreAnchor = (): boolean => {
        const el = scrollRef.current;
        const row = Array.from(
          contentRef.current?.querySelectorAll<HTMLElement>(
            '[data-chat-message-id]',
          ) ?? [],
        ).find(
          (element) => element.dataset.chatMessageId === candidate.messageId,
        );
        if (!el || !row) return false;
        const offset =
          row.getBoundingClientRect().top - el.getBoundingClientRect().top;
        applyScrollTop(el, el.scrollTop + offset - candidate.offset);
        return true;
      };
      if (sectionIndex >= 0 && virtualizationEnabled) {
        setTranscriptAnchorSectionIndex(sectionIndex);
        pendingTranscriptAnchorRef.current = candidate;
        const finishRestore = (): void => {
          if (pendingTranscriptAnchorRef.current === candidate)
            pendingTranscriptAnchorRef.current = null;
          setTranscriptAnchorSectionIndex(null);
        };
        const restoreMountedAnchor = (remainingFrames: number): void => {
          requestAnimationFrame(() => {
            if (
              candidate.scrollTarget !== activeScrollTargetRef.current ||
              candidate.scrollVersion !== userScrollVersionRef.current ||
              isNearBottomRef.current ||
              restoreAnchor() ||
              remainingFrames === 0
            ) {
              finishRestore();
              return;
            }
            restoreMountedAnchor(remainingFrames - 1);
          });
        };
        restoreMountedAnchor(4);
      } else if (sectionIndex >= 0) {
        restoreAnchor();
      }
    }
  }, [
    applyScrollTop,
    chatId,
    messages,
    scrollTarget,
    stickySections,
    transcriptMessageIds,
    transcriptVirtualizer,
    virtualizationEnabled,
  ]);

  const pinToBottom = useCallback(
    (el: HTMLElement, persist = true): void => {
      applyScrollTop(el, el.scrollHeight);
      if (persist) {
        saveChatScrollPosition(
          activeScrollTargetRef.current,
          el.scrollTop,
          undefined,
          true,
        );
        lastSavedScrollSourceRef.current = 'programmatic';
      }
    },
    [applyScrollTop],
  );

  const restorePendingPosition = useCallback(
    (el: HTMLElement): boolean => {
      const saved = pendingScrollTopRef.current;
      if (saved === null) return false;

      applyScrollTop(el, saved);
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScrollTop >= saved - 1) {
        pendingScrollTopRef.current = null;
      }
      return true;
    },
    [applyScrollTop],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let reapplyAfterAdoption = false;
    let adoptionFrame: number | null = null;
    const reapplyIntendedPosition = (): void => {
      reapplyAfterAdoption = false;
      if (restorePendingPosition(el)) return;
      if (isNearBottomRef.current && !suppressAutoScrollRef.current) {
        pinToBottom(el);
        return;
      }
      const saved = getChatScrollPosition(activeScrollTargetRef.current);
      if (saved !== undefined) applyScrollTop(el, saved);
    };
    const onPanelContentAdopted = (): void => {
      if (el.clientHeight > 0) {
        reapplyIntendedPosition();
        return;
      }
      reapplyAfterAdoption = true;
      if (adoptionFrame !== null) cancelAnimationFrame(adoptionFrame);
      adoptionFrame = requestAnimationFrame(() => {
        adoptionFrame = requestAnimationFrame(() => {
          adoptionFrame = null;
          reapplyAfterAdoption = false;
        });
      });
    };
    const onScroll = (): void => {
      const previousTop = pageViewportRef.current.top;
      pageViewportRef.current = { height: el.scrollHeight, top: el.scrollTop };
      updateStickyHeadState(el);
      growTranscriptOverscan(pageViewportRef.current.top);
      if (
        isApplyingScrollRef.current &&
        el.scrollTop === lastAppliedScrollTopRef.current
      )
        return;
      if (reapplyAfterAdoption && el.clientHeight > 0) {
        reapplyIntendedPosition();
        return;
      }
      pendingScrollTopRef.current = null;
      const following = followsBottomAfterScroll({
        following: isNearBottomRef.current,
        previousTop,
        top: el.scrollTop,
        nearBottom: isNearBottom(el),
      });
      isNearBottomRef.current = following;
      scrollButtonVisibility.set(!following);
      userScrollVersionRef.current += 1;
      saveChatScrollPosition(
        activeScrollTargetRef.current,
        el.scrollTop,
        undefined,
        isNearBottomRef.current,
      );
      lastSavedScrollSourceRef.current = 'user';
    };
    const onResize = (): void => {
      const finishPerformanceStage =
        beginTranscriptPerformanceStage('resize_observer');
      const viewportHeight = el.clientHeight;
      pageViewportRef.current = { height: el.scrollHeight, top: el.scrollTop };
      observedViewportHeightRef.current = viewportHeight;
      if (viewportHeight === 0) {
        finishPerformanceStage({ collapsed: 1 });
        return;
      }
      rememberTail(el, viewportHeight);
      rememberTranscriptViewportRect(activeScrollTargetRef.current, {
        width: el.offsetWidth,
        height: el.offsetHeight,
      });
      updateStickyHeadState(el);
      growTranscriptOverscan(pageViewportRef.current.top);
      if (reapplyAfterAdoption) {
        reapplyIntendedPosition();
        finishPerformanceStage({ restored: 1 });
        return;
      }
      if (restorePendingPosition(el)) {
        finishPerformanceStage({ restored: 1 });
        return;
      }
      if (isNearBottomRef.current && !suppressAutoScrollRef.current) {
        pinToBottom(el);
        finishPerformanceStage({ pinned: 1 });
        return;
      }
      updateScrollState(el);
      finishPerformanceStage();
    };
    const panelContentHost = el.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    panelContentHost?.addEventListener(
      PANEL_CONTENT_ADOPTED_EVENT,
      onPanelContentAdopted,
    );
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(onResize);
    ro.observe(el);
    if (contentRef.current) {
      ro.observe(contentRef.current);
    }
    return (): void => {
      panelContentHost?.removeEventListener(
        PANEL_CONTENT_ADOPTED_EVENT,
        onPanelContentAdopted,
      );
      if (adoptionFrame !== null) cancelAnimationFrame(adoptionFrame);
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
      if (releaseScrollGuardFrameRef.current !== null) {
        cancelAnimationFrame(releaseScrollGuardFrameRef.current);
        releaseScrollGuardFrameRef.current = null;
      }
      isApplyingScrollRef.current = false;
    };
  }, [
    applyScrollTop,
    growTranscriptOverscan,
    pinToBottom,
    restorePendingPosition,
    scrollButtonVisibility,
    updateScrollState,
    updateStickyHeadState,
  ]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    return (): void => {
      const snapshot = transcriptMeasurementSnapshotRef.current;
      const measurements =
        snapshot?.target === scrollTarget ? snapshot.measurements : undefined;
      const saved = getSavedChatScrollPosition(scrollTarget);
      if (
        saved &&
        (pendingScrollTopRef.current !== null ||
          observedViewportHeightRef.current === 0 ||
          lastSavedScrollSourceRef.current === 'user')
      ) {
        if (measurements) {
          saveChatScrollPosition(scrollTarget, saved.top, measurements);
        }
        return;
      }
      if (
        el &&
        !el.closest('.canopy-panel-content[hidden]') &&
        el.clientHeight > 0
      ) {
        saveChatScrollPosition(
          scrollTarget,
          el.scrollTop,
          measurements,
          isNearBottom(el),
        );
      } else if (saved && measurements) {
        saveChatScrollPosition(scrollTarget, saved.top, measurements);
      }
    };
  }, [scrollTarget]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    if (lastScrollTargetRef.current !== scrollTarget) {
      activeScrollTargetRef.current = scrollTarget;
      lastSavedScrollSourceRef.current = null;
      const saved = getSavedChatScrollPosition(scrollTarget);
      if (saved !== undefined && !saved.atBottom) {
        pendingScrollTopRef.current = saved.top;
        restorePendingPosition(el);
      } else {
        pendingScrollTopRef.current = null;
        isNearBottomRef.current = true;
        pinToBottom(el, false);
      }
      lastScrollTargetRef.current = scrollTarget;
    }
  }, [pinToBottom, restorePendingPosition, scrollTarget]);

  const sentPrompts = useMemo((): {
    latest: { id: string; timestamp: number } | null;
    count: number;
  } => {
    let latest: { id: string; timestamp: number } | null = null;
    let count = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== 'user' || message.hidden === true) continue;
      if (
        message.watcherFired !== undefined ||
        (message.userMessageSource !== undefined &&
          message.userMessageSource !== 'human')
      )
        continue;
      latest ??= { id: message.id, timestamp: message.timestamp };
      count += 1;
    }
    return { latest, count };
  }, [messages]);
  const hasTranscriptRows = messages.length > 0;
  const sentQueuedPrompts = useMemo(
    () =>
      queuedMessages.filter(
        (message) =>
          message.watcherFired === undefined &&
          message.queuedHookQueueId === undefined &&
          message.promptSource !== 'automated',
      ),
    [queuedMessages],
  );
  const sentQueuedPromptCount = sentQueuedPrompts.length;
  const sentQueuedPromptIds = useMemo(() => {
    const ids = sentQueuedPrompts.flatMap((message) =>
      message.hostQueueEntryId ? [message.hostQueueEntryId] : [],
    );
    return ids.length === sentQueuedPrompts.length ? ids : undefined;
  }, [sentQueuedPrompts]);
  const sentPromptTrackerRef = useRef<
    | (SentPromptSummary & {
        target: ChatScrollPositionTarget;
        hadTranscriptRows: boolean;
        seenQueuedIds: Set<string>;
      })
    | null
  >(null);
  useLayoutEffect(() => {
    const previous = sentPromptTrackerRef.current;
    const seenQueuedIds =
      previous?.target === scrollTarget
        ? previous.seenQueuedIds
        : new Set<string>();
    const next: SentPromptSummary = {
      latest: sentPrompts.latest,
      promptCount: sentPrompts.count,
      queuedCount: sentQueuedPromptCount,
      queuedIds: sentQueuedPromptIds,
    };
    const sentNewPrompt = previous !== null && detectSentPrompt(previous, next);
    for (const id of sentQueuedPromptIds ?? []) seenQueuedIds.add(id);
    sentPromptTrackerRef.current = {
      ...next,
      target: scrollTarget,
      hadTranscriptRows: hasTranscriptRows,
      seenQueuedIds,
    };
    if (previous?.target !== scrollTarget || !previous.hadTranscriptRows)
      return;
    if (!sentNewPrompt) return;
    const el = scrollRef.current;
    if (!el || suppressAutoScrollRef.current) return;
    pendingScrollTopRef.current = null;
    isNearBottomRef.current = true;
    pinToBottom(el);
  }, [
    hasTranscriptRows,
    pinToBottom,
    scrollTarget,
    sentPrompts,
    sentQueuedPromptCount,
    sentQueuedPromptIds,
  ]);

  const previousPageLayoutRef = useRef<{
    target: ChatScrollPositionTarget;
    messages: typeof messages;
  } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const previous = previousPageLayoutRef.current;
    const prepended =
      previous?.target === scrollTarget &&
      messages.length > previous.messages.length &&
      messages[messages.length - 1]?.id ===
        previous.messages[previous.messages.length - 1]?.id;
    if (prepended && !virtualizationEnabled && !isNearBottomRef.current) {
      const growth = el.scrollHeight - pageViewportRef.current.height;
      if (
        growth > 0 &&
        Math.abs(el.scrollTop - pageViewportRef.current.top) < 1
      )
        applyScrollTop(el, el.scrollTop + growth);
    }
    previousPageLayoutRef.current = {
      target: scrollTarget,
      messages,
    };
  }, [
    applyScrollTop,
    messages,
    scrollTarget,
    transcriptVirtualizer,
    transcriptTotalSize,
    virtualizationEnabled,
  ]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (
      !virtualizationEnabled ||
      !el ||
      pendingScrollTopRef.current !== null ||
      !isNearBottomRef.current ||
      suppressAutoScrollRef.current
    ) {
      return;
    }
    pinToBottom(el);
  }, [pinToBottom, transcriptTotalSize, virtualizationEnabled]);

  const handleScrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, []);

  const jumpToUserMessage = useCallback(
    (element: HTMLElement): void => {
      const el = scrollRef.current;
      if (!el) return;
      const header = element.closest<HTMLElement>(
        '[data-sticky-user-message-id]',
      );
      const userMessageId = header?.dataset.stickyUserMessageId;
      const canonicalSectionIndex = userMessageId
        ? stickySections.findIndex(
            (candidate) =>
              candidate.key === userMessageId &&
              candidate.stickyGroup?.userMessage.id === userMessageId,
          )
        : -1;
      const canonicalSection = userMessageId
        ? Array.from(
            el.querySelectorAll<HTMLElement>('[data-chat-sticky-section]'),
          ).find(
            (candidate) =>
              candidate.dataset.chatStickySection === userMessageId,
          )
        : undefined;
      const closestSection = element.closest<HTMLElement>(
        '[data-chat-sticky-section]',
      );
      const insideHeader = header !== null;

      if (
        insideHeader &&
        userMessageId &&
        !canonicalSection &&
        virtualizationEnabled &&
        canonicalSectionIndex >= 0
      ) {
        focusUserMessageByIdRef.current(userMessageId);
        return;
      }

      const sectionEl = canonicalSection ?? closestSection;
      const target = insideHeader && sectionEl ? sectionEl : element;
      const padding = Number.parseFloat(window.getComputedStyle(el).paddingTop);
      let topInset = Number.isFinite(padding) ? padding : 0;
      if (!insideHeader && sectionEl) {
        const pinnedHeaderHeight = readStickyUserHeight(sectionEl);
        if (pinnedHeaderHeight > 0) {
          topInset += pinnedHeaderHeight + 8;
        }
      }
      const delta =
        target.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        topInset;
      el.scrollTo({ top: el.scrollTop + delta, behavior: 'smooth' });
    },
    [stickySections, virtualizationEnabled],
  );
  const jumpToUserMessageRef = useRef(jumpToUserMessage);
  jumpToUserMessageRef.current = jumpToUserMessage;
  const stableJumpToUserMessage = useCallback((element: HTMLElement): void => {
    jumpToUserMessageRef.current(element);
  }, []);
  const onLoadTurnRef = useRef(onLoadTurn);
  onLoadTurnRef.current = onLoadTurn;
  const stableLoadTurn = useCallback(
    (userMessageId: string): void | Promise<void> =>
      onLoadTurnRef.current?.(userMessageId),
    [],
  );
  const rowLoadHistory = onLoadTurn ? stableLoadTurn : undefined;
  const transcriptTurnById = useMemo(
    () =>
      new Map(
        transcriptTurns?.map((turn): [string, TranscriptTurnSummary] => [
          turn.id,
          turn,
        ]),
      ),
    [transcriptTurns],
  );
  const continuationTurnById = useMemo(
    () => continuationTranscriptTurns(transcriptTurns),
    [transcriptTurns],
  );
  const spanPromptByWake = useMemo(() => {
    const spans = new Map<string, string>();
    let promptId: string | undefined;
    for (const item of turnGroups) {
      if (item.kind !== 'turn-group') continue;
      if (item.userMessage.role === 'user') promptId = item.userMessage.id;
      else if (promptId !== undefined) spans.set(item.userMessage.id, promptId);
    }
    return spans;
  }, [turnGroups]);
  const rowIdsCacheRef = useRef(new Map<string, readonly string[]>());
  const rowIdsByGroup = useMemo(
    () => rowIdsByTurnGroup(framedMessages, turnGroups, rowIdsCacheRef.current),
    [framedMessages, turnGroups],
  );
  const runPromptIdsCacheRef = useRef(new Map<string, readonly string[]>());
  const runPromptIdsByGroup = useMemo(
    () =>
      runPromptIdsByTurnGroup(
        framedMessages,
        rowIdsByGroup,
        runPromptIdsCacheRef.current,
      ),
    [framedMessages, rowIdsByGroup],
  );
  const { promptsWithLaterRuns, recordPromptByGroup } = useMemo(
    () => wakeGroupPromptRuns(turnGroups, runPromptIdsByGroup),
    [turnGroups, runPromptIdsByGroup, framedMessages],
  );
  const indexedRunDenialsCacheRef = useRef(
    new Map<string, IndexedRunDenials>(),
  );
  const indexedRunDenialsByGroup = useMemo(
    () =>
      indexedRunDenialsByTurnGroup(
        runPromptIdsByGroup,
        (promptId) => transcriptTurnById.get(promptId)?.deniedToolUseIds,
        indexedRunDenialsCacheRef.current,
      ),
    [framedMessages, runPromptIdsByGroup, transcriptTurnById],
  );
  const spanFilesByPrompt = useMemo(
    () =>
      new Map(
        (transcriptTurns ?? []).map((turn) => [turn.id, spanTurnFiles(turn)]),
      ),
    [transcriptTurns],
  );

  const turnFocusHighlightRef = useRef<{
    element: HTMLElement;
    timer: number;
  } | null>(null);
  const turnFocusFrameRef = useRef<number | null>(null);

  const [callReveal, setCallReveal] = useState<{
    groupId: string;
    request: { messageId: string };
  } | null>(null);
  const revealRequestRef = useRef<{ messageId: string } | null>(null);

  const clearTurnFocusHighlight = useCallback((): void => {
    const request = revealRequestRef.current;
    if (request !== null) {
      revealRequestRef.current = null;
      setCallReveal((current) =>
        current?.request === request ? null : current,
      );
    }
    const active = turnFocusHighlightRef.current;
    if (active) {
      window.clearTimeout(active.timer);
      delete active.element.dataset.chatTurnFocus;
      delete active.element.dataset.chatCallFocus;
      turnFocusHighlightRef.current = null;
    }
    if (turnFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(turnFocusFrameRef.current);
      turnFocusFrameRef.current = null;
    }
  }, []);

  const revealTargetRef = useRef(scrollTarget);
  useLayoutEffect(() => {
    if (revealTargetRef.current === scrollTarget) return;
    revealTargetRef.current = scrollTarget;
    clearTurnFocusHighlight();
  }, [clearTurnFocusHighlight, scrollTarget]);

  const highlightSectionElement = useCallback(
    (
      element: HTMLElement,
      attribute: 'chatTurnFocus' | 'chatCallFocus' = 'chatTurnFocus',
    ): void => {
      clearTurnFocusHighlight();
      element.dataset[attribute] = 'true';
      const timer = window.setTimeout(() => {
        delete element.dataset[attribute];
        turnFocusHighlightRef.current = null;
      }, CHAT_TURN_FOCUS_HIGHLIGHT_MS);
      turnFocusHighlightRef.current = { element, timer };
    },
    [clearTurnFocusHighlight],
  );

  const findSectionElement = useCallback(
    (sectionKey: string): HTMLElement | undefined => {
      const el = scrollRef.current;
      if (!el) return undefined;
      return Array.from(
        el.querySelectorAll<HTMLElement>('[data-chat-sticky-section]'),
      ).find((candidate) => candidate.dataset.chatStickySection === sectionKey);
    },
    [],
  );

  const openRowContainers = useCallback(
    (holderId: string, messageId: string, opensTurn: boolean): boolean => {
      const run = silentRuns.get(holderId);
      if (!opensTurn && run === undefined) return false;
      isNearBottomRef.current = false;
      if (run !== undefined)
        setOpenSilentRuns((current) =>
          current.has(run.headId) ? current : new Set(current).add(run.headId),
        );
      if (opensTurn) {
        const request = { messageId };
        revealRequestRef.current = request;
        setCallReveal({ groupId: holderId, request });
      }
      return true;
    },
    [silentRuns],
  );

  const locateMessage = (messageId: string): RevealLocation | undefined => {
    const sectionIndex = stickySections.findIndex(
      (candidate) =>
        candidate.key === messageId ||
        stickySectionContainsMessage(candidate, messageId),
    );
    const section = stickySections[sectionIndex];
    if (section === undefined) return undefined;
    const ownerItemId = turnHoldingMessage(section, messageId);
    const holderId = ownerItemId ?? messageId;
    let holderReverted = false;
    for (const item of section.items) {
      if (item.kind !== 'turn-group' || item.userMessage.id !== holderId)
        continue;
      holderReverted = revertedUserMessageIds.has(
        promptTurnOwnerId(item, continuationDiffOwnerByPrompt),
      );
      break;
    }
    return {
      sectionIndex,
      sectionKey: section.key,
      ownerItemId,
      foldedHead: ownerItemId === undefined && holderReverted,
      holderReverted,
    };
  };
  const locateMessageRef = useRef(locateMessage);
  locateMessageRef.current = locateMessage;
  const stickySectionsRef = useRef(stickySections);
  stickySectionsRef.current = stickySections;
  const virtualizationEnabledRef = useRef(virtualizationEnabled);
  virtualizationEnabledRef.current = virtualizationEnabled;
  const openRowContainersRef = useRef(openRowContainers);
  openRowContainersRef.current = openRowContainers;

  const focusUserMessageById = useCallback(
    (userMessageId: string, bubbleOnly = false): void => {
      const el = scrollRef.current;
      if (!el) return;
      const highlight = (sectionEl: HTMLElement): void => {
        if (!bubbleOnly) {
          highlightSectionElement(
            sectionEl,
            sectionEl.hasAttribute('data-chat-sticky-section')
              ? 'chatTurnFocus'
              : 'chatCallFocus',
          );
          return;
        }
        const bubble =
          Array.from(
            sectionEl.querySelectorAll<HTMLElement>(
              '[data-sticky-user-message-id]',
            ),
          ).find(
            (candidate) =>
              candidate.dataset.stickyUserMessageId === userMessageId,
          ) ?? sectionEl.querySelector<HTMLElement>('[data-role="user"]');
        highlightSectionElement(bubble ?? sectionEl, 'chatCallFocus');
      };
      const initial = locateMessageRef.current(userMessageId);
      if (initial === undefined) return;
      let location = initial;
      const opensTurn = (at: RevealLocation): boolean =>
        at.ownerItemId !== undefined || at.foldedHead;
      const openKey = (at: RevealLocation): string =>
        [
          at.ownerItemId ?? userMessageId,
          String(opensTurn(at)),
          String(at.holderReverted),
        ].join('\n');
      const open = (at: RevealLocation): boolean =>
        openRowContainersRef.current(
          at.ownerItemId ?? userMessageId,
          userMessageId,
          opensTurn(at),
        );
      clearTurnFocusHighlight();
      const opening = open(location);
      let openedFor = openKey(location);
      const findHolder = (): HTMLElement | undefined => {
        const holderId =
          location.ownerItemId ??
          (location.foldedHead ? userMessageId : undefined);
        if (holderId === undefined) return undefined;
        return (
          findSectionElement(location.sectionKey)?.querySelector<HTMLElement>(
            `[data-chat-transcript-item-id="${CSS.escape(holderId)}"]`,
          ) ?? undefined
        );
      };
      const findTarget = (): HTMLElement | undefined => {
        if (opensTurn(location))
          return (
            findHolder()?.querySelector<HTMLElement>(
              `[data-chat-message-id="${CSS.escape(userMessageId)}"]`,
            ) ?? undefined
          );
        const section = findSectionElement(location.sectionKey);
        if (location.sectionKey === userMessageId) return section;
        return (
          section?.querySelector<HTMLElement>(
            `[data-chat-transcript-item-id="${CSS.escape(userMessageId)}"]`,
          ) ?? undefined
        );
      };
      const targetTopInset = (target: HTMLElement): number => {
        const padding = Number.parseFloat(
          window.getComputedStyle(el).paddingTop,
        );
        const topInset = Number.isFinite(padding) ? padding : 0;
        const section = target.closest<HTMLElement>(
          '[data-chat-sticky-section]',
        );
        const stickyHeight =
          location.sectionKey !== userMessageId && section
            ? readStickyUserHeight(section)
            : 0;
        return stickyHeight > 0 ? topInset + stickyHeight + 8 : topInset;
      };

      if (virtualizationEnabled || opening) {
        const mountSection = (): void => {
          if (virtualizationEnabledRef.current)
            transcriptVirtualizer.scrollToIndex(location.sectionIndex, {
              align: 'start',
            });
        };
        mountSection();
        let framesLeft = 30;
        let stableFrames = 0;
        const requestedFor = scrollTarget;
        const settleVirtualTurn = (): void => {
          if (revealTargetRef.current !== requestedFor) {
            turnFocusFrameRef.current = null;
            return;
          }
          const next = locateMessageRef.current(userMessageId);
          if (next === undefined) {
            clearTurnFocusHighlight();
            return;
          }
          location = next;
          const nextKey = openKey(next);
          if (nextKey !== openedFor) {
            openedFor = nextKey;
            open(next);
          }
          const sectionEl = findTarget();
          if (!sectionEl) {
            mountSection();
          } else {
            const delta =
              sectionEl.getBoundingClientRect().top -
              el.getBoundingClientRect().top -
              targetTopInset(sectionEl);
            if (Math.abs(delta) > 1) {
              el.scrollTop += delta;
              stableFrames = 0;
            } else {
              stableFrames += 1;
            }
            if (stableFrames >= 2) {
              turnFocusFrameRef.current = null;
              highlight(sectionEl);
              return;
            }
          }
          framesLeft -= 1;
          if (framesLeft <= 0) {
            turnFocusFrameRef.current = null;
            const landed = sectionEl ?? findHolder();
            if (landed) highlight(landed);
            else clearTurnFocusHighlight();
            return;
          }
          turnFocusFrameRef.current =
            window.requestAnimationFrame(settleVirtualTurn);
        };
        turnFocusFrameRef.current =
          window.requestAnimationFrame(settleVirtualTurn);
        return;
      }

      const sectionEl = findTarget();
      if (!sectionEl) return;
      const delta =
        sectionEl.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        targetTopInset(sectionEl);
      el.scrollTo({ top: el.scrollTop + delta, behavior: 'smooth' });
      turnFocusFrameRef.current = window.requestAnimationFrame(() => {
        turnFocusFrameRef.current = null;
        highlight(sectionEl);
      });
    },
    [
      clearTurnFocusHighlight,
      findSectionElement,
      highlightSectionElement,
      scrollTarget,
      transcriptVirtualizer,
      virtualizationEnabled,
    ],
  );

  const transcriptHydrated = worktreeTarget
    ? hydratedKeys.has(
        `${worktreeTarget.projectId}/${worktreeTarget.worktreeId}`,
      )
    : true;

  const focusUserMessageByIdRef = useRef(focusUserMessageById);
  focusUserMessageByIdRef.current = focusUserMessageById;
  const revealTranscriptMessage = useCallback((messageId: string): void => {
    focusUserMessageByIdRef.current(messageId);
  }, []);
  const displayedTranscript = useDisplayedTranscriptHandle(
    messages,
    transcriptTurns,
    transcriptMessageOrdinals,
    revealTranscriptMessage,
  );

  const focusSpawningCall = (target: SpawningCallTarget): void => {
    const el = scrollRef.current;
    const { toolUseId, userMessageId } = target;
    const fallBack = (): void => {
      if (userMessageId !== undefined)
        focusUserMessageById(userMessageId, true);
    };
    const call =
      toolUseId === undefined
        ? undefined
        : findToolCall(stickySections, toolUseId);
    if (!el || call === undefined) {
      fallBack();
      return;
    }
    clearTurnFocusHighlight();
    openRowContainers(call.groupId, call.messageId, true);
    const mountSection = (): void => {
      if (!virtualizationEnabledRef.current) return;
      const current =
        toolUseId === undefined
          ? undefined
          : findToolCall(stickySectionsRef.current, toolUseId);
      transcriptVirtualizer.scrollToIndex((current ?? call).sectionIndex, {
        align: 'start',
      });
    };
    mountSection();
    const finish = (row: HTMLElement): void => {
      turnFocusFrameRef.current = null;
      highlightSectionElement(row, 'chatCallFocus');
    };
    let framesLeft = 30;
    let stableFrames = 0;
    const requestedFor = scrollTarget;
    const settleCall = (): void => {
      if (revealTargetRef.current !== requestedFor) {
        turnFocusFrameRef.current = null;
        return;
      }
      const row = Array.from(
        el.querySelectorAll<HTMLElement>('[data-tool-use-id]'),
      ).find((candidate) => candidate.dataset.toolUseId === toolUseId);
      if (!row) {
        mountSection();
      } else {
        const scrollerRect = el.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const delta =
          rowRect.top +
          rowRect.height / 2 -
          (scrollerRect.top + scrollerRect.height / 2);
        if (!virtualizationEnabledRef.current) {
          el.scrollTo({ top: el.scrollTop + delta, behavior: 'smooth' });
          finish(row);
          return;
        }
        if (Math.abs(delta) > 1) {
          el.scrollTop += delta;
          stableFrames = 0;
        } else {
          stableFrames += 1;
        }
        if (stableFrames >= 2) {
          finish(row);
          return;
        }
      }
      framesLeft -= 1;
      if (framesLeft <= 0) {
        turnFocusFrameRef.current = null;
        if (row) finish(row);
        else fallBack();
        return;
      }
      turnFocusFrameRef.current = window.requestAnimationFrame(settleCall);
    };
    turnFocusFrameRef.current = window.requestAnimationFrame(settleCall);
  };
  const focusSpawningCallRef = useRef(focusSpawningCall);
  focusSpawningCallRef.current = focusSpawningCall;
  const showSpawningCall = useCallback((target: SpawningCallTarget): void => {
    focusSpawningCallRef.current(target);
  }, []);
  const turnFocusLoadRef = useRef<{
    nonce: number;
    sectionsAtRequest: typeof stickySections;
    inFlight: boolean;
    attempts: number;
  } | null>(null);
  const [turnFocusLoadGeneration, setTurnFocusLoadGeneration] = useState(0);

  useEffect(() => {
    if (!pendingChatTurnFocus) {
      turnFocusLoadRef.current = null;
      return;
    }
    if (pendingChatTurnFocus.chatId !== chatId) return;
    if (
      worktreeTarget === null ||
      worktreeTarget.projectId !== pendingChatTurnFocus.projectId ||
      (pendingChatTurnFocus.worktreeId !== undefined &&
        worktreeTarget.worktreeId !== pendingChatTurnFocus.worktreeId)
    ) {
      return;
    }
    if (!transcriptHydrated || !transcriptRowsMounted || !fullPageMounted)
      return;
    const { userMessageId, nonce } = pendingChatTurnFocus;
    const consume = (): void => {
      turnFocusLoadRef.current = null;
      useNavigationStore.getState().consumeChatTurnFocus();
    };
    const loaded =
      stickySections.some((candidate) => candidate.key === userMessageId) ||
      messages.some((message) => message.id === userMessageId);
    if (loaded) {
      consume();
      focusUserMessageByIdRef.current(userMessageId);
      return;
    }
    const loadTurn = onLoadTurnRef.current;
    const attempt = turnFocusLoadRef.current;
    if (!loadTurn) {
      consume();
      return;
    }
    if (attempt && attempt.nonce === nonce) {
      if (attempt.inFlight) return;
      if (
        attempt.sectionsAtRequest === stickySections ||
        attempt.attempts >= CHAT_TURN_FOCUS_MAX_PAGE_LOADS
      ) {
        consume();
        return;
      }
    }
    const next = {
      nonce,
      sectionsAtRequest: stickySections,
      inFlight: true,
      attempts: (attempt?.nonce === nonce ? attempt.attempts : 0) + 1,
    };
    turnFocusLoadRef.current = next;
    void Promise.resolve(loadTurn(userMessageId))
      .catch((): void => undefined)
      .then((): void => {
        if (turnFocusLoadRef.current !== next) return;
        next.inFlight = false;
        setTurnFocusLoadGeneration((generation) => generation + 1);
      });
  }, [
    chatId,
    messages,
    pendingChatTurnFocus,
    stickySections,
    transcriptHydrated,
    transcriptRowsMounted,
    fullPageMounted,
    turnFocusLoadGeneration,
    worktreeTarget,
  ]);

  useEffect(() => clearTurnFocusHighlight, [clearTurnFocusHighlight]);

  const setScrollRef = useCallback(
    (el: HTMLDivElement | null): void => {
      scrollRef.current = el;
      if (containerRef) {
        containerRef.current = el;
      }
    },
    [containerRef],
  );

  const renderTranscriptItem = (
    item: TurnGroupOrMessage,
    index: number,
    sectionOptions?: {
      hideUserMessage?: boolean;
      suppressLeadingForkDivider?: boolean;
    },
  ): JSX.Element => {
    const groupId = item.kind === 'turn-group' ? item.userMessage.id : '';
    const ownTurn =
      transcriptTurnById.get(groupId) ?? continuationTurnById.get(groupId);
    const promptId =
      item.kind === 'turn-group' && ownTurn === undefined
        ? continuationPromptId(item.userMessage)
        : undefined;
    const historyTurn =
      promptId === undefined ? undefined : transcriptTurnById.get(promptId);
    const pagingId = ownTurn?.id ?? historyTurn?.id ?? groupId;
    const spanPromptId =
      ownTurn === undefined ? spanPromptByWake.get(groupId) : undefined;
    const span =
      spanPromptId === undefined
        ? undefined
        : spanFilesByPrompt.get(spanPromptId);
    const diffMovedOn = continuationDiffOwnerByPrompt.has(groupId);
    const diffTurnId =
      item.kind === 'turn-group'
        ? promptTurnOwnerId(item, continuationDiffOwnerByPrompt)
        : groupId;
    const submission =
      item.kind === 'turn-group'
        ? turnSubmissions?.get(item.timerMessage.id)
        : undefined;
    const rendered =
      item.kind === 'turn-group' ? (
        <TurnGroupRenderer
          onShowSpawningCall={showSpawningCall}
          revealRequest={
            callReveal?.groupId === item.userMessage.id
              ? callReveal.request
              : undefined
          }
          searchMessageId={
            searchGroupId === item.userMessage.id
              ? (searchSelection?.renderMessageId ?? searchSelection?.messageId)
              : undefined
          }
          transcriptTurn={ownTurn}
          spanFiles={span?.files}
          spanEvidenceByRow={span?.evidenceByRow}
          ownRowIds={rowIdsByGroup.get(groupId)}
          runPromptIds={runPromptIdsByGroup.get(groupId)}
          indexedRunDenials={indexedRunDenialsByGroup.get(groupId)}
          promptRunsLater={promptsWithLaterRuns.has(groupId)}
          recordPromptId={recordPromptByGroup.get(groupId)}
          historyTurn={historyTurn}
          onLoadHistory={rowLoadHistory}
          historyLoading={turnLoading && turnPageId === pagingId}
          historyError={turnPageId === pagingId ? turnError : null}
          historySuspended={turnLoading}
          chatId={chatId}
          group={item}
          outputlessAutoResume={outputlessResumes.has(item.userMessage.id)}
          pendingTimer={item.timerMessage.id === pendingTurnTimerId}
          submittedAt={
            submission?.userMessageId === item.userMessage.id &&
            !creditHold.retriedPromptIds.has(item.userMessage.id)
              ? submission.startedAt
              : undefined
          }
          starting={item.userMessage.id === startingTurnUserMessageId}
          startingSetup={
            item.userMessage.id === startingTurnUserMessageId
              ? startingSetup
              : undefined
          }
          waitingForApproval={
            waitingForApproval && index === lastTurnGroupIndex
          }
          chatPendingQuestions={chatPendingQuestions}
          turnDiff={turnDiffs?.[diffTurnId]}
          hideTurnDiffSummary={diffMovedOn}
          continuationActive={activeContinuationPrompts.has(groupId)}
          {...(diffTurnId !== groupId ? { resetTurnId: diffTurnId } : {})}
          appliedMemory={memoryByMessageId?.[item.userMessage.id]}
          isLastTurnGroup={index === lastTurnGroupIndex}
          isLastForkableTurnGroup={index === lastForkableTurnGroupIndex}
          onResetToPoint={onResetToPoint}
          isReverted={isTurnReverted(item)}
          targetOverride={targetOverride}
          hideBranchActions={hideBranchActions}
          sourceSdkSessionId={sourceSdkSessionId}
          suppressActiveForkAction={sourceIsClaudeTerminal}
          invocableMentionIndex={invocableMentionIndex}
          filePathMentionIndex={filePathMentionIndex}
          agentArtifacts={
            placement.byTurn[item.userMessage.id] ?? EMPTY_AGENT_ARTIFACTS
          }
          hideUserMessage={sectionOptions?.hideUserMessage === true}
          forceExpandedUserMessage={
            materializeTranscriptItems ||
            Boolean(
              searchSelection &&
              searchSelection.messageId === searchSelection.turnId,
            )
          }
          onJumpToMessage={stableJumpToUserMessage}
        />
      ) : (
        <ChatMessageItem
          message={item.message}
          outputlessAutoResume={outputlessResumes.has(item.message.id)}
          forceSearchExpanded={
            (searchSelection?.renderMessageId ?? searchSelection?.messageId) ===
            item.message.id
          }
          chatPendingQuestions={chatPendingQuestions}
          invocableMentionIndex={invocableMentionIndex}
          filePathMentionIndex={filePathMentionIndex}
          originChatTabId={chatId}
          forceExpandedUserMessage={
            materializeTranscriptItems ||
            Boolean(
              searchSelection &&
              searchSelection.messageId === searchSelection.turnId,
            )
          }
          onJumpToMessage={stableJumpToUserMessage}
          onShowSpawningCall={showSpawningCall}
        />
      );
    const key =
      item.kind === 'turn-group' ? item.userMessage.id : item.message.id;
    const warning = terminalPlanDeliveries?.find(
      ({ messageId }) => messageId === key,
    );
    const silentRun =
      item.kind === 'turn-group' ? silentRuns.get(key) : undefined;
    const silentRunOpen = silentRun !== undefined && isSilentRunOpen(silentRun);
    const shown =
      silentRun === undefined ? (
        rendered
      ) : silentRun.headId === key ? (
        <>
          <BotSilentRunFold
            count={silentRun.memberIds.length}
            open={silentRunOpen}
            onToggle={(): void =>
              setSilentRunOpen(silentRun.headId, !silentRunOpen)
            }
          />
          {silentRunOpen ? rendered : null}
        </>
      ) : silentRunOpen ? (
        rendered
      ) : null;
    return (
      <div
        className={
          item.kind === 'turn-group' ? 'flex flex-col gap-2' : undefined
        }
        data-chat-turn-group={item.kind === 'turn-group' ? key : undefined}
        data-chat-transcript-item-id={key}
        onMouseEnter={
          item.kind === 'turn-group' ? reportTurnPointerEnter : undefined
        }
        onMouseLeave={
          item.kind === 'turn-group' ? reportTurnPointerLeave : undefined
        }
        onFocus={item.kind === 'turn-group' ? reportTurnFocus : undefined}
        onBlur={item.kind === 'turn-group' ? reportTurnBlur : undefined}
      >
        {index === 0 &&
          forkDividerIndex === -1 &&
          forkedFrom &&
          !sectionOptions?.suppressLeadingForkDivider && (
            <ForkedFromLink forkedFrom={forkedFrom} />
          )}
        {shown}
        {warning && <Notice role="status">{warning.reason}</Notice>}
        {forkDividerIndex === index && forkedFrom && (
          <ForkedFromLink forkedFrom={forkedFrom} />
        )}
      </div>
    );
  };

  const stickyResetHandler = (
    group: TurnGroup,
  ): ((userMessageId: string) => Promise<void>) | undefined => {
    const turnDiff = turnDiffs?.[group.userMessage.id];
    const turnEligibleForReset =
      (turnDiff?.treeRefs?.length ?? 0) > 0 &&
      (turnDiff?.files.length ?? 0) > 0 &&
      !revertedUserMessageIds.has(group.userMessage.id);
    return onResetToPoint && turnEligibleForReset ? onResetToPoint : undefined;
  };

  const renderStickySection = (
    section: TranscriptStickySection,
  ): JSX.Element => {
    const stickyGroup = pinUserMessages ? section.stickyGroup : undefined;
    return (
      <StickyTurnHeaderSlotScope>
        {(headerSlotRef) => (
          <>
            {stickyGroup && (
              <StickyUserMessageHeader
                headerSlotRef={headerSlotRef}
                group={stickyGroup}
                outputlessAutoResume={outputlessResumes.has(
                  stickyGroup.userMessage.id,
                )}
                onResetToPoint={stickyResetHandler(stickyGroup)}
                appliedMemory={memoryByMessageId?.[stickyGroup.userMessage.id]}
                chatPendingQuestions={chatPendingQuestions}
                invocableMentionIndex={invocableMentionIndex}
                filePathMentionIndex={filePathMentionIndex}
                chatId={chatId}
                forceExpandedUserMessage={
                  materializeTranscriptItems ||
                  Boolean(
                    searchSelection &&
                    searchSelection.messageId === searchSelection.turnId,
                  )
                }
                onJumpToMessage={stableJumpToUserMessage}
              />
            )}
            {section.items.map((item, offset) => {
              const index = section.startIndex + offset;
              return (
                <div key={getTranscriptItemKey(index)}>
                  {renderTranscriptItem(item, index, {
                    hideUserMessage: item === stickyGroup,
                    suppressLeadingForkDivider:
                      section.startIndex === 0 &&
                      forkDividerIndex === -1 &&
                      forkedFrom !== undefined,
                  })}
                </div>
              );
            })}
          </>
        )}
      </StickyTurnHeaderSlotScope>
    );
  };

  const finishVirtualRangePerformanceStage = beginTranscriptPerformanceStage(
    'virtual_range',
    { sections: stickySections.length },
  );
  const extractedTranscriptVirtualItems: readonly (VirtualItem | undefined)[] =
    virtualizationEnabled
      ? transcriptVirtualizer.getVirtualItems()
      : NO_VIRTUAL_ITEMS;
  const transcriptVirtualItems = useMemo(
    () => presentVirtualItems(extractedTranscriptVirtualItems),
    [extractedTranscriptVirtualItems],
  );
  const renderedTranscriptVirtualItems = transcriptRowsMounted
    ? transcriptVirtualItems
    : NO_VIRTUAL_ITEMS;
  finishVirtualRangePerformanceStage({
    mountedSections: transcriptVirtualItems.length,
  });

  const transcriptSectionCount = stickySections.length;
  useLayoutEffect(() => {
    const mounted = new Set(
      renderedTranscriptVirtualItems.map((item) => item.index),
    );
    mountedTranscriptSectionsRef.current = {
      target: scrollTarget,
      indexes: mounted,
    };
    const range = transcriptVirtualizer.range;
    if (!range || materializeTranscriptItems || !transcriptRowsMounted)
      return undefined;
    const visible = {
      startIndex: range.startIndex,
      endIndex: range.endIndex,
      overscan: TRANSCRIPT_OVERSCAN_ITEMS,
      count: transcriptSectionCount,
    };
    const limits = transcriptOverscanLimitsFor(visible, scrollTarget);
    transcriptOverscanRef.current = {
      target: scrollTarget,
      startIndex: visible.startIndex,
      endIndex: visible.endIndex,
      limits,
    };
    const next = progressiveTranscriptRange(
      visible,
      mounted,
      isTranscriptSectionMeasured,
      limits,
    );
    if (next.every((index) => mounted.has(index))) return undefined;
    const frame = requestAnimationFrame(() =>
      setTranscriptOverscanPass((pass) => pass + 1),
    );
    return (): void => cancelAnimationFrame(frame);
  }, [
    isTranscriptSectionMeasured,
    materializeTranscriptItems,
    scrollTarget,
    renderedTranscriptVirtualItems,
    transcriptOverscanLimitsFor,
    transcriptRowsMounted,
    transcriptSectionCount,
    transcriptVirtualizer,
  ]);

  useLayoutEffect(
    () => registerTranscriptPerformanceCommitTarget(chatId),
    [chatId],
  );

  useLayoutEffect(() => {
    if (!__CANOPY_E2E__) return;
    const commitCorrelationId = finishTranscriptPerformanceCommit(chatId, {
      loadedRows: messages.length,
    });
    if (!commitCorrelationId) return;
    performanceFrameQueueRef.current?.enqueue(commitCorrelationId, {
      loadedRows: messages.length,
    });
  }, [
    chatId,
    messages,
    chatPendingQuestions,
    stickySections.length,
    transcriptVirtualItems.length,
  ]);

  useEffect(() => (): void => performanceFrameQueueRef.current?.dispose(), []);

  useEffect(() => {
    if (!__CANOPY_E2E__) return;
    return scheduleTranscriptPerformanceSnapshot(() => {
      const mountedMessageRows = contentRef.current?.querySelectorAll(
        '[data-chat-message-id]',
      ).length;
      setTranscriptPerformanceCounter('loaded_message_rows', messages.length);
      setTranscriptPerformanceCounter('loaded_bytes', loadedBytesEstimate);
      setTranscriptPerformanceCounter(
        'mounted_turn_groups',
        stickySections.length,
      );
      setTranscriptPerformanceCounter(
        'mounted_message_rows',
        mountedMessageRows ?? 0,
      );
    });
  }, [
    chatId,
    loadedBytesEstimate,
    messages.length,
    stickySections.length,
    transcriptVirtualItems.length,
  ]);

  const queueSteeringSupported =
    canArrangeQueue &&
    !sourceIsClaudeTerminal &&
    Boolean(worktreeTarget && steeringCapabilities?.steer);
  const compactRows = compactQueue
    ? queuedMessages.flatMap((message, index) =>
        editingQueuedMessageIndex === index
          ? []
          : [{ message, index, id: getQueuedMessageKey(message) }],
      )
    : [];
  const compactRowById = new Map(compactRows.map((row) => [row.id, row]));
  const compactQueueEditing =
    anyQueuedEditOpen ||
    compactRows.some(({ message }) => message.editLocked === true);
  const compactMoveUnavailableReason = (id: string): string | undefined => {
    const message = compactRowById.get(id)?.message;
    if (!message) return undefined;
    if (message.pendingSend === true || !message.hostQueueEntryId)
      return QUEUED_MESSAGE_SENDING_TOOLTIP;
    if (compactQueueEditing) return QUEUED_MESSAGE_EDITING_TOOLTIP;
    return undefined;
  };
  const moveHostQueuedEntry = async (
    entryId: string,
    beforeEntryId: string | null,
    callerReportsFailure: boolean,
  ): Promise<void> => {
    if (!worktreeTarget) {
      if (callerReportsFailure) throw new Error('The queue changed.');
      return;
    }
    if (isPairedScope) {
      return runPairedQueueAction(
        worktreeTarget,
        chatId,
        { kind: 'move', entryId, beforeEntryId },
        callerReportsFailure,
      );
    }
    const result = await useChatStore.getState().dispatchChatCommand(
      worktreeTarget,
      {
        type: 'chat.move_queued_message',
        chatId,
        queuedMessageId: entryId,
        beforeQueuedMessageId: beforeEntryId,
      },
      { callerReportsFailure },
    );
    if (result !== 'accepted' && callerReportsFailure) {
      throw new Error('The queue changed.');
    }
  };
  const visibleQueuedBubbles = compactQueue
    ? []
    : queuedMessages.flatMap((message, index) =>
        editingQueuedMessageIndex === index ? [] : [{ message, index }],
      );
  const bubbleQueueEditing =
    anyQueuedEditOpen ||
    visibleQueuedBubbles.some(({ message }) => message.editLocked === true);
  const bubbleKeys = visibleQueuedBubbles.map(({ message }) =>
    getQueuedMessageKey(message),
  );
  const bubbleByKey = new Map(
    visibleQueuedBubbles.map(({ message }) => [
      getQueuedMessageKey(message),
      message,
    ]),
  );
  const inDrawer = composerWorkDrawer !== null;
  const queueStall = queuedMessagesStall(queuedMessages);
  const queueStallIndex =
    queueStall === undefined ? -1 : queuedMessages.indexOf(queueStall.row);
  const queueStallForceable =
    queueStall !== undefined &&
    queueStallIndex !== editingQueuedMessageIndex &&
    queueStall.row.editLocked !== true &&
    queuedRowForceAction(queueStall.row, localTurn) !== undefined;
  const queueStallNotice =
    startSignInHeldQueue !== null ? (
      <QueuedMessagesStallNotice
        stall={SIGN_IN_HOLD_STALL}
        message={SIGN_IN_HOLD_MESSAGE}
        onStartNow={startSignInHeldQueue}
      />
    ) : queueStall === undefined ? null : (
      <QueuedMessagesStallNotice
        stall={queueStall.stall}
        onStartNow={
          onForceQueuedMessage !== undefined &&
          queueStallIndex >= 0 &&
          queueStallForceable
            ? (): void => onForceQueuedMessage(queueStallIndex)
            : undefined
        }
      />
    );
  const compactQueueStack =
    compactRows.length > 0 ? (
      <QueuedMessageStack
        surface={inDrawer ? 'drawer' : 'tray'}
        ids={compactRows.map((row) => row.id)}
        moveUnavailableReason={compactMoveUnavailableReason}
        onMove={
          canArrangeQueue && worktreeTarget
            ? async (id, beforeId): Promise<void> => {
                const entryId =
                  compactRowById.get(id)?.message.hostQueueEntryId;
                const beforeEntryId =
                  beforeId === null
                    ? null
                    : compactRowById.get(beforeId)?.message.hostQueueEntryId;
                if (!entryId || beforeEntryId === undefined)
                  throw new Error('The queue changed.');
                return moveHostQueuedEntry(entryId, beforeEntryId, true);
              }
            : undefined
        }
        renderRow={(id, reorder) => {
          const row = compactRowById.get(id);
          if (!row) return null;
          const { message, index } = row;
          const forceKind = queuedRowForceAction(message, localTurn);
          const waitingForHost =
            message.pendingSend === true && localTurn === 'streaming';
          return (
            <QueuedMessageCompactRow
              heldOn={queuedHeldOn}
              surface={inDrawer ? 'drawer' : 'tray'}
              settingsHeld={message.restartHeldChanges}
              message={message}
              index={index}
              reorder={reorder}
              onClear={onClearQueuedMessage}
              forceKind={forceKind}
              onForce={
                waitingForHost ||
                (forceKind !== undefined &&
                  (message.hostQueueEntryId !== undefined ||
                    message.queuedHookQueueId !== undefined ||
                    index === 0))
                  ? onForceQueuedMessage
                  : undefined
              }
              onSteer={
                queueSteeringSupported &&
                worktreeTarget &&
                message.hostQueueEntryId &&
                message.canSteer === true &&
                !message.editLocked
                  ? (): void => {
                      if (message.hostQueueEntryId)
                        useChatStore
                          .getState()
                          .steerQueuedMessage(
                            worktreeTarget,
                            chatId,
                            message.hostQueueEntryId,
                          );
                    }
                  : undefined
              }
              onEdit={onEditQueuedMessage}
              steeringSupported={queueSteeringSupported}
              canForce={!waitsForCreditsOnly(message)}
              anyEditing={anyQueuedEditOpen}
            />
          );
        }}
      />
    ) : null;
  const compactQueueList =
    compactQueueStack === null ? (
      queueStallNotice === null ? null : (
        <ComposerTray>{queueStallNotice}</ComposerTray>
      )
    ) : inDrawer ? (
      <>
        {queueStallNotice === null ? null : (
          <ComposerTray>{queueStallNotice}</ComposerTray>
        )}
        {composerWorkDrawer.queuedSlot === null
          ? null
          : createPortal(compactQueueStack, composerWorkDrawer.queuedSlot)}
      </>
    ) : (
      <ComposerTray>
        {queueStallNotice === null ? (
          compactQueueStack
        ) : (
          <div className="flex flex-col gap-2">
            {queueStallNotice}
            {compactQueueStack}
          </div>
        )}
      </ComposerTray>
    );
  const messageList = (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <OverlayScrollArea
          className="absolute left-0 right-[var(--chat-scrollbar-inset,0px)] top-0 -bottom-2"
          viewportClassName="overflow-x-hidden pl-4 pr-[calc(1rem-var(--chat-scrollbar-inset,0px))] pt-2 pb-2"
          viewportProps={{
            'data-testid': 'chat-message-list-scroll',
            style: showingTail ? { overflowAnchor: 'none' } : undefined,
            onClickCapture: (event) => {
              if (
                event.target instanceof Element &&
                event.target.closest('[data-step-row][aria-expanded]')
              )
                isNearBottomRef.current = false;
            },
          }}
          viewportRef={setScrollRef}
          observeMutations={false}
          edgeFadeSize={composerBelow ? 8 : 16}
          edgeFadeEdges="bottom"
        >
          <TranscriptReadingColumn
            ref={contentRef}
            data-testid="chat-message-list-content"
          >
            {!transcriptRowsMounted && !virtualizationEnabled ? null : (
              <>
                {!showingTail && pagingControls && (
                  <div className="h-9">{pagingControls}</div>
                )}
                {turnGroups.length === 0 &&
                  forkDividerIndex === -1 &&
                  forkedFrom && <ForkedFromLink forkedFrom={forkedFrom} />}
                {!virtualizationEnabled ? (
                  renderedSections.map((section) => (
                    <Stack key={section.key} gap="inline">
                      {section.startIndex === 0 &&
                        forkDividerIndex === -1 &&
                        forkedFrom && (
                          <ForkedFromLink forkedFrom={forkedFrom} />
                        )}
                      <TranscriptTurnSection
                        data-chat-sticky-section={section.key}
                      >
                        <WorkCardStackContext.Provider
                          value={standaloneWorkCardSlots}
                        >
                          {renderStickySection(section)}
                        </WorkCardStackContext.Provider>
                      </TranscriptTurnSection>
                    </Stack>
                  ))
                ) : (
                  <div
                    data-testid="chat-transcript-virtual-window"
                    className="relative w-full"
                    style={{
                      height: `${transcriptTotalSize}px`,
                    }}
                  >
                    {renderedTranscriptVirtualItems.map((virtualItem) => {
                      const section = stickySections[virtualItem.index];
                      if (!section) return null;
                      return (
                        <div
                          key={virtualItem.key}
                          ref={measureTranscriptElement}
                          data-index={virtualItem.index}
                          data-section-item-count={section.items.length}
                          onClickCapture={(event): void => {
                            const target = event.target;
                            if (
                              target instanceof Element &&
                              target.closest('button[aria-expanded]')
                            ) {
                              retainInteractiveTranscriptItem(
                                virtualItem.index,
                              );
                            }
                          }}
                          onFocusCapture={(event): void => {
                            const target = event.target;
                            if (
                              target instanceof Element &&
                              target.closest(
                                'input, textarea, select, [contenteditable="true"]',
                              )
                            ) {
                              retainInteractiveTranscriptItem(
                                virtualItem.index,
                              );
                            }
                          }}
                          className="flex flex-col absolute left-0 w-full pb-2 gap-2"
                          style={{
                            top: `${virtualItem.start}px`,
                          }}
                        >
                          {section.startIndex === 0 &&
                            forkDividerIndex === -1 &&
                            forkedFrom && (
                              <ForkedFromLink forkedFrom={forkedFrom} />
                            )}
                          <TranscriptTurnSection
                            data-chat-sticky-section={section.key}
                          >
                            <WorkCardStackContext.Provider
                              value={standaloneWorkCardSlots}
                            >
                              {renderStickySection(section)}
                            </WorkCardStackContext.Provider>
                          </TranscriptTurnSection>
                        </div>
                      );
                    })}
                  </div>
                )}
                {transcriptFooter}
                {worktreeTarget &&
                chatId &&
                !isWebCoreScope(worktreeTarget.projectId) &&
                !isPairedComputerId(worktreeTarget.projectId) ? (
                  <ClaudeModLogNotices
                    chat={{
                      projectId: worktreeTarget.projectId,
                      worktreeId: worktreeTarget.worktreeId,
                      chatId,
                    }}
                  />
                ) : null}
                {worktreeTarget &&
                chatId &&
                isBotProjectId(worktreeTarget.projectId) ? (
                  <BotApprovalWaitingStrip
                    chat={{
                      projectId: worktreeTarget.projectId,
                      worktreeId: worktreeTarget.worktreeId,
                      chatId,
                    }}
                    messages={messages}
                  />
                ) : null}
                {worktreeTarget &&
                chatId &&
                isBotProjectId(worktreeTarget.projectId) ? (
                  <DesktopBotModeIntroInline
                    projectId={worktreeTarget.projectId}
                    chatId={chatId}
                    live={
                      !readOnlyScope &&
                      !tabReadOnly &&
                      chatIsOpen &&
                      !archivedContainerId &&
                      !standaloneHistory
                    }
                  />
                ) : null}
                {worktreeTarget &&
                chatId &&
                isBotProjectId(worktreeTarget.projectId) ? (
                  <DesktopBotModeNudge
                    chat={{
                      projectId: worktreeTarget.projectId,
                      worktreeId: worktreeTarget.worktreeId,
                      chatId,
                    }}
                    isPrimary={chatIsPrimary}
                  />
                ) : null}
                {inputDelivery?.version === 1 && worktreeTarget && (
                  <InputDeliveryList
                    rows={inputDeliveryViews(
                      inputDelivery,
                      isPairedScope ? undefined : steeringCapabilities,
                    )}
                    {...(chatDeliveryActions !== undefined
                      ? {
                          actions: (
                            row: ChatInputDeliveryView,
                          ): ReadonlySet<ChatInputDeliveryAction> =>
                            !chatDeliveryActions || row.hostOnly === true
                              ? NO_DELIVERY_ACTIONS
                              : chatDeliveryEditTokens === true
                                ? PAIRED_TOKENED_DELIVERY_ROW_ACTIONS
                                : PAIRED_DELIVERY_ROW_ACTIONS,
                          requireLocalEdit: true,
                          editTokens: chatDeliveryEditTokens === true,
                        }
                      : {})}
                    steeringStatus={FirstSteerStatus}
                    onFocusedRowRemoved={() => {
                      document.dispatchEvent(
                        new CustomEvent('canopy:focus-chat-input'),
                      );
                    }}
                    onAction={async (row, action, text) => {
                      if (isPairedScope)
                        return runPairedQueueAction(
                          worktreeTarget,
                          chatId,
                          {
                            kind: 'delivery',
                            rowId: row.id,
                            rowRevision: row.revision,
                            action,
                            ...(text !== undefined ? { text } : {}),
                            ...(row.editToken !== undefined
                              ? { editToken: row.editToken }
                              : {}),
                          },
                          true,
                          action === 'edit' ||
                            action === 'save' ||
                            action === 'close-editor',
                        );
                      let refusal: string | undefined;
                      const result = await useChatStore
                        .getState()
                        .dispatchChatCommand(
                          worktreeTarget,
                          {
                            type: 'chat.input_delivery_action',
                            chatId,
                            rowId: row.id,
                            rowRevision: row.revision,
                            action,
                            ...(text !== undefined ? { text } : {}),
                          },
                          {
                            onResult: (commandResult) => {
                              if (commandResult.outcome === 'rejected')
                                refusal = commandResult.reason;
                            },
                            callerReportsFailure: true,
                          },
                        );
                      if (result !== 'accepted')
                        throw new Error(
                          (result === 'rejected' && refusal) ||
                            'The message changed or the action could not be confirmed. Review its current status.',
                        );
                    }}
                  />
                )}
                <UnsavedQueuedEdits
                  worktreeTarget={worktreeTarget}
                  chatId={chatId}
                />
                {compactQueue ? null : queueStallNotice}
                {visibleQueuedBubbles.map(({ message, index: i }, pos) => {
                  const forceAction = queuedRowForceAction(message, localTurn);
                  const moves =
                    canArrangeQueue && worktreeTarget && !bubbleQueueEditing
                      ? queuedEntryMoves(bubbleKeys, pos, (key) => {
                          const row = bubbleByKey.get(key);
                          return (
                            row === undefined ||
                            row.pendingSend === true ||
                            !row.hostQueueEntryId
                          );
                        })
                      : {
                          moveUpBeforeId: undefined,
                          moveDownBeforeId: undefined,
                        };
                  const moveBubble = (
                    beforeKey: string | null | undefined,
                  ): (() => void) | undefined => {
                    const entryId = message.hostQueueEntryId;
                    if (!entryId || beforeKey === undefined) return undefined;
                    const beforeEntryId =
                      beforeKey === null
                        ? null
                        : bubbleByKey.get(beforeKey)?.hostQueueEntryId;
                    if (beforeEntryId === undefined) return undefined;
                    return (): void => {
                      void moveHostQueuedEntry(entryId, beforeEntryId, false);
                    };
                  };
                  return (
                    <QueuedMessageBubble
                      key={`bubble-${getQueuedMessageKey(message)}`}
                      heldOn={queuedHeldOn}
                      settingsHeld={message.restartHeldChanges}
                      message={message}
                      index={i}
                      onMoveUp={moveBubble(moves.moveUpBeforeId)}
                      onMoveDown={moveBubble(moves.moveDownBeforeId)}
                      onClear={onClearQueuedMessage}
                      turnPhase={queuedRowTurnPhase(message, localTurn)}
                      onForce={
                        forceAction === 'interrupt'
                          ? onForceQueuedMessage
                          : undefined
                      }
                      onRunNow={
                        forceAction === 'run-now'
                          ? onForceQueuedMessage
                          : undefined
                      }
                      onStartNow={
                        forceAction === 'start-now'
                          ? onForceQueuedMessage
                          : undefined
                      }
                      onRetry={
                        forceAction === 'retry'
                          ? onForceQueuedMessage
                          : undefined
                      }
                      onSteer={
                        !sourceIsClaudeTerminal &&
                        worktreeTarget &&
                        message.hostQueueEntryId &&
                        message.canSteer === true &&
                        !message.editLocked &&
                        steeringCapabilities?.steer
                          ? (): void => {
                              if (message.hostQueueEntryId)
                                useChatStore
                                  .getState()
                                  .steerQueuedMessage(
                                    worktreeTarget,
                                    chatId,
                                    message.hostQueueEntryId,
                                  );
                            }
                          : undefined
                      }
                      onEdit={onEditQueuedMessage}
                      steeringSupported={
                        !sourceIsClaudeTerminal &&
                        Boolean(worktreeTarget && steeringCapabilities?.steer)
                      }
                      canForce={i === 0 && !waitsForCreditsOnly(message)}
                      anyEditing={anyQueuedEditOpen}
                    />
                  );
                })}
                {oneTimeScheduledMessages.map((scheduled) => {
                  if (editingScheduledMessageId === scheduled.automationId) {
                    return null;
                  }
                  const message = scheduledMessageAsQueuedMessage(scheduled);
                  return (
                    <QueuedMessageBubble
                      key={`scheduled-${scheduled.automationId}`}
                      index={0}
                      message={message}
                      onClear={(): void => undefined}
                      anyEditing={anyQueuedEditOpen}
                      scheduled={{
                        automationId: scheduled.automationId,
                        activityName: scheduled.activityName,
                        scheduledAt: scheduled.scheduledAt,
                        running: runningScheduledMessageIds?.has(
                          scheduled.automationId,
                        ),
                        turnRunning:
                          localTurn === 'streaming' ||
                          localTurn === 'dispatching',
                        onEdit:
                          onEditScheduledMessage && !scheduled.unsent
                            ? (): void =>
                                onEditScheduledMessage(scheduled.automationId)
                            : undefined,
                        ...(scheduled.unsent && { unsent: scheduled.unsent }),
                        ...(scheduled.waitingLabel !== undefined && {
                          waitingLabel: scheduled.waitingLabel,
                        }),
                        onClear: (): void =>
                          onClearScheduledMessage?.(scheduled.automationId),
                        onSendNow: (): void =>
                          onSendScheduledMessageNow?.(scheduled.automationId),
                        ...(scheduled.workflowPipelineId !== undefined
                          ? {
                              onOpenWorkflow: (): void =>
                                openScheduleWorkflow(scheduled),
                            }
                          : {}),
                      }}
                    />
                  );
                })}
              </>
            )}
          </TranscriptReadingColumn>
        </OverlayScrollArea>
        <TranscriptScrollToBottom
          visibility={scrollButtonVisibility}
          onClick={handleScrollToBottom}
        />
      </div>
      {backgroundWorkChatKey !== null &&
        trayAgents.map((block) =>
          block.type === 'delegated_agent_call' ? (
            <BackgroundTrayDelegateSteps
              key={block.delegationId}
              chatKey={backgroundWorkChatKey}
              block={block}
            />
          ) : null,
        )}
      {artifactChatTarget && carryOwnerUserMessageId ? (
        <WatchedRunCarryRecorder
          chatTarget={artifactChatTarget}
          ownerUserMessageId={carryOwnerUserMessageId}
          knownPipelineRuns={artifactProjection.chatInitiatedPipelineRuns}
          carryByTurn={agentArtifactCarryByTurn}
        />
      ) : null}
      {compactQueue ? compactQueueList : null}
    </div>
  );
  return (
    <AgentSentReceivingContextProvider receivingContext={receivingContext}>
      <ChatMarkdownFileTargetContext.Provider value={worktreeTarget}>
        <CloudChatFileTargetContext.Provider value={cloudFileTarget}>
          <ChatMessageAttachmentInteractionProvider
            value={cloudAttachmentInteraction}
          >
            <ToolOutputReaderContext.Provider value={readToolOutput}>
              <ChatVisualHostProvider value={chatVisualHost}>
                {withPairedTileHost(
                  <SubagentEntryActionsContext.Provider
                    value={subagentEntryActions}
                  >
                    <DelegationSourcesProvider
                      value={delegationTranscriptSource}
                      chat={{
                        projectId: outputProjectId,
                        worktreeId: outputWorktreeId,
                        chatId,
                        archivedContainerId,
                        standaloneHistory,
                      }}
                    >
                      <WaitingDelegationsContext.Provider
                        value={waitingDelegations}
                      >
                        <NativeTaskStopContext.Provider
                          value={nativeTaskStopControls}
                        >
                          <ManagedDelegationStopContext.Provider
                            value={delegationStopControls}
                          >
                            <ChatMessageLinkActionsProvider value={linkActions}>
                              <ChatMessageLookUpProvider
                                value={lookUpSelection}
                              >
                                <DisplayedTranscriptContext.Provider
                                  value={displayedTranscript}
                                >
                                  <StreamingTranscript
                                    id={chatId}
                                    hasContent={messages.length > 0}
                                  >
                                    <AgentSentRunsContextProvider
                                      runs={agentSentRunsOfRows}
                                    >
                                      <InterruptedCreditRefusalsProvider
                                        ids={creditHold.interruptedRefusalIds}
                                      >
                                        <AutomaticResumesProvider
                                          ids={automaticResumes}
                                        >
                                          {primaryBot !== null &&
                                          chatIsPrimary ? (
                                            <ChatDetailProvider value="compact">
                                              {messageList}
                                            </ChatDetailProvider>
                                          ) : (
                                            messageList
                                          )}
                                        </AutomaticResumesProvider>
                                      </InterruptedCreditRefusalsProvider>
                                    </AgentSentRunsContextProvider>
                                  </StreamingTranscript>
                                </DisplayedTranscriptContext.Provider>
                              </ChatMessageLookUpProvider>
                            </ChatMessageLinkActionsProvider>
                          </ManagedDelegationStopContext.Provider>
                        </NativeTaskStopContext.Provider>
                      </WaitingDelegationsContext.Provider>
                    </DelegationSourcesProvider>
                  </SubagentEntryActionsContext.Provider>,
                )}
              </ChatVisualHostProvider>
            </ToolOutputReaderContext.Provider>
          </ChatMessageAttachmentInteractionProvider>
        </CloudChatFileTargetContext.Provider>
      </ChatMarkdownFileTargetContext.Provider>
    </AgentSentReceivingContextProvider>
  );
}
