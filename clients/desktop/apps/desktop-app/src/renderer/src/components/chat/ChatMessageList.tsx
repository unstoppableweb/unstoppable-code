import { liftLiveShareComments } from '@/live-share/live-share-comment-rows';
import { outputlessPersistedAutoResumes } from '@canopy/ui-shared/components/chat';
import { useQueuedHeldOn } from '@/lib/remote-control/queued-held-on';
import {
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
import { isCreditHeldQueuedMessage } from '@canopy/ui-shared/lib/queued-message-force';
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
/** Upper bound on history pages fetched while honoring one deep link. */
const CHAT_TURN_FOCUS_MAX_PAGE_LOADS = 64;
/**
 * From how many loaded messages a newly shown transcript draws its rows one
 * frame after the rest of the chat (`useMountedAfterFirstPaint`). Below it
 * the rows cost little, and a first send from Home shows its prompt at once.
 */
const TRANSCRIPT_ROWS_DEFER_MIN_MESSAGES = 4;

// A hint for a return to the same immutable page. Never retain a chat,
// its DOM, or subscriber state. A changed page gets a fresh measurement.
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
  // Include the partly visible section at the top. A viewport that needs
  // more sections, or already fits the history, gets the regular mount.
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

/**
 * A waiting steer's status line: the first-steer note on that one message
 * (CAN-10306), else the list's own label.
 */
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

/**
 * The turn a message sits inside rather than heading: a reply steered into a
 * running turn, an assistant row or a timer row. Such a message has no item
 * wrapper of its own; its turn's wrapper holds its row.
 */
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

/** Where a reveal's target sits in the transcript as it renders now. */
interface RevealLocation {
  sectionIndex: number;
  sectionKey: string;
  /** The turn holding the message inside it; undefined when it heads one. */
  ownerItemId: string | undefined;
  /** The message heads a reverted turn, whose fold hides it. */
  foldedHead: boolean;
  /** The turn holding or headed by the message is reverted. */
  holderReverted: boolean;
}

/** The section, turn and message holding a tool call, when it is loaded. */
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
  /** The slot the head turn renders its header into, under the prompt. */
  headerSlotRef: RefCallback<HTMLDivElement>;
}

function reportTurnPointerEnter(event: ReactMouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', true);
}

function reportTurnPointerLeave(event: ReactMouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', false);
}

// Focus anywhere in the turn reveals its footer, as hover does. Focus moving
// within the turn keeps it revealed.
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

/**
 * Per-turn memo for the agent-artifact projection. Like the turn-group cache
 * above, completed turns keep their `agentArtifacts` array identity across
 * streaming deltas so the memoized `TurnGroupRenderer` can skip them; a chat
 * switch drops the cache.
 */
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

/**
 * Sticky section header: the head user message hoisted out of its turn group
 * so `position: sticky` can pin it to the top of the scrollport for the whole
 * section — including watcher-fired turns, which deliberately do not break
 * the stick.
 *
 * The head turn's "Working for" / "Worked for" header renders into a slot
 * under the bubble (`StickyTurnHeaderSlotContext`), so prompt and header are
 * one sticky box with one full-width opaque `bg-base` backing: transcript
 * content passes behind the whole head and is cut at the header's hairline,
 * with nothing showing between the bubble and the header and nothing painted
 * past the hairline. No offset between them is measured, so they cannot drift
 * apart, and a section handoff moves them together. The measured head height
 * is published on the section (`publishStickyUserHeight`) for scroll math
 * that lands content below the pinned head.
 */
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
  // Early access only bottom-pins prompts that can collapse; with it off, any
  // prompt reported as expanded keeps develop's pin edge.
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return undefined;
    const section = wrapper.closest('[data-chat-sticky-section]');
    if (!(section instanceof HTMLElement)) return undefined;

    // Two jobs, one measurement pass:
    //
    // 1. Pick the pin edge. A collapsed (or short) message pins its top edge
    //    (`top: 0`). A message expanded past its collapsed clamp pins its
    //    BOTTOM edge instead: the sticky `top` goes negative by the expansion
    //    overflow (`content height − collapsed clamp`), so the expansion
    //    scrolls naturally out of view and only a collapsed-sized tail —
    //    including its Show less toggle — stays pinned. Without this, a
    //    taller-than-viewport expanded message pinned at the top made its
    //    own bottom unreachable.
    // 2. Publish the pinned VISIBLE height (wrapper height + the negative
    //    top) for scroll math that lands content below the pinned head,
    //    tracking expand/collapse height changes live.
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
      // A message refresh can replace the inner content without remounting
      // its sticky wrapper. Transfer observation to the new element.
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
      // Only a prompt that can collapse is "expanded". One just past the
      // clamp but within its overflow tolerance shows in full with no
      // toggle; shifting it up by that overflow clipped its first line.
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
      // ResizeObserver delivers geometry before paint. Reading offsetHeight
      // after setting top forced a fresh document layout for every header,
      // including the initial layout-effect pass of every chat switch.
      const top = `${stickyTop}px`;
      if (wrapper.style.top !== top) wrapper.style.top = top;
      publishStickyUserHeight(section, `${height + stickyTop}px`);
    };
    const resizeObserver = new ResizeObserver(syncStickyGeometry);
    resizeObserver.observe(wrapper, { box: 'border-box' });
    if (content) resizeObserver.observe(content, { box: 'border-box' });
    // A forced-open prompt (transcript search) is already full height when
    // its collapse measurement marks it collapsible. That attribute change
    // resizes nothing, so re-run the geometry pass on it.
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

  // The hoisted prompt is no longer inside its own turn's wrapper, so it
  // reports its own hover for that turn, found by id: the turn's footer then
  // reacts exactly as if the prompt had been hovered in place. Scoped by id
  // rather than by section, so watcher-fired follow-ups in the same section
  // stay untouched.
  const promptHoveredTurnRef = useRef<HTMLElement | null>(null);
  const setPromptHover = useCallback(
    (hovered: boolean): void => {
      // Leave the turn this prompt entered, even if it has since been
      // replaced or this header is going away.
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
  // No mouse-leave arrives for a header that unmounts under the pointer.
  useEffect(() => (): void => setPromptHover(false), [setPromptHover]);

  return (
    <StickyPromptSurface
      ref={wrapperRef}
      onMouseEnter={(): void => setPromptHover(true)}
      onMouseLeave={(): void => setPromptHover(false)}
      // The scroller's `py-2` insets the pinned position by 8px, leaving a
      // strip where content would otherwise scroll past above the bubble. The
      // `before` strip (anchored to this unbordered wrapper so the card's
      // border width cannot offset it) paints the surface color over that
      // band; in normal flow it covers the already-`bg-base` inter-item gap,
      // so it is invisible there.
      data-testid="sticky-user-message"
      data-sticky-user-message-id={group.userMessage.id}
    >
      {/* One opaque backing behind the bubble and the turn header, so the
          transcript passes behind the pinned head rather than through it. It
          stops at the header's hairline: the space below the line is the
          surface's own padding, outside this box. A band running past the
          last row is what read as a black bar laid across the transcript. */}
      <StickyPromptBacking>
        {/* Only paints while the head is stuck (`data-stuck`). The head is
            opaque, so it hides the transcript scrolling behind it, but it
            ends in a hard edge that cuts text and bubbles in half. This
            gradient starts at the backing's bottom edge (the hairline when
            the turn header is pinned) and fades out below it, so content
            dissolves across the seam, matching the fade above the composer.

            An overlay rather than a clip or mask on the content: those crop
            a bubble's box shadow, which must stay intact.

            Rendered BEFORE the bubble on purpose. Both are positioned, so DOM
            order decides paint order — first here means the bubble's own drop
            shadow, which falls into exactly this band, paints over the
            gradient instead of being washed out by it. Absolutely positioned,
            so it never alters layout. */}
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
        {/* The head turn's header, portaled in by `TurnGroupRenderer`. The
            8px above it is the section's inter-item gap it had in flow; an
            empty slot (a turn with no header) takes no space. */}
        <div
          ref={headerSlotRef}
          className="pt-2 empty:hidden"
          data-testid="sticky-turn-header"
        />
      </StickyPromptBacking>
    </StickyPromptSurface>
  );
});

/**
 * The setup a starting turn waits on, while the chat's worktree is still in
 * its Git setup: main holds the turn until the worktree exists, and the turn's
 * status names the setup with a clock from the worktree's creation, or from
 * the message for a split destination.
 */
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
          // A split destination keeps its source worktree's creation time,
          // which predates its setup; its clock runs from the message, so a
          // send that comes after the split began reads from 0:00.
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
      // Only clamps a clock-skewed future origin, as in `ChatTranscript`;
      // a mount time would overstate a later origin.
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

/**
 * CAN-5782: opens the Workflow page of a scheduled message that is read-only
 * in chat because other schedules share its workflow.
 */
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
  /** The window's transcript ordinal for each loaded row, by message id. */
  transcriptMessageOrdinals?: Readonly<Record<string, number>>;
  turnPageId?: string | null;
  onLoadTurn?: (id: string) => void | Promise<void>;
  turnLoading?: boolean;
  turnError?: string | null;
  messages: ChatMessage[];
  loadedBytesEstimate?: number;
  pendingTurnTimerId?: string;
  /** User message whose turn shows the pending "Starting…" status. */
  startingTurnUserMessageId?: string;
  startingTurnPresentationKey?: string;
  /**
   * The chat has a pending tool approval (the dock's selector). Only the
   * latest turn receives it, so historical turns keep their memoized props.
   */
  waitingForApproval?: boolean;
  queuedMessages: QueuedChatMessage[];
  chatId: string;
  agentUsage?: Record<string, AgentUsage>;
  turnDiffs?: Record<string, TurnDiffData>;
  memoryByMessageId?: Record<string, AppliedOrgMemoryTurn>;
  onClearQueuedMessage?: (index: number) => void;
  onForceQueuedMessage?: (index: number) => void;
  onEditQueuedMessage?: (index: number, message?: QueuedChatMessage) => void;
  /**
   * Index of the queued message being edited, if any. Its row steps out of
   * the queue while the host renders the editor in the composer's place.
   */
  editingQueuedMessageIndex?: number;
  pendingQueuedMessageEditId?: string;
  /**
   * Per-turn revert handler. Worktree chats only — eligibility is
   * gated on the turn having a captured snapshot in `turnDiffs`.
   */
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  targetOverride?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  };
  hideBranchActions?: boolean;
  /**
   * The messages come from another computer (a live share): no worktree of
   * this computer is their target, so nothing in them resolves, reads or
   * opens a local file.
   */
  detachedFromWorkspace?: boolean;
  /** Optional external ref to the scroll container for DOM-based search. */
  containerRef?: RefObject<HTMLDivElement | null>;
  /** While the find bar searches this chat; mounts every row for the DOM fallback search. */
  searchActive?: boolean;
  canonicalSearch?: boolean;
  searchSelection?: TranscriptSearchSelection | null;
  /** Mount every transcript row so an external DOM search can inspect it. */
  materializeAllTranscriptItems?: boolean;
  /** When true, suppress auto-scroll to bottom (e.g. during active search navigation). */
  suppressAutoScroll?: boolean;
  /**
   * Scheduled `worktree_session_prompt` messages derived from the automations
   * store, rendered after the ordinary queue (so future scheduled work does not
   * block the immediate active queue).
   */
  scheduledMessages?: ScheduledQueuedMessage[];
  onEditScheduledMessage?: (automationId: string) => void;
  onClearScheduledMessage?: (automationId: string) => void;
  onSendScheduledMessageNow?: (automationId: string) => void;
  editingScheduledMessageId?: string | null;
  /** Automation IDs whose Send now (runNow + disable) is mid-flight. */
  runningScheduledMessageIds?: ReadonlySet<string>;
  /**
   * When true, render the "Forked from conversation" divider at the fork point
   * in the timeline for chats that carry fork-source metadata. Only the live
   * chat surface opts in; read-only archive viewers leave it off.
   */
  enableForkedFromLink?: boolean;
  /**
   * A composer sits right under the transcript. Its top padding shows the
   * scroller's 8px overhang, so the fade above it needs only 8px; without
   * one (archive viewers) that overhang is clipped and the fade keeps 16px.
   */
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
  // The anchor whose scroll restore is still waiting for its rows to mount.
  const pendingTranscriptAnchorRef = useRef<TranscriptMessageAnchor | null>(
    null,
  );
  const userScrollVersionRef = useRef(0);
  // One queued or scheduled message is edited at a time, in the composer's
  // place, so no other row offers Edit while an edit is open or opening. A
  // scheduled edit counts only while its message is still listed: one that
  // fired or was deleted has no editor left to close.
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
  // Callers commonly pass `targetOverride` as an inline literal. Key it by
  // value so the store selectors below and every memoized turn row see one
  // identity per target rather than a new object on each parent render.
  const targetOverrideProjectId = targetOverrideProp?.projectId;
  const targetOverrideWorktreeId = targetOverrideProp?.worktreeId;
  const targetOverrideChatId = targetOverrideProp?.chatId;
  // Read-only scopes cannot stop delegations or open the background drawer.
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
  // A paired chat's full output is read from its computer (CAN-9186).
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
  // A live chat can show its visuals in the worktree's Chat visuals panel; an
  // archived or history transcript has no panel beside it and keeps the dialog.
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
  // Share as artifact needs this window's share dialog host (CAN-8018).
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
    // A paired chat's visuals are read from its computer (CAN-9383). They open
    // in the dialog: the Chat visuals panel and Share need a chat here.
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
  // Written by the scroll handler and read by the button alone, so a scroll
  // crossing the bottom threshold does not re-render this list.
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
  // One pass drops recovered credit-hold artifacts and classifies each
  // credits refusal for its stop line (CAN-8894).
  const creditHold = useMemo(
    () =>
      partitionRecoveredCreditHoldArtifacts(
        omitLegacySetupAnnotations(messages),
      ),
    [messages],
  );
  const framedMessages = useMemo(() => {
    // Both filters only remove rows. The credit scan always returns a new
    // array, so keep the store's revision when neither removed anything.
    const placedMessages = placeSafetyDenialReceipts(
      creditHold.messages.length === messages.length
        ? messages
        : creditHold.messages,
    );
    const frames = new Map(
      transcriptTurns?.flatMap((turn) =>
        // Inferred frames stabilize partially loaded legacy turns. Once all
        // rows are present, normal grouping preserves their original display
        // without inventing live timers for historical replies.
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
  // This chat's tab fields; the selector runs only when this chat's tab or
  // runtime changes, never for another chat's commit.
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
  // A host's rows after the last message (the New Bot setup); null without
  // a provider.
  const transcriptFooter = useContext(TranscriptFooterContext);
  const trailingTurnSettled = useChatTabRenderState(
    chatTarget,
    ({ tab, runtime }) =>
      tab !== undefined &&
      tab.kind !== 'file' &&
      localTurnActivity(tab, Date.now(), runtime) === 'idle',
  );
  // Completed turns with rows still unloaded before a history cursor: a wake
  // only another chat's message started stays in their turn, where the
  // turn's final reply and its cursor cover it, until the turn fully loads.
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
  // Live share messages stand on their own, never inside a turn (CAN-10119).
  const turnGroups = useMemo(
    () => liftLiveShareComments(groupedTurns),
    [groupedTurns],
  );
  // A Bot's chats fold runs of silent background turns into one quiet line,
  // and its Primary chat reads as a conversation: the Bot's glyph beside
  // replies and one work line per turn (BOTS-09, 07-primary-chat.md). The
  // Orchestrator reads the same way while Bots is on and it has a Primary
  // (BOTS-20); otherwise it keeps its own transcript.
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
  // The fold saves what the person asked for. Its line shows the drawn state,
  // which a reading can hold open, so a click is never a toggle of the saved
  // set: a collapse during a reading folds the run once the reading ends.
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
  // Search reports a prompt's indexed turn, which also holds its wakes; the
  // match's own display group is the one to expand.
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
  // The platform cannot change under a mounted list, and reading it asks the
  // browser for `navigator.userAgentData`, which this list did on every
  // render, a streamed frame's included.
  const lookUpSelection = useMemo(chatMessageLookUpSelection, []);
  const {
    sourceSdkSessionId,
    sourceIsClaudeTerminal,
    lockedHarness,
    forkedFrom,
    selectedRepoId,
    agentArtifactCarryByTurn,
    inputDelivery,
    steeringCapabilities,
    localTurn,
    chatIsOpen,
    tabReadOnly,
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
          localTurn: 'idle' as const,
          chatIsOpen: false,
          tabReadOnly: false,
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
        chatIsOpen: true,
        inputDelivery: tab.inputDelivery,
        steeringCapabilities: runtime?.steeringCapabilities,
        // Lease expiry writes the tab, so this re-reads at the deadline.
        localTurn: localTurnActivity(tab, Date.now(), runtime),
        tabReadOnly: tab.readOnly === true,
      };
    }),
  );
  const isPairedScope =
    worktreeTarget !== null && isPairedComputerId(worktreeTarget.projectId);
  // A chat on another computer opens only the receipts that aren't local to
  // that computer (CAN-9383).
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
  // A chat on another computer lists its receipts too, as that computer
  // recorded them, under its own tile host (CAN-9383).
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
  // Watched-run carry is recorded into the streaming turn, or into the
  // latest turn once every turn completed.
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
  // Under both views: the composer's background drawer lists them even
  // where the Subagents view replaces the pinned section.
  const activeAgents = useMemo(
    () =>
      selectActiveAgentBlocks(turnGroups, backgroundProcesses ?? [], chatId),
    [turnGroups, backgroundProcesses, chatId],
  );
  const artifactProjectId = worktreeTarget?.projectId;
  const artifactWorktreeId = worktreeTarget?.worktreeId;
  // Stable per chat, so the memoized pinned section and its watched-run memos
  // skip list renders that change nothing they show (CAN-4690).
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
  // Live run cards belong to the composer's drawer; completed records
  // remain in their home turn (`placeAgentActivity`). The completed-work
  // dialog provides a separate history view while other work is active.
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
  // The composer's background drawer lists the chat's runs and subagents
  // from what is computed here, instead of projecting the messages again
  // (background drawer Phases 04 to 06). Only a writable, open tab has a
  // composer and so a drawer: not a read-only view or tab (a replaced stale
  // session), nor a viewer with no live tab (an archived transcript).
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
  // Completed records stay in chat even when the active-work drawer hides.
  // Only live runs are owned by the drawer's primary list.
  const groupedWorkDrawer = useCompactQueue();
  const heldRunKeys = useChatHeldRunKeys(backgroundWorkChatKey);
  // A held run main has no record of goes back to its turn as "not found".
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
  // Every managed delegation queued or running in this chat, at any depth.
  // The delegated cards and the drawer's delegate rows get their Stop from
  // this; the drawer and, under the Subagents view, the Subagents panel get
  // Stop all. Read-only views offer neither, and nor does a scope that
  // doesn't stop its delegates itself (a cloud chat's).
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
  // A cloud chat's cards keep their first state; the web core reads their
  // delegates' current one while Stop is offered (CAN-7245).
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
  // A cloud chat's drawer lists its delegates by the web core's live state,
  // as their cards show them: its cards keep their first state (CAN-7245).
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
  // Anchor the "Forked from conversation" divider to the fork point in the
  // timeline rather than the bottom of the transcript. `null` hides it (no
  // fork metadata, disabled, or the anchor message no longer exists — e.g.
  // reverted away); `-1` renders it above the first item (empty-history fork);
  // otherwise it renders immediately after the turn-group/message at that
  // index, so new turns accumulate below it.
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
  // Compact queue (Labs): queued messages leave the transcript tail for the
  // one-line list above the composer; scheduled sends stay in the transcript.
  // A switch waits for an open edit to close, so the queue doesn't move
  // around the message being edited in the composer's place.
  const compactQueue = useValueHeldWhile(
    useCompactQueue(),
    editingQueuedMessageIndex !== undefined,
  );
  const composerWorkDrawerLink = useComposerWorkDrawerLink();
  const composerWorkDrawer = compactQueue ? composerWorkDrawerLink : null;
  // The drawer's Queued tab counts the rows the list shows: the message
  // open in the editor leaves the list.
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
  // Like the count, skip the row open in the editor.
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
  // File-path decoration belongs to the transcript, not the composer. Loading
  // the index only once history exists keeps a brand-new worktree's empty chat
  // off the startup hot path while ensuring persisted user and assistant
  // messages become clickable without requiring Cmd+P or an `@` popup first.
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
  // A tools-loaded continuation reverts with the prompt that owns its diff.
  // The turn renderer and agent-sent runs read this one test.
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
  // A switch to a chat with history mounts the whole chat around the
  // transcript in one commit, and its rows were most of it. A newly shown
  // transcript therefore draws its scroller, composer and trays in the
  // switch's frame and its rows in the next one. The scroller already sits
  // where it will rest: an empty scroller pinned to the bottom, or a virtual
  // window of its full height at the restored offset, so the rows land where
  // they would have and the content observer settles the position before
  // that frame is drawn.
  const transcriptKey = `${worktreeTarget?.projectId ?? ''}/${worktreeTarget?.worktreeId ?? ''}/${chatId}`;
  const transcriptRowsMounted = useMountedAfterFirstPaint(
    transcriptKey,
    messages.length >= TRANSCRIPT_ROWS_DEFER_MIN_MESSAGES,
  );
  const pinUserMessages = useContext(PinUserMessagesContext);
  // Sticky sections: each real (typed, non-watcher) user turn heads a section
  // whose user message renders as a sticky header while the section's agent
  // output scrolls by. Watcher-fired turns continue the previous section, so
  // the previous real user message stays stuck through them.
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
  // The item whose message is being read aloud holds the key: a fold keeps
  // it drawn until the reading stops or ends, and the windowed list keeps it
  // and its run's footer mounted, so its Stop stays on screen
  // (`readAloudHolders`).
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
  // A folded silent run shows only its line, at its first turn; a search hit
  // inside it, or a reading of one of its messages, shows the turns.
  // Agent-sent runs read the same test.
  const isSilentRunOpen = useCallback(
    (run: BotSilentRun): boolean =>
      openSilentRuns.has(run.headId) ||
      (searchGroupId !== undefined &&
        searchGroupId !== null &&
        run.memberIds.includes(searchGroupId)) ||
      (readingItemId !== undefined && run.memberIds.includes(readingItemId)),
    [openSilentRuns, searchGroupId, readingItemId],
  );
  // Back-to-back messages from one sender share a single "Message from"
  // line and one footer under the last of them. Runs follow the rows the
  // transcript draws now, after the Bot silent-run fold, so a folded turn's
  // prompt never ends or splits a run that looks unbroken. Messages inside a
  // turn's body group under that turn's own fold (`TurnGroupRenderer`).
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
  // A reading's Stop renders under its run's last message, which a
  // same-sender append moves, possibly into the next section.
  const readingFooterItemId = readAloudFooterHolder(
    readAloudItems,
    agentSentRunsOfRows,
    readingKey,
  );
  const readingFooterSectionIndex = useMemo(
    () => sectionIndexOfItem(stickySections, readingFooterItemId),
    [stickySections, readingFooterItemId],
  );
  // Standalone transcript items in render order, for the work card stack
  // (see `work-card-stack.ts`). Each standalone message is a row, and one
  // that renders nothing still mounts its wrapper, so it ends a stack. A turn
  // group (its prompt, steps and footer), a fork divider and a section edge
  // (its own virtual window row) all sit between rows and end a stack; a
  // turn's own rows stack in `TurnGroupRenderer`.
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
  // A restored position places sections from their saved sizes. Those mount
  // with the visible ones: mounted on a later frame, a section would be
  // re-measured after the restore settled and shift the restored view.
  //
  // A chat left at the bottom has no offset to restore: it reopens pinned to
  // its tail, and the pin follows any section above that measures differently
  // from its saved size. Its off-screen neighbours therefore join one per
  // frame, as on a first visit. Mounting them with the tail made every return
  // to such a chat (a tab switch remounts the transcript) build, style and lay
  // out about three sections' worth of DOM in the frame of the click instead
  // of one. Their saved sizes still place them, so nothing moves meanwhile.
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
  // Sections committed by the previous render, for the chat they belong to.
  // Overscan grows from these one section per frame (see
  // `progressiveTranscriptRange`); each pass bumps `transcriptOverscanPass` so
  // the virtualizer extracts its range again. A chat switched in place starts
  // from none: the previous chat's indexes name other sections.
  const mountedTranscriptSectionsRef = useRef<{
    target: ChatScrollPositionTarget;
    indexes: ReadonlySet<number>;
  } | null>(null);
  const [transcriptOverscanPass, setTranscriptOverscanPass] = useState(0);
  const [transcriptAnchorSectionIndex, setTranscriptAnchorSectionIndex] =
    useState<number | null>(null);
  // The virtualizer, for the range extractor it is built from: the extractor
  // sizes the overscan from the window's own positions.
  const transcriptVirtualizerRef = useRef<Virtualizer<
    HTMLDivElement,
    Element
  > | null>(null);
  // The overscan granted to the committed visible sections. A scroll that
  // brings the viewport near an edge of them asks for more (see
  // `growTranscriptOverscan`); a grant stays while they are the visible ones.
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
      // An opening transcript asks for an offset past its end, which the
      // browser clamps to the real bottom.
      const top = Math.max(
        0,
        Math.min(
          scrollTop ?? virtualizer.scrollOffset ?? 0,
          virtualizer.getTotalSize() - height,
        ),
      );
      const limits = transcriptOverscanLimits(
        range,
        { top, height },
        (index) =>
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
    // `transcriptOverscanPass` only changes the callback's identity, which is
    // what makes the virtualizer extract its range again.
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
  // Start the window where the transcript will open: the saved offset, or the
  // tail for a first visit and for a chat left at the bottom, clamped to the
  // real bottom by the browser. From offset 0 the
  // first render would mount the oldest sections, then replace them when the
  // open restores or pins the position: several large turns built, styled and
  // laid out for nothing.
  const initialTranscriptOffset = useMemo((): number => {
    const saved = getSavedChatScrollPosition(scrollTarget);
    if (!saved) return Number.MAX_SAFE_INTEGER;
    return saved.atBottom ? Number.MAX_SAFE_INTEGER : saved.top;
  }, [scrollTarget]);
  const pendingChatTurnFocus = useNavigationStore(
    (s) => s.pendingChatTurnFocus,
  );
  // Only an idle, bottom-following transcript can open at its last screen.
  // Restores, deep links, search and interactions can need any row at once.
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
  // A taller or wider panel, or an expanded prompt that collapsed
  // on remount can make the remembered screen too short. Check the real
  // content once, before letting the browser present that partial frame.
  const tailFillsViewport = useCallback((): boolean => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return false;
    const height = viewport.clientHeight;
    return height > 0 && content.clientHeight >= height;
  }, []);
  // Keep the frame responsive. Mount the actual visible sections at the
  // normal time, then prepend the rest with the same keys after that paint.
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
  // The viewport this chat was last shown at, so the first render windows a
  // restored position for its real height instead of a viewport of none (see
  // `rememberTranscriptViewportRect`). Only a hint: the virtualizer reads the
  // real size when it mounts.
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
    // Resolve a prepended page's stable row before rendering/measuring it.
    // A later scrollTop correction races estimate-to-measurement adjustments.
    anchorTo: 'end',
    useAnimationFrameWithResizeObserver: true,
  });
  useLayoutEffect(() => {
    transcriptVirtualizerRef.current = transcriptVirtualizer;
  }, [transcriptVirtualizer]);
  // Overscan is sized from where the viewport sits among the visible
  // sections, and the virtualizer extracts its range again only when those
  // sections change. A scroll inside a long section therefore asks here once
  // the viewport comes close enough to an edge to need the next section.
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
        // Nothing committed yet, or other sections became the visible ones:
        // that render extracts the range and grants its own overscan.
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
  // A host that keeps one list across chat tabs (the pipeline chat panel, plan
  // explore) switches chats in place. The virtualizer reads `initialOffset`
  // only while it holds no offset of its own, so the switched chat's first
  // render would extract sections at the previous chat's position, which the
  // restore or pin below then scrolls away from. Dropping the offset opens the
  // switched chat as a new list would: at its saved offset or its tail.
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

  // Fade content as it scrolls under a pinned head. Toggling the attribute
  // directly avoids a React render on every scroll frame. The opaque backing
  // stays painted even when the fade is a frame late.
  const updateStickyHeadState = useCallback((el: HTMLElement): void => {
    const sections = el.querySelectorAll<HTMLElement>(
      '[data-chat-sticky-section]',
    );
    const finishPerformanceStage = beginTranscriptPerformanceStage(
      'sticky_geometry',
      { sections: sections.length },
    );
    // Showing a fade changes its display. Finish measuring every section
    // before writing any attributes, or switching chats can force a new
    // layout for each prompt above the restored position.
    // Flag only the fade. A group selector on the header makes Chromium
    // restyle the entire prompt subtree for every turn above the viewport.
    const changes: { fade: HTMLElement; stuck: boolean }[] = [];
    sections.forEach((section) => {
      const header = section.querySelector<HTMLElement>(
        '[data-testid="sticky-user-message"]',
      );
      if (!header) return;
      // A sticky head is stuck exactly when it is displaced downward from
      // its natural position at the section top.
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

  // Scroll events drive the pass; this covers everything else that can move
  // sections without scrolling (initial mount at a restored offset, section
  // list changes, expand/collapse relayouts are covered by the scroller's
  // ResizeObserver).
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
      // A row the next transcript drops cannot be found again.
      if (!messageId || !survivingIds.has(messageId)) continue;
      // A pinned prompt holds its viewport offset however the rows under it
      // move, so it cannot stand for the row being read.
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

  // The DOM still shows the previous transcript while this render runs, so
  // this is the last point where the row being read can be measured where the
  // reader left it: by the time an effect runs, React has moved the rows.
  // Measuring here also keeps the work off the scroll path. An anchor whose
  // restore is still waiting for its rows is kept, so a second reorder in the
  // meantime restores the same position instead of the displaced one.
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
        // The virtualizer places the changed rows itself, so the restore
        // waits a frame for that. Keep the row's section in the virtual range
        // meanwhile, without scrolling first: scrollToIndex would emit a
        // user-looking scroll and invalidate the anchor.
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
              // The list can switch chats before this frame, and a fork holds
              // rows with the same ids.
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
      // A transcript can mount before its rich content has reached its final
      // height. Keep retrying an offset that the current layout cannot reach;
      // the content ResizeObserver below will finish the restore later.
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
    // A panel host can move this transcript's container after the offset was
    // restored, e.g. when a worktree switch rebuilds the grid. The move resets
    // scrollTop to 0 and the browser reports that as a scroll event. Reapply
    // the intended offset so the reset is never saved as a user scroll.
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
      // The new parent is not laid out yet. The scroll event or resize caused
      // by its attachment reapplies the position; a stale request expires so
      // it can never swallow a later user scroll.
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
      // A user can scroll before our programmatic-scroll frame settles. Only
      // suppress the event for the offset we actually applied (after clamping).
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
      // Inactive panel tabs remain mounted but collapse to zero height. Ignore
      // that transient layout so it cannot turn a manually scrolled chat into
      // a near-bottom chat that gets pinned when the panel becomes visible.
      if (viewportHeight === 0) {
        finishPerformanceStage({ collapsed: 1 });
        return;
      }
      // Layout is clean inside a resize observation, so these reads are free.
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
    // Observe both the fixed viewport and its content. Markdown, tool output,
    // images, and lazy subtrees can grow after the first layout; observing only
    // the viewport misses that growth and leaves a first visit at the top.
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

  // A worktree/workspace transition normally unmounts the whole panel. Save
  // synchronously during layout cleanup so the last offset is retained even
  // when no final scroll event is emitted by the browser.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    return (): void => {
      // Keep an unreachable saved offset intact. A genuine user scroll clears
      // the pending restore before teardown, so only the clamped programmatic
      // position is excluded here.
      // A panel-tab switch collapses the outgoing panel before React unmounts
      // its chat surface. That zero-height layout clamps scrollTop to 0; keep
      // the offset already captured by the scroll handler instead of
      // overwriting it during cleanup. When no prior position exists,
      // workspace transitions still capture a measurable live offset below.
      const snapshot = transcriptMeasurementSnapshotRef.current;
      const measurements =
        snapshot?.target === scrollTarget ? snapshot.measurements : undefined;
      const saved = getSavedChatScrollPosition(scrollTarget);
      // A pending restoration is authoritative, a ResizeObserver-reported
      // zero-height viewport means the outgoing panel has already collapsed,
      // and a genuine scroll event captured the last user-visible offset before
      // that collapse. Reuse the saved value in those cases without forcing a
      // geometry read. Otherwise capture the live scrollTop: a resize-driven
      // bottom pin can create a saved entry before the native offset changes
      // without emitting a final scroll event during teardown.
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
      // ResizeObserver can lag a same-task panel collapse. The hidden panel
      // already guarantees zero height, so avoid flushing layout to check it.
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

  // On chatId change (tab switch): restore saved scroll position, or default
  // to the bottom for first-time visits and for chats the user left at the
  // bottom, so replies that arrived meanwhile are in view.
  // Content growth within the same chat is handled by ResizeObserver above. Reading scrollHeight synchronously for
  // every message/queue update forces a full transcript layout before the
  // browser has committed rich descendants, then the observer repeats it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    if (lastScrollTargetRef.current !== scrollTarget) {
      activeScrollTargetRef.current = scrollTarget;
      lastSavedScrollSourceRef.current = null;
      const saved = getSavedChatScrollPosition(scrollTarget);
      if (saved !== undefined && !saved.atBottom) {
        // A raw offset: sections above the fold that change height on remount
        // still shift the rows in view (CAN-3705 follow-up).
        pendingScrollTopRef.current = saved.top;
        restorePendingPosition(el);
      } else {
        pendingScrollTopRef.current = null;
        // A first visit, or a chat left following its newest content. Start
        // at the bottom; the content observer keeps it there if descendants
        // grow after layout.
        isNearBottomRef.current = true;
        // This first layout can precede a measurable viewport. Let the resize
        // observer persist the real bottom so teardown can still capture a
        // direct live offset if the panel transitions before that happens.
        pinToBottom(el, false);
      }
      lastScrollTargetRef.current = scrollTarget;
    }
  }, [pinToBottom, restorePendingPosition, scrollTarget]);

  // Sending is a request to be at the tail. Nobody types a prompt hoping to
  // watch it land off-screen. A new prompt from the person (sent now or queued
  // behind a running turn) re-arms bottom-follow even when they had scrolled
  // up, and the content observer keeps the streaming reply in view. Watcher
  // and hook prompts arrive on their own and leave the reader where they are.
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
    // A chat switch adopts the new chat's tail as already seen, and so does a
    // transcript that loads after mount: its prompts were sent before this
    // visit, so the restored offset stands.
    if (previous?.target !== scrollTarget || !previous.hadTranscriptRows)
      return;
    // A queued prompt moving into the transcript (it was followed when
    // queued) or its temporary row trading its id for the persisted one is not
    // a send, so a reader who scrolled up since keeps their place.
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
      // Non-virtual rows use native browser anchoring. Where it did not move
      // the viewport, preserve the same distance from the unchanged tail.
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

  // Dynamic virtual rows can be much taller than their initial estimate.
  // Keep a first visit or an actively followed turn pinned to the real tail as
  // those measurements settle. A manual scroll (or a restored non-tail
  // position) clears `isNearBottomRef`, so this does not steal navigation.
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

  // Click-to-jump for user bubbles: scroll the transcript so the clicked
  // message sits at the top of the panel. For a hoisted sticky header —
  // possibly displaced (stuck) far from its natural spot — the message's real
  // position in history is its section's top. An in-flow message (e.g. a
  // watcher-fired follow-up) instead lands just below its section's pinned
  // head prompt, which would otherwise cover it once the scroll settles.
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

      // A virtualized continuation repeats its section's sticky header. Its
      // canonical first section may not be mounted, so ask the virtualizer to
      // materialize and align that row instead of scrolling to the clone.
      if (
        insideHeader &&
        userMessageId &&
        !canonicalSection &&
        virtualizationEnabled &&
        canonicalSectionIndex >= 0
      ) {
        // The paging lane sits outside the virtual window. Reuse deep-link
        // alignment so the materialized section settles at the viewport inset,
        // including that lane's offset, rather than stopping below it.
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
          // + the inter-item gap the pinned stack keeps below itself.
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
  // Every turn row is memoized. `jumpToUserMessage` is rebuilt whenever the
  // sticky sections change (every streamed token), and `onLoadTurn` is an
  // arbitrary caller prop, so the rows receive latest-ref wrappers whose
  // identity never changes instead of those raw callbacks.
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
  // The prompt whose indexed turn spans each wake's group: a wake's rows,
  // and their files, are in that turn's index.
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
  // Each group's rows from the messages before grouping, which drops rows
  // whose blocks are still paged out: their indexed files stay with them.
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
    // The prompt-id map is updated in place, with the messages.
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
    // The prompt-id map is updated in place, with the messages.
    [framedMessages, runPromptIdsByGroup, transcriptTurnById],
  );
  // Each prompt span's indexed files, once per page of turns, so a wake row
  // gets the same list on every render.
  const spanFilesByPrompt = useMemo(
    () =>
      new Map(
        (transcriptTurns ?? []).map((turn) => [turn.id, spanTurnFiles(turn)]),
      ),
    [transcriptTurns],
  );

  // --- Deep-linked turn focus (ECW-8684) -----------------------------------
  // An automation run row (and any future caller) can ask the transcript to
  // scroll to one user-authored turn. Kept id-driven rather than
  // element-driven so the target does not have to be mounted: for a
  // virtualized transcript the row usually is not.
  const turnFocusHighlightRef = useRef<{
    element: HTMLElement;
    timer: number;
  } | null>(null);
  const turnFocusFrameRef = useRef<number | null>(null);

  // The turn a reveal opens, with the message inside it to show: a tool call
  // (a wake's boundary row), an inline message (a Task card's View), or the
  // head row of a reverted turn. The turn expands, the reverted fold and the
  // step row folding the message open.
  const [callReveal, setCallReveal] = useState<{
    groupId: string;
    request: { messageId: string };
  } | null>(null);
  // The request the pending reveal sent (CAN-9098). It is released once the
  // reveal lands, times out or is cancelled, so a turn that remounts later
  // (scrolled out of the virtualized window and back) is not opened again
  // over the person's own collapse. Identity guards the release: it never
  // clears a newer reveal's request.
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

  // A reveal's pending frames belong to the transcript they were requested
  // for (CAN-9060). A chat switched in place cancels them before it paints,
  // and every retry checks the identity again before it scrolls, so an old
  // section index never moves the new chat's list. Unmount cancels them too
  // (the cleanup effect below the turn-focus consumer).
  const revealTargetRef = useRef(scrollTarget);
  useLayoutEffect(() => {
    if (revealTargetRef.current === scrollTarget) return;
    revealTargetRef.current = scrollTarget;
    clearTurnFocusHighlight();
  }, [clearTurnFocusHighlight, scrollTarget]);

  // `chatCallFocus` rings one row (a tool call or a prompt bubble) instead of
  // its whole section.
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

  // The one place a reveal opens everything that keeps a loaded row from
  // mounting (CAN-9060). `holderId` is the turn the row sits in, or the row's
  // own turn when it heads one; `opensTurn` marks a row its turn folds away:
  // a row inside the turn, or the head row of a reverted turn (CAN-9098).
  // - A Bot's folded silent run renders none of its turns: open the run.
  // - A folded row also needs its turn open. `revealRequest` opens the
  //   collapsed turn, the reverted fold, progressive mounting and the folded
  //   step row (TurnGroupRenderer). Call `clearTurnFocusHighlight` first: it
  //   releases the previous reveal's request.
  // Virtualization is the caller's: it scrolls the section into the window.
  // An unloaded row cannot be opened; Task cards show no View for it
  // (`firstIndexPastGaps`). Returns whether the row may mount only on a
  // later frame.
  const openRowContainers = useCallback(
    (holderId: string, messageId: string, opensTurn: boolean): boolean => {
      const run = silentRuns.get(holderId);
      if (!opensTurn && run === undefined) return false;
      // Opening grows the transcript: leave bottom-follow so the resize
      // cannot pin back to the bottom over the reveal's scroll.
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

  // Where a message sits in the transcript as it renders now. A reveal looks
  // it up again on every try (CAN-9098): an older page landing mid-reveal
  // adds sections before the target and shifts its index. Undefined once the
  // message is no longer loaded.
  const locateMessage = (messageId: string): RevealLocation | undefined => {
    // A human prompt resolves to its canonical head, never a continuation
    // clone. Automatic turns (including resumes) stay inline, so their
    // message anchor can instead live inside another prompt's section.
    const sectionIndex = stickySections.findIndex(
      (candidate) =>
        candidate.key === messageId ||
        stickySectionContainsMessage(candidate, messageId),
    );
    const section = stickySections[sectionIndex];
    if (section === undefined) return undefined;
    // An inline message (a steered reply, an assistant row) sits in its
    // owner turn; any other message heads its own item.
    const ownerItemId = turnHoldingMessage(section, messageId);
    const holderId = ownerItemId ?? messageId;
    let holderReverted = false;
    for (const item of section.items) {
      if (item.kind !== 'turn-group' || item.userMessage.id !== holderId)
        continue;
      // The same turn id the renderer's `isReverted` reads.
      holderReverted = revertedUserMessageIds.has(
        promptTurnOwnerId(item, continuationDiffOwnerByPrompt),
      );
      break;
    }
    return {
      sectionIndex,
      sectionKey: section.key,
      ownerItemId,
      // A reverted turn folds its head row behind the reverted-turn bar.
      foldedHead: ownerItemId === undefined && holderReverted,
      holderReverted,
    };
  };
  // Every reveal retry reads its layout inputs live (CAN-9098): an older
  // page landing mid-reveal can shift the target's section, regroup it into
  // another turn or silent run, and push the transcript across the
  // virtualization threshold. A value captured when the reveal began is stale
  // by its next frame.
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
      // A folded row needs its turn opened. The open request is sent again
      // only when the holder turn or its fold changed on a later try: a page
      // merge regrouped the row, or the turn was reverted mid-reveal.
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
      // Cancels the previous reveal and releases its open request.
      clearTurnFocusHighlight();
      const opening = open(location);
      let openedFor = openKey(location);
      // The turn wrapper holding a folded row: an inline row's owner turn, or
      // the reverted turn the row heads.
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
        // A folded row lands on its own row, once its opened turn renders it.
        if (opensTurn(location))
          return (
            findHolder()?.querySelector<HTMLElement>(
              `[data-chat-message-id="${CSS.escape(userMessageId)}"]`,
            ) ?? undefined
          );
        const section = findSectionElement(location.sectionKey);
        if (location.sectionKey === userMessageId) return section;
        // The item wrapper includes resume markers and sender headings.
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

      // A virtualized section mounts, and an opened turn renders its folded
      // row, only after later frames: settle on the target as it appears.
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
            // The row left the loaded transcript: stop where the list is.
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

  // Latest-ref so the consumption effect does not list `focusUserMessageById`
  // as a dependency: the effect keys on the sticky sections themselves (to
  // retry once a requested page lands) and must not also churn on the scroll
  // helpers rebuilt alongside them.
  const focusUserMessageByIdRef = useRef(focusUserMessageById);
  focusUserMessageByIdRef.current = focusUserMessageById;
  // Cards in this transcript (a Task card's View, CAN-9060) read its rows and
  // reveal one through the same lookup a turn focus uses.
  const revealTranscriptMessage = useCallback((messageId: string): void => {
    focusUserMessageByIdRef.current(messageId);
  }, []);
  const displayedTranscript = useDisplayedTranscriptHandle(
    messages,
    transcriptTurns,
    transcriptMessageOrdinals,
    revealTranscriptMessage,
  );

  // A wake's boundary row brings the tool call that started its task into
  // view, opening the turn and step row that fold it away. Without the call
  // loaded, it falls back to the prompt's bubble.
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
    // Cancels the previous reveal and releases its open request first.
    clearTurnFocusHighlight();
    openRowContainers(call.groupId, call.messageId, true);
    const mountSection = (): void => {
      if (!virtualizationEnabledRef.current) return;
      // Looked up on every try: an older page may have shifted the section.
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
        // The virtualizer re-measures sections as they mount; settle first.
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
  // One history request per pending deep link. A turn older than the loaded
  // window is fetched through `onLoadTurn`; the request stays pending until
  // its row renders or a completed load makes no progress.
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
    // Reused chat ids are valid across projects. Match the owning project for
    // every request, then the worktree when the destination supplied one.
    if (
      worktreeTarget === null ||
      worktreeTarget.projectId !== pendingChatTurnFocus.projectId ||
      (pendingChatTurnFocus.worktreeId !== undefined &&
        worktreeTarget.worktreeId !== pendingChatTurnFocus.worktreeId)
    ) {
      return;
    }
    // Gate on a hydrated transcript, then consume exactly once — either when
    // the turn is honored or when it definitively cannot be. A deleted turn
    // must not leave a dangling request that re-fires against an unrelated
    // chat later, but a turn that merely sits on an older page must not be
    // discarded before that page was requested.
    // Rows drawn a frame after the chat have nothing to scroll to before.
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
    // A tools-loaded continuation has no indexed turn of its own: its
    // projection lives in its prompt's turn, whose span holds it, and it
    // pages through that turn. An older index without the projection still
    // pages through the prompt's turn.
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
          // A prompt's diff shows on its last tools-loaded continuation,
          // where its work ends; its Undo still resets the prompt.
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
          onJumpToMessage={jumpToUserMessage}
          onShowSpawningCall={showSpawningCall}
        />
      );
    const key =
      item.kind === 'turn-group' ? item.userMessage.id : item.message.id;
    // A folded silent run shows only its line, at its first turn; a search
    // hit inside it shows the turns.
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
        // The pointer over this turn, and only this turn, puts its footer in
        // its hovered state (CAN-1521), as does focus inside it. The wrapper
        // reports the pointer and focus, and
        // the footer's own shared `TurnHoverScope` reacts: a `group/turn` class here
        // would make every hover restyle the whole turn (see that component).
        //
        // A user message hoisted into the sticky header is no longer a
        // descendant, so the header reports its hover for this turn by id:
        // see `StickyUserMessageHeader`. Widening the scope to the section
        // instead would also catch every watcher-fired follow-up turn grouped
        // into it, so hovering one turn would reveal every other turn's
        // controls.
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
        {forkDividerIndex === index && forkedFrom && (
          <ForkedFromLink forkedFrom={forkedFrom} />
        )}
      </div>
    );
  };

  // The revert-eligibility gate for the hoisted sticky header mirrors
  // `TurnGroupRenderer`'s own gating for the in-group user bubble.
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
    // Without pinning, the section's user message renders in its turn like
    // any other message, and nothing sticks. A continuation of a section
    // split by the item cap repeats the prompt but not its turn, so its head
    // pins the prompt alone: the header belongs to the turn in the first part.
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
                onJumpToMessage={jumpToUserMessage}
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
  // Widened: the virtualizer returns a missing row for an extracted index it
  // has no measurement for (CAN-7888).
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
    // Rows waiting for the next frame grow no overscan before they mount.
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
    // Schedule a pass only while it would mount another section.
    if (next.every((index) => mounted.has(index))) return undefined;
    // Queued from a frame callback, the next pass renders after this frame
    // has painted the sections already mounted.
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
  // Every row keeps its handle while there is more than one. The host moves
  // rows by entry id and holds the order while any row is open in an editor,
  // so a row not queued yet, or every row during an edit, says why it can't
  // move instead of the whole list losing its handles.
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
  // The row being edited leaves the list; its editor sits in the composer's
  // place, as in the transcript queue.
  // Inside a chat the queue is the Queued tab of the composer's work
  // drawer: it renders into the tab's panel while that tab is open.
  const moveHostQueuedEntry = async (
    entryId: string,
    beforeEntryId: string | null,
    callerReportsFailure: boolean,
  ): Promise<void> => {
    if (!worktreeTarget) {
      if (callerReportsFailure) throw new Error('The queue changed.');
      return;
    }
    // A paired computer's row moves there (CAN-8532).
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
          const creditHeld = isCreditHeldQueuedMessage(message);
          const forceKind = creditHeld
            ? undefined
            : queuedRowForceAction(message, localTurn);
          // A submission awaiting host admission keeps its disabled control
          // behind a streaming turn. It is not a forceable local queue row.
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
              // A renderer-local row has no force action while its turn
              // dispatches or the tab has nothing to recover (CAN-5031).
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
              // Host queues support any row; local eligibility is applied above.
              canForce={!creditHeld}
              anyEditing={anyQueuedEditOpen}
            />
          );
        }}
      />
    ) : null;
  const compactQueueList =
    compactQueueStack === null ? null : inDrawer ? (
      composerWorkDrawer.queuedSlot === null ? null : (
        createPortal(compactQueueStack, composerWorkDrawer.queuedSlot)
      )
    ) : (
      <ComposerTray>{compactQueueStack}</ComposerTray>
    );
  const messageList = (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <OverlayScrollArea
          // The scroller runs 8px past the list, under the composer's top
          // padding (ChatInput's `pt-2`), so scrolled-up text meets the
          // composer box, or the first banner above it, before it fades.
          // `pb-2` gives that 8px back at rest: scrolled to the bottom, the
          // latest line still sits 8px clear of the box.
          //
          // The Activity card's layout may pad the chat's right side and set a
          // negative --chat-scrollbar-inset: the scroll area stretches over
          // that padding to the pane's edge, so its rail sits there and its
          // pointer hover (which reveals the rail) reaches it; the viewport
          // pads the same amount back, so the reading column stays put
          // (ActivityCardChatLayout).
          className="absolute left-0 right-[var(--chat-scrollbar-inset,0px)] top-0 -bottom-2"
          viewportClassName="overflow-x-hidden pl-4 pr-[calc(1rem-var(--chat-scrollbar-inset,0px))] pt-2 pb-2"
          viewportProps={{
            'data-testid': 'chat-message-list-scroll',
            // Let the bottom pin own the offset while older rows join.
            // A rewrapping prompt must not anchor the viewport above it.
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
          // The transcript's height always changes with its DOM, so the
          // content ResizeObserver already catches every growth; a subtree
          // MutationObserver would additionally fire on each streamed token.
          observeMutations={false}
          // Scrolled up, the transcript fades out into the composer (and any
          // banners above it) instead of stopping at a hard edge. At the
          // bottom nothing fades, so the latest line always reads in full.
          // With no composer below, the clipped 8px overhang would hide an
          // 8px fade entirely, so it stays 16px there.
          edgeFadeSize={composerBelow ? 8 : 16}
          edgeFadeEdges="bottom"
        >
          {/* Session replay records this as a same-size placeholder: the
              surrounding panel and navigation stay visible, while the
              recorder skips the transcript's per-token mutations. */}
          <TranscriptReadingColumn
            ref={contentRef}
            data-testid="chat-message-list-content"
          >
            {/* Rows waiting for the next frame: a plain transcript shows
                nothing meanwhile (anything below its rows would sit at the
                top for a frame), a virtual one keeps its window at full
                height so the restored offset already holds. */}
            {!transcriptRowsMounted && !virtualizationEnabled ? null : (
              <>
                {/* Keep the loading lane stable outside the virtual window.
                    On a partial page its observer would sit close enough
                    to the viewport to fetch older pages unintentionally. */}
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
                          // Layout `top` (not `translateY`): a transform would
                          // leave every row's layout position at 0, which breaks
                          // the sticky-header math for the section's hoisted user
                          // message — position: sticky works off layout geometry.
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
                {/* A Claude Mod's log lines: shown here only, never saved. A
                  cloud chat runs in the web core, which draws no Mod surface. */}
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
                {/* A Bot chat's "Waiting for you" rows with no tool call to
                  sit on among the loaded messages (CAN-10159). */}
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
                {/* The one-time Bot modes tip, among this chat's messages
                  rather than pinned above the chat (CAN-10161, CAN-10414).
                  Only a live, writable, open chat records or shows it. */}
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
                {/* The approval-streak card under those rows (CAN-10160). */}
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
                      // That computer withdraws a row on its way only for
                      // itself (CAN-8532).
                      isPairedScope ? undefined : steeringCapabilities,
                    )}
                    {...(chatDeliveryActions !== undefined
                      ? {
                          // A row that computer changes only itself offers
                          // none (CAN-8710).
                          actions: (
                            row: ChatInputDeliveryView,
                          ): ReadonlySet<ChatInputDeliveryAction> =>
                            !chatDeliveryActions || row.hostOnly === true
                              ? NO_DELIVERY_ACTIONS
                              : chatDeliveryEditTokens === true
                                ? PAIRED_TOKENED_DELIVERY_ROW_ACTIONS
                                : PAIRED_DELIVERY_ROW_ACTIONS,
                          requireLocalEdit: true,
                          // That computer checks the editor's session, so
                          // drafts save while typing (CAN-8815).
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
                      // A paired computer's row changes there; the row
                      // shows its refusal (CAN-8532).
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
                          // A Save or Close that computer didn't confirm
                          // keeps its editor waiting for the outcome.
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
                            // The delivery row reports the refusal it names.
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
                {visibleQueuedBubbles.map(({ message, index: i }, pos) => {
                  const creditHeld = isCreditHeldQueuedMessage(message);
                  const forceAction = creditHeld
                    ? undefined
                    : queuedRowForceAction(message, localTurn);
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
                      canForce={i === 0 && !creditHeld}
                      anyEditing={anyQueuedEditOpen}
                    />
                  );
                })}
                {/* Only one-time sends render as bubbles; recurring automations
                  surface as a composer notice (`ScheduledAutomationsNotice`),
                  since a cron job always has a next run and would otherwise pin
                  its prompt under the conversation forever. */}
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
                        // Send now queues behind a foreground turn without a
                        // confirmation; idle or unknown state confirms first.
                        turnRunning:
                          localTurn === 'streaming' ||
                          localTurn === 'dispatching',
                        onEdit: onEditScheduledMessage
                          ? (): void =>
                              onEditScheduledMessage(scheduled.automationId)
                          : undefined,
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
                                        {primaryBot !== null &&
                                        chatIsPrimary ? (
                                          <ChatDetailProvider value="compact">
                                            {messageList}
                                          </ChatDetailProvider>
                                        ) : (
                                          messageList
                                        )}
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
