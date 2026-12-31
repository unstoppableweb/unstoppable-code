import { useLiveShareCommentActions } from '@/live-share/live-share-comments';
import { RevertedTurnSurface } from '@canopy/ui-shared/components/chat';
import { TurnHoverScope } from '@canopy/ui-shared/components/chat/TurnHoverScope';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { ShareSessionControl } from '@/components/shared/ShareSessionControl';
import { ChatWatcherButton } from '@/components/watchers/ChatWatcherButton';
import { useTurnFileLocations } from '@/hooks/useTurnFileLocations';
import { isCoworkChatTarget } from '@/lib/cowork';
import type { FilePathMentionIndex } from '@/lib/filePathMentionIndex';
import type { InvocableMentionIndex } from '@/lib/invocableMentionIndex';
import { canTransferChatSession } from '@/lib/session-transfer-eligibility';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import type { AppliedOrgMemoryTurn, PendingQuestion } from '@/stores/chatStore';
import {
  useChatStore,
  useChatTabRenderState,
  type ChatRenderTarget,
} from '@/stores/chatStore';
import type { TranscriptTurnSummary } from '@canopy/agent-transcript/transcript-storage';
import { displayMessageHasVisual } from '@canopy/desktop-shared/lib/display-message-visual';
import { collectTurnFiles } from '@canopy/desktop-shared/lib/turn-files';
import { useBotProposalRows } from './bot-proposal-rows';
import { useWorkStartRows } from './work-start-rows';
import { useBotApprovalRows } from './bot-approval-rows';
import { useBotDecisionRows } from './bot-decision-rows';
import { useBotWorkRows } from './bot-work-rows';
import { collapsedTurnMessages, keepsToolRow } from './collapsed-turn-messages';
import {
  computeTurnOutcomes,
  computeTurnRecoveredFailures,
  computeTurnSummary,
  getTurnOutcomeStepDetails,
  getTurnOutcomeSteps,
  getTurnSafetyDeniedToolUseIds,
  splitFinalMessages,
  turnReplyText,
} from '@canopy/desktop-shared/lib/turn-utils';
import type {
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
} from '@canopy/protocol/remote-control/shell';
import { ringChatCallFocus } from './chat-call-focus';
import { desktopTurnApprovalWait } from './tool-approval-matching';
import type {
  AgentArtifactReceiptV1,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type TurnDiffData,
} from '@canopy/desktop-shared/types';
import {
  ChatCopyAction,
  PlanCopyAction,
  planCopyStateFromResolution,
  resolvePlanTurn,
  type PlanCopyState,
  type PlanTurnToolCall,
  describeStepCounts,
  formatTurnSummaryAriaLabel,
  countTurnSteps,
  hasTurnOutcomes,
  resolveTurnCompletionStatus,
  TranscriptPagingControls,
  TURN_OUTCOME_ORDER,
  type TurnTerminalStatus,
  TurnFooterRow,
  TurnTextDrawingScope,
  useTurnTextDrawing,
  useLiveThinkingDue,
  TurnOutcomeControl,
  TurnWorkHeader,
  isTurnTimerPaused,
  STEP_GROUP_BODY_CLASS,
  type TurnStartingSetup,
  ToolApprovalWaitProvider,
  NO_TOOL_APPROVAL_WAIT,
  isStartingTurnOutput,
  extractExitPlanModePlan,
  useGroupToolCalls,
  useTurnCollapse,
  RevertedTurnHeader,
  Button,
} from '@canopy/ui-shared/components';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  useWorkCardFolds,
  useWorkCardStackSlots,
  WorkCardFoldContext,
  workCardStackRow,
  WorkCardStackContext,
} from './work-card-stack';
import { useShallow } from 'zustand/react/shallow';
import { AutoArchiveToggleButton } from './AutoArchiveToggleButton';
import { ChatMessageItem, type SpawningCallTarget } from './ChatMessageItem';
import { MemoryUsedDialog } from './MemoryUsedDialog';
import { TurnMemoryControl } from './TurnMemoryControl';
import { ForkChatButton } from './ForkChatButton';
import { CloudForkNotice } from './CloudForkNotice';
import {
  cloudForkKey,
  cloudForkOpensItsTask,
  forkCloudChat,
  useCloudForkStore,
} from '@/stores/chat/web-core/cloud-forks';
import { useStore } from 'zustand';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import { ResetToPointDialog } from './ResetToPointDialog';
import { TurnMoreActions } from './TurnMoreActions';
import { DesktopAgentActivitySection } from './DesktopAgentActivitySection';
import { RunCommentsButton } from './RunCommentsButton';
import { StickyTurnHeaderPortal } from './sticky-turn-header-slot';
import { CleanToolStepGroup } from './ToolStepGroup';
import { TurnDiffSummary } from './TurnDiffSummary';
import {
  continuationPromptId,
  EVIDENCE_MESSAGE_ID,
  type SpanTurnFiles,
} from './continuation-transcript-turns';
import { hasForkableAssistantContent } from './incremental-turn-groups';
import { TurnFeedbackSlot } from './TurnFeedbackHosts';
import { TurnTimer } from './TurnTimer';
import {
  TurnReadAloudAction,
  useReadAloudActiveKey,
  useVoiceFeatures,
} from '@canopy/ui-app/voice';
import { AgentSentRunsProvider } from '@canopy/ui-shared';
import {
  agentSentReadKeyMessageId,
  userMessageCopyText,
} from './user-message-presentation';
import {
  agentSentBodyRows as agentSentBodyRowsOf,
  readAloudHolder,
  readAloudHolders,
} from './agent-sent-drawn-rows';
import { readStickyUserHeight } from './sticky-user-height';
import {
  segmentCleanSteps,
  stepPieceOf,
  turnStepCounts,
} from './tool-step-groups';
import type { DisplayMessage, TurnGroup, TurnSummaryCounts } from './types';
import { TASK_MGMT_TOOLS, toChatShareState } from './types';

const PROGRESSIVE_TURN_MESSAGE_THRESHOLD = 100;
const PROGRESSIVE_TURN_MESSAGE_BATCH = 16;

const SECTION_SCROLL_DURATION_MS = 320;

const LANDING_RETRY_MS = 2000;

const NO_APPROVALS: readonly ApprovalRequestEvent[] = [];

interface TurnHeaderTimer {
  startedAt?: number;
  completedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
}

const activeScrollTravel = new WeakMap<HTMLElement, () => void>();

export function forkCutPoint(group: TurnGroup, compacted: boolean): string {
  if (group.userMessage.role !== 'user') return group.timerMessage.id;
  const owner = group.timerMessage.blocks[0];
  return compacted && owner?.type === 'turn_timer' && owner.turnId !== undefined
    ? group.timerMessage.id
    : group.userMessage.id;
}

function ownEvidence<Entry extends { readonly key: string }>(
  evidence: readonly Entry[],
  ownRowIds: readonly string[],
): Entry[] {
  const ownRows = new Set(ownRowIds.map((id) => JSON.stringify(id)));
  return evidence.filter((file) => {
    const encodedId = EVIDENCE_MESSAGE_ID.exec(file.key)?.[1];
    return encodedId !== undefined && ownRows.has(encodedId);
  });
}

export function resumedRunPromptIds(
  head: TurnGroup['userMessage'],
  receiptOwnerId: string,
  runPromptIds: readonly string[] | undefined,
): readonly string[] {
  if (head.role === 'user' || runPromptIds === undefined) return NO_PROMPT_IDS;
  return runPromptIds.filter((id) => id !== receiptOwnerId);
}
const NO_PROMPT_IDS: readonly string[] = [];
export function recordedTurnEnd(
  group: TurnGroup,
  turnOutcome: TurnTimerOutcome | undefined,
  promptRunsLater = false,
  recordPromptId?: string,
): { ownerIsHeadRun: boolean; recordedOutcome: TurnTimerOutcome | undefined } {
  const block = group.timerMessage.blocks[0];
  const owner =
    group.timerMessage.blocks.length === 1 &&
    block?.type === 'turn_timer' &&
    block.turnId !== undefined
      ? block
      : null;
  if (owner === null)
    return { ownerIsHeadRun: true, recordedOutcome: turnOutcome };
  const ownerIsHeadRun =
    group.userMessage.role === 'user'
      ? owner.userMessageId === group.userMessage.id && !promptRunsLater
      : group.userMessage.id === `${group.timerMessage.id}:wake` ||
        (recordPromptId !== undefined &&
          owner.userMessageId === recordPromptId);
  return {
    ownerIsHeadRun,
    recordedOutcome: ownerIsHeadRun
      ? (turnOutcome ?? owner.outcome)
      : owner.outcome,
  };
}
type TurnTimerOutcome = 'completed' | 'cancelled' | 'failed';
export function turnFilesForGroup(
  transcriptTurn: TranscriptTurnSummary | undefined,
  groupComplete: boolean,
  messages: Parameters<typeof collectTurnFiles>[0],
  spanFiles: TranscriptTurnSummary['files'] = transcriptTurn?.files,
  ownRowIds: readonly string[] = messages.map((message) => message.id),
  spanEvidenceByRow?: SpanTurnFiles['evidenceByRow'],
): ReturnType<typeof collectTurnFiles> {
  if (transcriptTurn?.before !== undefined) {
    return transcriptTurn.files && transcriptTurn.complete && groupComplete
      ? transcriptTurn.files
      : collectTurnFiles(messages, transcriptTurn.files);
  }
  const withEvidence = spanFiles?.find((file) => file.evidence);
  if (withEvidence?.evidence === undefined) {
    return transcriptTurn?.files && transcriptTurn.complete && groupComplete
      ? transcriptTurn.files
      : collectTurnFiles(messages, transcriptTurn?.files);
  }
  const evidence = spanEvidenceByRow
    ? ownRowIds.flatMap((id) => spanEvidenceByRow.get(JSON.stringify(id)) ?? [])
    : ownEvidence(withEvidence.evidence, ownRowIds);
  const records = evidence.map((file) => {
    const { key, ...record } = file;
    void key;
    return record;
  });
  const [first, ...rest] = records;
  return collectTurnFiles(
    messages,
    first === undefined ? [] : [{ ...first, evidence }, ...rest],
  );
}

function startScrollTravel(
  scroller: HTMLElement,
  measure: () => number,
): () => void {
  activeScrollTravel.get(scroller)?.();
  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    scroller.removeEventListener('wheel', cancel);
    document.removeEventListener('pointerdown', cancel, true);
    document.removeEventListener('keydown', cancel, true);
    if (activeScrollTravel.get(scroller) === cancel) {
      activeScrollTravel.delete(scroller);
    }
  };
  activeScrollTravel.set(scroller, cancel);
  scroller.addEventListener('wheel', cancel, { passive: true, once: true });
  document.addEventListener('pointerdown', cancel, true);
  document.addEventListener('keydown', cancel, true);

  if (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    let settleFrame = 0;
    const settle = (): void => {
      if (cancelled) return;
      scroller.scrollTop = measure();
      settleFrame += 1;
      if (settleFrame < 4) requestAnimationFrame(settle);
      else cancel();
    };
    requestAnimationFrame(settle);
    return cancel;
  }

  const from = scroller.scrollTop;
  const startedAt = performance.now();
  const step = (now: number): void => {
    if (cancelled) return;
    const to = measure();
    const progress = Math.min(
      1,
      (now - startedAt) / SECTION_SCROLL_DURATION_MS,
    );
    const eased = 1 - (1 - progress) ** 3;
    scroller.scrollTop = from + (to - from) * eased;
    if (progress < 1) {
      requestAnimationFrame(step);
      return;
    }
    cancel();
  };
  requestAnimationFrame(step);
  return cancel;
}

function contentOffsetTop(element: HTMLElement, scroller: HTMLElement): number {
  return (
    element.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop
  );
}

function landOnToolRow(
  row: HTMLElement,
  origin: HTMLElement | null,
  control: HTMLElement | null = null,
): (() => void) | undefined {
  const scroller = row.closest('[data-testid="chat-message-list-scroll"]');
  const toggle =
    row.querySelector<HTMLElement>('button[aria-expanded]') ??
    row.querySelector<HTMLElement>('button');
  let cancelTravel: (() => void) | undefined;
  if (scroller instanceof HTMLElement) {
    const section = row.closest('[data-chat-sticky-section]');
    const scrollerInset =
      Number.parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
    const pinnedHead =
      section instanceof HTMLElement ? readStickyUserHeight(section) : 0;
    const overlayInset = scrollerInset + pinnedHead + 8;
    cancelTravel = startScrollTravel(scroller, () => {
      const room = scroller.clientHeight - row.getBoundingClientRect().height;
      return contentOffsetTop(row, scroller) - Math.max(overlayInset, room / 3);
    });
  }
  const active = document.activeElement;
  const focusIsOurs =
    active === null ||
    active === document.body ||
    active === origin ||
    (control !== null && active === control);
  if (toggle && focusIsOurs) toggle.focus({ preventScroll: true });
  return cancelTravel;
}

type SummaryActionHandler = (
  origin: HTMLElement,
  control: HTMLElement | null,
) => void;

function DesktopCollapsedTurnSummary({
  counts,
  outcomes,
  recoveredFailed,
  outcomeSteps,
  isExpanded,
  onToggle,
  onJumpToOutcome,
  userMessageId,
  timer,
  outcome,
  pinned = false,
  memory,
}: {
  counts: TurnSummaryCounts;
  outcomes?: TurnOutcomeCounts;
  recoveredFailed?: number;
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
  isExpanded: boolean;
  onToggle: SummaryActionHandler;
  onJumpToOutcome?: (
    origin: HTMLElement,
    control: HTMLElement | null,
    toolUseId?: string,
  ) => void;
  userMessageId?: string;
  timer?: TurnHeaderTimer;
  outcome?: TurnTerminalStatus;
  pinned?: boolean;
  memory?: (leadingSeparator: boolean) => ReactNode;
}): JSX.Element {
  const headerRef = useRef<HTMLButtonElement>(null);
  const banner = (): HTMLElement | null => headerRef.current;
  useEffect(() => {
    const scroller = headerRef.current?.closest(
      '[data-testid="chat-message-list-scroll"]',
    );
    return (): void => {
      if (scroller instanceof HTMLElement) activeScrollTravel.get(scroller)?.();
    };
  }, [userMessageId]);

  const stepCounts = turnStepCounts(counts);

  const handleToggle = (event: MouseEvent<HTMLButtonElement>): void => {
    const wasExpanded = isExpanded;
    const section = event.currentTarget.closest('[data-chat-sticky-section]');
    const turnGroup = event.currentTarget.closest('[data-chat-turn-group]');
    const scroller = event.currentTarget.closest(
      '[data-testid="chat-message-list-scroll"]',
    );
    onToggle(banner() ?? event.currentTarget, event.currentTarget);
    if (wasExpanded) return;
    if (!(section instanceof HTMLElement)) return;
    if (!(scroller instanceof HTMLElement)) return;

    const scrollerInset =
      Number.parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;

    const headsSection =
      turnGroup instanceof HTMLElement &&
      section.querySelector(
        `[data-sticky-user-message-id="${CSS.escape(turnGroup.dataset.chatTurnGroup ?? '')}"]`,
      ) !== null;
    const target =
      turnGroup instanceof HTMLElement && !headsSection ? turnGroup : section;
    const pinnedHeadHeight =
      target === section ? 0 : readStickyUserHeight(section);
    const pinnedHeadInset = pinnedHeadHeight > 0 ? pinnedHeadHeight + 8 : 0;
    const restingInset = scrollerInset + pinnedHeadInset;
    startScrollTravel(
      scroller,
      () => contentOffsetTop(target, scroller) - restingInset,
    );
  };

  const jumpToOutcome = onJumpToOutcome
    ? (toolUseId?: string): void => {
        const origin = banner();
        if (!origin) return;
        const active = document.activeElement;
        onJumpToOutcome(
          origin,
          active instanceof HTMLElement ? active : null,
          toolUseId,
        );
      }
    : undefined;
  const outcomeControl = hasTurnOutcomes(outcomes) ? (
    <TurnOutcomeControl
      outcomes={outcomes}
      recoveredFailed={recoveredFailed}
      outcomeSteps={outcomeSteps}
      onJumpToOutcome={jumpToOutcome}
      leadingSeparator={false}
    />
  ) : undefined;

  return (
    <TurnWorkHeader
      ref={headerRef}
      startedAt={timer?.startedAt}
      finishedAt={timer?.completedAt ?? null}
      pausedAt={timer?.pausedAt}
      resumedAt={timer?.resumedAt}
      accumulatedPausedDurationMs={timer?.accumulatedPausedDurationMs}
      live={false}
      completionStatus={outcome ?? 'complete'}
      expandable
      isOpen={isExpanded}
      onToggle={handleToggle}
      ariaLabel={(label) =>
        formatTurnSummaryAriaLabel(stepCounts, outcomes, recoveredFailed, label)
      }
      title={describeStepCounts(stepCounts) || undefined}
      stepCount={countTurnSteps(stepCounts)}
      outcome={
        outcomeControl || memory ? (
          <>
            {outcomeControl}
            {memory?.(outcomeControl !== undefined)}
          </>
        ) : undefined
      }
      pinned={pinned}
      dataTestId="turn-work-header"
    />
  );
}

function RevertedTurnWrapper({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return <RevertedTurnSurface>{children}</RevertedTurnSurface>;
}

const TurnGroupContent = memo(function TurnGroupContent({
  transcriptTurn,
  spanFiles,
  ownRowIds,
  runPromptIds,
  indexedRunDenials,
  promptRunsLater = false,
  recordPromptId,
  spanEvidenceByRow,
  historyTurn,
  hideTurnDiffSummary = false,
  resetTurnId,
  continuationActive = false,
  onLoadHistory,
  searchMessageId,
  historyLoading = false,
  historyError = null,
  historySuspended = false,
  chatId,
  group,
  outputlessAutoResume,
  pendingTimer = false,
  submittedAt,
  starting = false,
  startingSetup,
  waitingForApproval = false,
  chatPendingQuestions,
  turnDiff,
  appliedMemory,
  isLastTurnGroup,
  isLastForkableTurnGroup,
  onResetToPoint,
  isReverted = false,
  targetOverride,
  hideBranchActions = false,
  sourceSdkSessionId,
  suppressActiveForkAction = false,
  invocableMentionIndex,
  filePathMentionIndex,
  agentArtifacts = [],
  hideUserMessage = false,
  forceExpandedUserMessage = false,
  onJumpToMessage,
  onShowSpawningCall,
  revealRequest,
}: {
  transcriptTurn?: TranscriptTurnSummary;
  spanFiles?: TranscriptTurnSummary['files'];
  ownRowIds?: readonly string[];
  runPromptIds?: readonly string[];
  indexedRunDenials?: readonly string[];
  promptRunsLater?: boolean;
  recordPromptId?: string;
  spanEvidenceByRow?: SpanTurnFiles['evidenceByRow'];
  historyTurn?: TranscriptTurnSummary;
  hideTurnDiffSummary?: boolean;
  resetTurnId?: string;
  continuationActive?: boolean;
  onLoadHistory?: (userMessageId: string) => void | Promise<void>;
  searchMessageId?: string;
  historyLoading?: boolean;
  historyError?: string | null;
  historySuspended?: boolean;
  chatId?: string;
  group: TurnGroup;
  outputlessAutoResume?: boolean;
  pendingTimer?: boolean;
  submittedAt?: number;
  starting?: boolean;
  startingSetup?: TurnStartingSetup;
  waitingForApproval?: boolean;
  chatPendingQuestions: PendingQuestion[];
  turnDiff?: TurnDiffData;
  appliedMemory?: AppliedOrgMemoryTurn;
  isLastTurnGroup: boolean;
  isLastForkableTurnGroup: boolean;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  isReverted?: boolean;
  targetOverride?: { projectId: string; worktreeId: string; chatId: string };
  hideBranchActions?: boolean;
  sourceSdkSessionId?: string;
  suppressActiveForkAction?: boolean;
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  agentArtifacts?: readonly AgentArtifactReceiptV1[];
  hideUserMessage?: boolean;
  forceExpandedUserMessage?: boolean;
  onJumpToMessage?: (element: HTMLElement) => void;
  onShowSpawningCall?: (target: SpawningCallTarget) => void;
  revealRequest?: { messageId: string };
}): JSX.Element {
  const forkTab = useChatStore((s) => s.forkTab);
  const turnFiles = useMemo(
    () =>
      turnFilesForGroup(
        transcriptTurn,
        group.isComplete,
        group.assistantMessages,
        spanFiles ?? transcriptTurn?.files,
        ownRowIds,
        spanEvidenceByRow,
      ),
    [
      transcriptTurn,
      group.isComplete,
      group.assistantMessages,
      spanFiles,
      ownRowIds,
      spanEvidenceByRow,
    ],
  );
  const branchTab = useChatStore((s) => s.branchTab);
  const setAutoArchiveForActiveTurn = useChatStore(
    (s) => s.setAutoArchiveForActiveTurn,
  );
  const selectedWorktreeProjectId = useChatStore(
    (s) => targetOverride?.projectId ?? s.selectedWorktree?.projectId,
  );
  const selectedWorktreeWorktreeId = useChatStore(
    (s) => targetOverride?.worktreeId ?? s.selectedWorktree?.worktreeId,
  );
  const { chatTabFork, chatTaskFork } = useScopeCapabilities({
    projectId: selectedWorktreeProjectId ?? '',
  });
  const chatTarget = useMemo(
    (): ChatRenderTarget | null =>
      chatId !== undefined &&
      selectedWorktreeProjectId !== undefined &&
      selectedWorktreeWorktreeId !== undefined
        ? {
            projectId: selectedWorktreeProjectId,
            worktreeId: selectedWorktreeWorktreeId,
            chatId,
          }
        : null,
    [chatId, selectedWorktreeProjectId, selectedWorktreeWorktreeId],
  );
  const hasRoutingTarget =
    !!chatId && !!selectedWorktreeProjectId && !!selectedWorktreeWorktreeId;
  const routedChatTarget =
    hasRoutingTarget && chatTarget !== null ? chatTarget : undefined;
  const { located: locatedTurnFiles } = useTurnFileLocations(
    routedChatTarget,
    turnFiles,
    group.isComplete,
  );
  const modelRoutingStartedAt = useChatTabRenderState(chatTarget, ({ tab }) =>
    hasRoutingTarget ? tab?.modelRoutingStartedAt : undefined,
  );
  const autoRoutedModel = useChatTabRenderState(chatTarget, ({ tab }) =>
    hasRoutingTarget
      ? tab?.autoRoutedModels?.[group.userMessage.id]
      : undefined,
  );
  const recordKey = recordPromptId ?? group.userMessage.id;
  const turnOutcome = useChatTabRenderState(
    chatTarget,
    ({ tab }) =>
      tab?.turnEnds?.[recordKey]?.outcome ??
      tab?.unacceptedTurnEnds?.[recordKey],
  );
  const turnInterrupted = useChatTabRenderState(
    chatTarget,
    ({ tab }) => tab?.interruptedTurns?.[recordKey] !== undefined,
  );
  const [showChoosingModel, setShowChoosingModel] = useState(false);

  const groupToolCalls = useGroupToolCalls();
  useEffect(() => {
    if (modelRoutingStartedAt === undefined) {
      setShowChoosingModel(false);
      return;
    }
    const remaining = Math.max(0, 250 - (Date.now() - modelRoutingStartedAt));
    const timeout = window.setTimeout(
      () => setShowChoosingModel(true),
      remaining,
    );
    return (): void => window.clearTimeout(timeout);
  }, [modelRoutingStartedAt]);
  const isCodeReviewChat =
    selectedWorktreeProjectId === CODE_REVIEW_CHAT_PROJECT_ID;
  const forkTarget = targetOverride
    ? {
        projectId: targetOverride.projectId,
        worktreeId: targetOverride.worktreeId,
      }
    : undefined;
  const autoArchiveTurnState = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab }) => {
      if (!tab || tab.kind === 'file') {
        return null;
      }
      return {
        enabled: tab.autoArchive === true,
        visible:
          tab.autoArchive === true || tab.autoArchiveToggleVisible === true,
      };
    }),
  );
  const shareTabState = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab }) => {
      if (!tab || tab.kind === 'file') {
        return null;
      }
      return toChatShareState(tab);
    }),
  );
  const readOnly = useWorkspaceIsReadOnly();
  const canBranch =
    !readOnly &&
    !hideBranchActions &&
    selectedWorktreeProjectId !== undefined &&
    !isCoworkChatTarget(selectedWorktreeProjectId);
  const [collapsed, setIsCollapsed] = useTurnCollapse(group.isComplete);
  const [searchFoldedFor, setSearchFoldedFor] = useState<string>();
  const [foldSearchId, setFoldSearchId] = useState(searchMessageId);
  if (foldSearchId !== searchMessageId) {
    setFoldSearchId(searchMessageId);
    setSearchFoldedFor(undefined);
  }
  const isCollapsed =
    searchMessageId !== undefined && searchFoldedFor !== searchMessageId
      ? false
      : collapsed;
  const [progressiveMessageTick, setProgressiveMessageTick] = useState(0);
  const userMessageId = group.userMessage.id;
  const receiptOwnerId =
    continuationPromptId(group.userMessage) ?? userMessageId;
  const progressivelyMountedMessageIdsRef = useRef<Set<string>>(new Set());
  const progressiveTurnIdRef = useRef(userMessageId);
  if (progressiveTurnIdRef.current !== userMessageId) {
    progressiveTurnIdRef.current = userMessageId;
    progressivelyMountedMessageIdsRef.current.clear();
  }
  const onLoadHistoryRef = useRef(onLoadHistory);
  onLoadHistoryRef.current = onLoadHistory;
  const pagingTurn = transcriptTurn ?? historyTurn;
  const pagingTurnId = pagingTurn?.id ?? userMessageId;
  const loadHistory = useCallback(
    (): void | Promise<void> => onLoadHistoryRef.current?.(pagingTurnId),
    [pagingTurnId],
  );
  useEffect(() => {
    if (
      group.isComplete &&
      transcriptTurn?.complete === false &&
      transcriptTurn.before !== undefined &&
      !historySuspended &&
      !historyError
    )
      void loadHistory();
  }, [
    group.isComplete,
    transcriptTurn,
    historySuspended,
    historyError,
    loadHistory,
  ]);
  const [landing, setLanding] = useState<{
    origin: HTMLElement;
    control: HTMLElement | null;
    toolUseId?: string;
  } | null>(null);
  const expansionRequest = useRef(0);
  const expansionPending = useRef(false);
  const landingTravel = useRef<(() => void) | undefined>(undefined);
  useEffect(
    () => (): void => {
      expansionRequest.current += 1;
      expansionPending.current = false;
      landingTravel.current?.();
    },
    [userMessageId],
  );
  useEffect(() => {
    if (isCollapsed) landingTravel.current?.();
  }, [isCollapsed]);
  const [revealMessageId, setRevealMessageId] = useState<string | undefined>();
  const toggleCollapsed = (): void => {
    const request = ++expansionRequest.current;
    setLanding(null);
    landingTravel.current?.();
    if (expansionPending.current) {
      expansionPending.current = false;
      return;
    }
    if (!isCollapsed) setRevealMessageId(undefined);
    progressivelyMountedMessageIdsRef.current.clear();
    if (isCollapsed && pagingTurn?.before !== undefined && onLoadHistory) {
      expansionPending.current = true;
      const finish = (): void => {
        if (expansionRequest.current !== request) return;
        expansionPending.current = false;
        setProgressiveMessageTick((current) => current + 1);
        setIsCollapsed(false);
      };
      void Promise.resolve()
        .then(loadHistory)
        .then(finish, (): void => {
          if (expansionRequest.current !== request) return;
          setLanding(null);
          finish();
        });
    } else if (isCollapsed) {
      setProgressiveMessageTick((current) => current + 1);
      setIsCollapsed(false);
    } else {
      setProgressiveMessageTick((current) => current + 1);
      setIsCollapsed(true);
      setSearchFoldedFor(searchMessageId);
    }
  };
  const [isRevertedCollapsed, setIsRevertedCollapsed] = useState(isReverted);
  const prevRevertedRef = useRef(isReverted);

  useEffect(() => {
    if (!prevRevertedRef.current && isReverted) {
      setIsRevertedCollapsed(true);
    }
    prevRevertedRef.current = isReverted;
  }, [isReverted]);

  useLayoutEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.messageId !== userMessageId) setIsCollapsed(false);
    setIsRevertedCollapsed(false);
  }, [revealRequest, setIsCollapsed, userMessageId]);

  const { intermediateMessages, finalMessages, trailingToolMessages } =
    useMemo(() => {
      if (transcriptTurn?.before === undefined)
        return splitFinalMessages(group.assistantMessages);
      const finalIds = new Set(transcriptTurn.finalMessageIds);
      return {
        finalMessages: group.assistantMessages.filter((message) =>
          finalIds.has(message.id),
        ),
        intermediateMessages: group.assistantMessages.filter(
          (message) => !finalIds.has(message.id),
        ),
        trailingToolMessages: [],
      };
    }, [group.assistantMessages, transcriptTurn]);

  const projectedSummary =
    transcriptTurn?.before !== undefined ? transcriptTurn.summary : undefined;
  const summary = useMemo(
    () =>
      projectedSummary ??
      computeTurnSummary([...intermediateMessages, ...trailingToolMessages]),
    [projectedSummary, intermediateMessages, trailingToolMessages],
  );

  const projectedDeniedToolUseIds = transcriptTurn?.deniedToolUseIds;
  const resumedPromptIds = useMemo(
    () => resumedRunPromptIds(group.userMessage, receiptOwnerId, runPromptIds),
    [group.userMessage, receiptOwnerId, runPromptIds],
  );
  const deniedToolUseIds = useMemo(
    () =>
      resumedPromptIds.length === 0
        ? projectedDeniedToolUseIds
        : [
            ...(projectedDeniedToolUseIds ?? []),
            ...(indexedRunDenials ?? []),
            ...resumedPromptIds.flatMap((promptId) =>
              getTurnSafetyDeniedToolUseIds(group.assistantMessages, promptId),
            ),
          ],
    [
      projectedDeniedToolUseIds,
      indexedRunDenials,
      group.assistantMessages,
      resumedPromptIds,
    ],
  );
  const cleanDeniedToolUseIds = useMemo(
    () =>
      new Set([
        ...getTurnSafetyDeniedToolUseIds(
          group.assistantMessages,
          receiptOwnerId,
        ),
        ...(deniedToolUseIds ?? []),
      ]),
    [group.assistantMessages, receiptOwnerId, deniedToolUseIds],
  );
  const turnSettled =
    group.isComplete &&
    group.timerMessage.blocks.some(
      (block) =>
        block.type === 'turn_timer' && typeof block.completedAt === 'number',
    );
  const pagedTurn = transcriptTurn?.before !== undefined;
  const outcomeEvidence = useMemo(
    () => ({ settled: turnSettled, resultsComplete: !pagedTurn }),
    [turnSettled, pagedTurn],
  );
  const usesProjectedOutcomes =
    transcriptTurn?.before !== undefined ||
    (transcriptTurn?.complete === true &&
      projectedDeniedToolUseIds === undefined);
  const computedOutcomes = useMemo(
    () =>
      usesProjectedOutcomes
        ? undefined
        : computeTurnOutcomes(
            [...intermediateMessages, ...trailingToolMessages],
            group.assistantMessages,
            receiptOwnerId,
            deniedToolUseIds,
            outcomeEvidence,
          ),
    [
      usesProjectedOutcomes,
      intermediateMessages,
      trailingToolMessages,
      group.assistantMessages,
      receiptOwnerId,
      deniedToolUseIds,
      outcomeEvidence,
    ],
  );
  const outcomes = usesProjectedOutcomes
    ? transcriptTurn?.outcomes
    : computedOutcomes;
  const computedRecoveredFailed = useMemo(
    () =>
      usesProjectedOutcomes || !computedOutcomes?.failed
        ? 0
        : computeTurnRecoveredFailures(
            [...intermediateMessages, ...trailingToolMessages],
            group.assistantMessages,
            receiptOwnerId,
            deniedToolUseIds,
            outcomeEvidence,
          ),
    [
      usesProjectedOutcomes,
      computedOutcomes?.failed,
      intermediateMessages,
      trailingToolMessages,
      group.assistantMessages,
      receiptOwnerId,
      deniedToolUseIds,
      outcomeEvidence,
    ],
  );
  const recoveredFailed = usesProjectedOutcomes
    ? transcriptTurn?.recoveredFailed
    : computedRecoveredFailed;
  const hasOutcomes = hasTurnOutcomes(outcomes);
  const outcomeSteps = useMemo(
    () =>
      pagedTurn || !hasOutcomes
        ? undefined
        : getTurnOutcomeStepDetails(
            [...intermediateMessages, ...trailingToolMessages],
            group.assistantMessages,
            receiptOwnerId,
            deniedToolUseIds,
            outcomeEvidence,
          ),
    [
      pagedTurn,
      hasOutcomes,
      intermediateMessages,
      trailingToolMessages,
      group.assistantMessages,
      receiptOwnerId,
      deniedToolUseIds,
      outcomeEvidence,
    ],
  );
  const landingStep = useMemo(() => {
    if (landing === null) return undefined;
    const steps = getTurnOutcomeSteps(
      [...intermediateMessages, ...trailingToolMessages],
      group.assistantMessages,
      receiptOwnerId,
      deniedToolUseIds,
      outcomeEvidence,
    );
    const requested =
      landing.toolUseId === undefined
        ? undefined
        : steps.find((candidate) => candidate.toolUseId === landing.toolUseId);
    if (requested === undefined && usesProjectedOutcomes) {
      const kind = outcomes?.blocked
        ? 'blocked'
        : outcomes?.failed
          ? 'failed'
          : 'interrupted';
      if (
        !outcomes ||
        steps.filter((step) => step.outcome === kind).length !== outcomes[kind]
      )
        return undefined;
    }
    const step =
      requested ??
      TURN_OUTCOME_ORDER.map((kind) =>
        steps.find((candidate) => candidate.outcome === kind),
      ).find((candidate) => candidate !== undefined);
    if (!step) return undefined;
    const message = group.assistantMessages.find((candidate) =>
      candidate.blocks.some(
        (block) =>
          (block.type === 'tool_use' ||
            block.type === 'workflow' ||
            block.type === 'agent') &&
          block.toolUseId === step.toolUseId,
      ),
    );
    return message
      ? { toolUseId: step.toolUseId, messageId: message.id }
      : undefined;
  }, [
    landing,
    intermediateMessages,
    trailingToolMessages,
    group.assistantMessages,
    outcomes,
    receiptOwnerId,
    usesProjectedOutcomes,
    deniedToolUseIds,
    outcomeEvidence,
  ]);
  const landingMessageId = landingStep?.messageId;
  useEffect(() => {
    if (landingMessageId !== undefined) setRevealMessageId(landingMessageId);
  }, [landingMessageId]);
  useEffect(() => {
    setLanding(null);
    setRevealMessageId(undefined);
  }, [userMessageId]);
  useEffect(() => {
    if (landing === null) return;
    const cancel = (): void => setLanding(null);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('keydown', cancel, true);
    document.addEventListener('wheel', cancel, {
      capture: true,
      passive: true,
    });
    return (): void => {
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('keydown', cancel, true);
      document.removeEventListener('wheel', cancel, true);
    };
  }, [landing]);
  const toggleSummary: SummaryActionHandler = (origin, control): void => {
    const expanding = isCollapsed && !expansionPending.current;
    toggleCollapsed();
    if (expanding && hasTurnOutcomes(outcomes)) {
      setLanding({ origin, control });
    }
  };
  const jumpToOutcome = (
    origin: HTMLElement,
    control: HTMLElement | null,
    toolUseId?: string,
  ): void => {
    if (isCollapsed && !expansionPending.current) toggleCollapsed();
    setLanding({ origin, control, toolUseId });
  };

  const hasIntermediateContent =
    pagingTurn?.before !== undefined ||
    intermediateMessages.length > 0 ||
    trailingToolMessages.length > 0;

  const hasVisibleFinalContent = useMemo(
    () =>
      finalMessages.some(
        (m) =>
          !m.blocks.every(
            (b) =>
              (b.type === 'tool_use' && TASK_MGMT_TOOLS.has(b.toolName)) ||
              b.type === 'turn_timer',
          ),
      ),
    [finalMessages],
  );

  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const workCardFolds = useWorkCardFolds(group.assistantMessages, botsEnabled);
  const keepsOwnRow = useBotApprovalRows(
    useBotWorkRows(
      useBotDecisionRows(
        useWorkStartRows(useBotProposalRows(chatId), workCardFolds),
      ),
    ),
  );
  const needsCollapsedMessages =
    group.isComplete &&
    (isCollapsed ||
      (searchMessageId === undefined &&
        group.assistantMessages.length >= PROGRESSIVE_TURN_MESSAGE_THRESHOLD));
  const voice = useVoiceFeatures();
  const readAloudItems = useMemo(() => readAloudHolders([group]), [group]);
  const readingKey = useReadAloudActiveKey(
    voice,
    useCallback(
      (key: string) => readAloudHolder(readAloudItems, key) !== undefined,
      [readAloudItems],
    ),
  );
  const readingMessageId =
    readingKey === null
      ? null
      : (agentSentReadKeyMessageId(readingKey) ?? readingKey);
  const collapsedMessages = useMemo(() => {
    if (!needsCollapsedMessages) return [];
    const retainedFinalMessages = finalMessages.filter((message) => {
      const isTaskMgmtOnly =
        message.blocks.length > 0 &&
        message.blocks.every(
          (block) =>
            (block.type === 'tool_use' &&
              TASK_MGMT_TOOLS.has(block.toolName)) ||
            block.type === 'turn_timer',
        );
      return (
        !isTaskMgmtOnly || !(hasIntermediateContent || hasVisibleFinalContent)
      );
    });
    const retainedQuestionIds = new Set(
      chatPendingQuestions
        .filter((question) => question.dismissedAt === undefined)
        .map((question) => question.requestId),
    );
    return collapsedTurnMessages(
      group.assistantMessages,
      retainedFinalMessages,
      retainedQuestionIds,
      keepsOwnRow,
      readingMessageId,
    );
  }, [
    readingMessageId,
    needsCollapsedMessages,
    group.assistantMessages,
    finalMessages,
    chatPendingQuestions,
    hasIntermediateContent,
    hasVisibleFinalContent,
    keepsOwnRow,
  ]);
  const visibleMessages =
    !group.isComplete || !isCollapsed
      ? group.assistantMessages
      : collapsedMessages;
  const progressiveMountEligible =
    group.isComplete &&
    !isCollapsed &&
    searchMessageId === undefined &&
    revealRequest === undefined &&
    group.assistantMessages.length >= PROGRESSIVE_TURN_MESSAGE_THRESHOLD;

  const renderedVisibleMessages = useMemo(() => {
    void progressiveMessageTick;
    if (!progressiveMountEligible) return visibleMessages;
    const retainedIds = new Set(
      collapsedMessages
        .filter((message) => !displayMessageHasVisual(message))
        .map((message) => message.id),
    );
    let unmountedAllowance = PROGRESSIVE_TURN_MESSAGE_BATCH;
    return visibleMessages.filter((message) => {
      if (
        retainedIds.has(message.id) ||
        progressivelyMountedMessageIdsRef.current.has(message.id)
      ) {
        return true;
      }
      if (unmountedAllowance === 0) return false;
      unmountedAllowance -= 1;
      return true;
    });
  }, [
    collapsedMessages,
    progressiveMessageTick,
    progressiveMountEligible,
    visibleMessages,
  ]);
  const cleanSegments = useMemo(
    () => segmentCleanSteps(renderedVisibleMessages, keepsOwnRow),
    [renderedVisibleMessages, keepsOwnRow],
  );
  const rendersVisualOnly = useCallback(
    (msg: DisplayMessage): boolean =>
      isCollapsed &&
      displayMessageHasVisual(msg) &&
      !finalMessages.includes(stepPieceOf(msg).source) &&
      msg.id !== readingMessageId &&
      !keepsToolRow(msg, keepsOwnRow),
    [isCollapsed, finalMessages, readingMessageId, keepsOwnRow],
  );
  const workCardRows = useMemo(
    () =>
      botsEnabled
        ? cleanSegments.map((segment) =>
            segment.kind === 'message'
              ? workCardStackRow(
                  segment.message,
                  rendersVisualOnly(segment.message),
                )
              : null,
          )
        : [],
    [botsEnabled, cleanSegments, rendersVisualOnly],
  );
  const workCardSlots = useWorkCardStackSlots(
    workCardRows,
    botsEnabled,
    workCardFolds,
  );
  const agentSentBodyRows = useMemo(
    () => agentSentBodyRowsOf(cleanSegments, rendersVisualOnly),
    [cleanSegments, rendersVisualOnly],
  );
  const renderMessageItem = (msg: DisplayMessage): JSX.Element => {
    const piece = stepPieceOf(msg);
    return (
      <ChatMessageItem
        key={piece.key}
        message={msg}
        blockKeyOffset={piece.blockOffset}
        visualOnly={rendersVisualOnly(msg)}
        turnExpanded={!isCollapsed}
        forceSearchExpanded={searchMessageId === msg.id}
        streaming={!group.isComplete}
        settled={
          group.isComplete ||
          !piece.endsSource ||
          piece.source !== visibleMessages[visibleMessages.length - 1]
        }
        turnSettled={turnSettled}
        chatPendingQuestions={chatPendingQuestions}
        invocableMentionIndex={invocableMentionIndex}
        filePathMentionIndex={filePathMentionIndex}
        originChatTabId={chatId}
        isCodeReviewChat={isCodeReviewChat}
      />
    );
  };
  useEffect(() => {
    if (landing === null || isCollapsed || historyLoading) return;
    if (historyError) {
      setLanding(null);
      return;
    }
    if (landingStep === undefined && transcriptTurn?.before === undefined) {
      setLanding(null);
      return;
    }
    const deadline = performance.now() + LANDING_RETRY_MS;
    let frame = 0;
    const attempt = (): void => {
      const turnSelector = `[data-chat-turn-group="${CSS.escape(userMessageId)}"]`;
      const scroller = landing.origin.closest(
        '[data-testid="chat-message-list-scroll"]',
      );
      const scope =
        landing.origin.closest(turnSelector) ??
        (scroller ?? document).querySelector(turnSelector);
      const row =
        landingStep && scope
          ? scope.querySelector<HTMLElement>(
              `[data-tool-use-id="${CSS.escape(landingStep.toolUseId)}"]`,
            )
          : null;
      if (row) {
        landingTravel.current?.();
        const cancelTravel = landOnToolRow(
          row,
          landing.origin,
          landing.control,
        );
        const cancelRing = ringChatCallFocus(row);
        landingTravel.current = (): void => {
          cancelTravel?.();
          cancelRing();
        };
        setLanding(null);
        return;
      }
      if (performance.now() >= deadline) {
        setLanding(null);
        return;
      }
      frame = requestAnimationFrame(attempt);
    };
    frame = requestAnimationFrame(attempt);
    return (): void => cancelAnimationFrame(frame);
  }, [
    landing,
    landingStep,
    isCollapsed,
    historyLoading,
    historyError,
    transcriptTurn,
    renderedVisibleMessages,
    userMessageId,
  ]);
  useLayoutEffect(() => {
    if (isCollapsed) {
      progressivelyMountedMessageIdsRef.current.clear();
      return;
    }
    for (const message of renderedVisibleMessages) {
      progressivelyMountedMessageIdsRef.current.add(message.id);
    }
  }, [isCollapsed, renderedVisibleMessages]);
  useEffect(() => {
    if (
      !progressiveMountEligible ||
      renderedVisibleMessages.length >= visibleMessages.length
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      setProgressiveMessageTick((current) => current + 1);
    });
    return (): void => window.cancelAnimationFrame(frame);
  }, [
    progressiveMountEligible,
    renderedVisibleMessages.length,
    visibleMessages.length,
  ]);

  const turnEligibleForReset =
    (turnDiff?.treeRefs?.length ?? 0) > 0 &&
    (turnDiff?.files.length ?? 0) > 0 &&
    !isReverted;
  const hasResetTarget =
    group.userMessage.role === 'user' || resetTurnId !== undefined;
  const userResetHandler =
    !readOnly && onResetToPoint && turnEligibleForReset && hasResetTarget
      ? onResetToPoint
      : undefined;
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  const memoryTriggerRef = useRef<HTMLButtonElement>(null);
  const replyCopyText = useMemo(
    (): string =>
      turnReplyText(finalMessages) || turnReplyText(group.assistantMessages),
    [finalMessages, group.assistantMessages],
  );
  const planCopy = useMemo((): PlanCopyState | undefined => {
    if (!group.isComplete) return undefined;
    const calls: PlanTurnToolCall[] = [];
    const seen = new Set<string>();
    for (const message of group.assistantMessages) {
      for (const block of message.blocks) {
        if (
          block.type !== 'tool_use' ||
          (block.toolName !== 'ExitPlanMode' && block.toolName !== 'Write') ||
          seen.has(block.toolUseId)
        ) {
          continue;
        }
        seen.add(block.toolUseId);
        calls.push({
          toolName: block.toolName,
          input: block.input,
          ...(block.result
            ? { outcome: block.result.isError ? 'error' : 'success' }
            : {}),
        });
      }
    }
    const resolution = resolvePlanTurn(calls);
    return resolution.kind === 'none'
      ? undefined
      : planCopyStateFromResolution(resolution);
  }, [group.isComplete, group.assistantMessages]);
  const textDrawing = useTurnTextDrawing();
  const fallbackCopyAction =
    planCopy !== undefined ? (
      <PlanCopyAction
        key={group.userMessage.id}
        state={planCopy}
        appearance="footer"
        dataTestId="turn-copy-plan"
      />
    ) : group.isComplete && replyCopyText.trim() !== '' ? (
      <ChatCopyAction
        key={group.userMessage.id}
        text={replyCopyText}
        dataTestId="turn-copy-message"
      />
    ) : undefined;
  const readAloudAction =
    group.isComplete && replyCopyText.trim() !== '' ? (
      <TurnReadAloudAction
        key={`${group.userMessage.id}:read-aloud`}
        readKey={group.userMessage.id}
        text={replyCopyText}
        chat={routedChatTarget}
      />
    ) : null;
  const recordedTimer =
    group.timerMessage.blocks.length === 1 &&
    group.timerMessage.blocks[0].type === 'turn_timer'
      ? group.timerMessage.blocks[0]
      : null;
  const timerBlock =
    recordedTimer?.startedAt !== undefined &&
    submittedAt !== undefined &&
    !starting &&
    !group.foldedTimerIds?.length &&
    submittedAt < recordedTimer.startedAt
      ? { ...recordedTimer, startedAt: submittedAt }
      : recordedTimer;
  const isActiveTimer =
    timerBlock !== null &&
    (timerBlock.completedAt === null || timerBlock.completedAt === undefined);
  const waitingForUser = waitingForApproval && isActiveTimer;
  const turnApprovals = useChatStore(
    useShallow((s): readonly ApprovalRequestEvent[] =>
      waitingForUser && !group.isComplete && chatTarget !== null
        ? Object.values(s.pendingApprovals).filter(
            (approval) =>
              approval.projectId === chatTarget.projectId &&
              approval.worktreeId === chatTarget.worktreeId &&
              approval.chatId === chatTarget.chatId,
          )
        : NO_APPROVALS,
    ),
  );
  const approvalWait = useMemo(
    () =>
      turnApprovals.length === 0
        ? NO_TOOL_APPROVAL_WAIT
        : desktopTurnApprovalWait(turnApprovals, group.assistantMessages),
    [turnApprovals, group.assistantMessages],
  );
  const showStarting =
    (pendingTimer || starting) &&
    isActiveTimer &&
    !showChoosingModel &&
    !group.assistantMessages.some(
      (message) =>
        message.role === 'assistant' &&
        message.blocks.some((block) =>
          block.type === 'tool_use' && block.toolName === 'ExitPlanMode'
            ? extractExitPlanModePlan(block.input) !== null
            : isStartingTurnOutput(block.type, block),
        ),
    );
  const promptHead = group.userMessage.role === 'user';
  const canonicalOwner = timerBlock?.turnId !== undefined ? timerBlock : null;
  const { ownerIsHeadRun, recordedOutcome } = recordedTurnEnd(
    group,
    turnOutcome,
    promptRunsLater,
    recordPromptId,
  );
  const ownerInterrupted = ownerIsHeadRun && turnInterrupted;
  const completionStatus = resolveTurnCompletionStatus({
    settled: turnSettled,
    recorded:
      recordedOutcome === 'failed' || recordedOutcome === 'cancelled'
        ? recordedOutcome
        : ownerInterrupted
          ? 'interrupted'
          : undefined,
    outcomes,
  });
  const headerOutcome =
    completionStatus === undefined || completionStatus === 'complete'
      ? undefined
      : completionStatus;
  const forksActiveTurn =
    !group.isComplete && (isActiveTimer || continuationActive);
  const forkOpensItsTask = useStore(cloudCoworkStore, (state) =>
    cloudForkOpensItsTask(selectedWorktreeProjectId ?? '', state.projects),
  );
  const forksWholeChat =
    chatTabFork !== true && chatTaskFork === true && forkOpensItsTask;
  const showForkAction =
    !readOnly &&
    Boolean(chatId) &&
    (forksWholeChat
      ? group.isComplete && !forksActiveTurn && isLastForkableTurnGroup
      : chatTabFork === true &&
        (forksActiveTurn
          ? (promptHead || canonicalOwner?.userMessageId !== undefined) &&
            sourceSdkSessionId !== undefined &&
            !suppressActiveForkAction
          : group.isComplete &&
            (isLastForkableTurnGroup || hasForkableAssistantContent(group))));
  const showLocalTurnActions = showForkAction && !forksWholeChat;
  const liveShareCommentActions = useLiveShareCommentActions();
  const cloudForkTarget =
    forksWholeChat &&
    chatId !== undefined &&
    selectedWorktreeProjectId !== undefined &&
    selectedWorktreeWorktreeId !== undefined
      ? {
          projectId: selectedWorktreeProjectId,
          worktreeId: selectedWorktreeWorktreeId,
          chatId,
        }
      : null;
  const cloudForkPending = useCloudForkStore((state) =>
    cloudForkTarget === null
      ? false
      : state.forks[cloudForkKey(cloudForkTarget)]?.status === 'pending',
  );
  const forkAfterUserMessageId = forkCutPoint(
    group,
    transcriptTurn?.before !== undefined,
  );

  const canWatch =
    !readOnly &&
    isActiveTimer &&
    Boolean(chatId) &&
    selectedWorktreeProjectId !== undefined &&
    selectedWorktreeWorktreeId !== undefined &&
    !isCoworkChatTarget(selectedWorktreeProjectId) &&
    !isBotProjectId(selectedWorktreeProjectId) &&
    selectedWorktreeProjectId !== PIPELINE_EDITOR_PROJECT_ID &&
    selectedWorktreeProjectId !== PLAN_EXPLORE_CHAT_PROJECT_ID;
  const watcherButton =
    canWatch &&
    chatId &&
    selectedWorktreeProjectId &&
    selectedWorktreeWorktreeId ? (
      <ChatWatcherButton
        projectId={selectedWorktreeProjectId}
        worktreeId={selectedWorktreeWorktreeId}
        chatId={chatId}
      />
    ) : undefined;
  const archiveToggleButton =
    !readOnly &&
    isActiveTimer &&
    autoArchiveTurnState?.visible === true &&
    chatId &&
    selectedWorktreeProjectId &&
    selectedWorktreeWorktreeId ? (
      <AutoArchiveToggleButton
        enabled={autoArchiveTurnState.enabled}
        target={{
          projectId: selectedWorktreeProjectId,
          worktreeId: selectedWorktreeWorktreeId,
          chatId,
        }}
        onToggle={(): void => {
          setAutoArchiveForActiveTurn(
            {
              projectId: selectedWorktreeProjectId,
              worktreeId: selectedWorktreeWorktreeId,
              chatId,
            },
            !autoArchiveTurnState.enabled,
          );
        }}
      />
    ) : undefined;
  const feedbackControl =
    !readOnly &&
    group.isComplete &&
    !isActiveTimer &&
    chatId !== undefined &&
    selectedWorktreeProjectId !== undefined &&
    selectedWorktreeWorktreeId !== undefined ? (
      <TurnFeedbackSlot
        target={{
          projectId: selectedWorktreeProjectId,
          worktreeId: selectedWorktreeWorktreeId,
          chatId,
        }}
        userMessageId={group.userMessage.id}
      />
    ) : undefined;
  const shareButton =
    !isActiveTimer &&
    showLocalTurnActions &&
    chatId &&
    selectedWorktreeProjectId &&
    selectedWorktreeWorktreeId &&
    canTransferChatSession(selectedWorktreeProjectId) &&
    shareTabState ? (
      <ShareSessionControl
        variant="icon-button"
        projectId={selectedWorktreeProjectId}
        worktreeId={selectedWorktreeWorktreeId}
        chatId={chatId}
        title={shareTabState.title}
        hasMessages={shareTabState.hasMessages}
        busy={shareTabState.busy}
        sharedRun={shareTabState.sharedRun}
        testId="turn-share-session"
      />
    ) : undefined;

  const liveShareReply = liveShareCommentActions?.reply;
  const liveShareReplyTarget =
    [...group.assistantMessages]
      .reverse()
      .find((message) => message.blocks.some((block) => block.type === 'text'))
      ?.id ?? group.userMessage.id;
  const commentsButton =
    !isActiveTimer &&
    showLocalTurnActions &&
    chatId &&
    selectedWorktreeProjectId &&
    selectedWorktreeWorktreeId &&
    shareTabState?.sharedRun ? (
      <RunCommentsButton
        projectId={selectedWorktreeProjectId}
        worktreeId={selectedWorktreeWorktreeId}
        chatId={chatId}
        title={shareTabState.title}
        unreadCount={shareTabState.sharedRun.unreadCommentCount ?? 0}
      />
    ) : !isActiveTimer && liveShareReply !== undefined ? (
      <Button
        variant="ghost"
        size="compact"
        data-testid="live-share-reply"
        onClick={(): void => liveShareReply(liveShareReplyTarget)}
      >
        Reply
      </Button>
    ) : undefined;

  const branchHandler =
    showLocalTurnActions && canBranch && !isActiveTimer && chatId
      ? (): void => {
          void branchTab(chatId, forkTarget, { forkAfterUserMessageId });
        }
      : undefined;
  const moreMenu =
    chatId &&
    selectedWorktreeProjectId &&
    selectedWorktreeWorktreeId &&
    (branchHandler !== undefined ||
      shareButton !== undefined ||
      feedbackControl !== undefined) ? (
      <TurnMoreActions
        projectId={selectedWorktreeProjectId}
        worktreeId={selectedWorktreeWorktreeId}
        chatId={chatId}
        {...(branchHandler !== undefined ? { onBranch: branchHandler } : {})}
        {...(shareButton !== undefined && shareTabState
          ? { share: shareTabState }
          : {})}
        {...(feedbackControl !== undefined
          ? {
              feedback: {
                target: {
                  projectId: selectedWorktreeProjectId,
                  worktreeId: selectedWorktreeWorktreeId,
                  chatId,
                },
                userMessageId: group.userMessage.id,
              },
            }
          : {})}
      />
    ) : undefined;

  const forkHandler =
    showForkAction && cloudForkTarget !== null
      ? (): void => {
          void forkCloudChat(cloudForkTarget);
        }
      : showForkAction && chatId
        ? (): void => {
            if (forksActiveTurn) {
              forkTab(chatId, forkTarget, {
                includeActiveTurn: true,
                ...(sourceSdkSessionId ? { sourceSdkSessionId } : {}),
              });
              return;
            }
            forkTab(chatId, forkTarget, { forkAfterUserMessageId });
          }
        : undefined;
  const cleanLiveActions =
    isActiveTimer &&
    (watcherButton !== undefined ||
      forkHandler !== undefined ||
      archiveToggleButton !== undefined) ? (
      <>
        {watcherButton}
        {forkHandler ? <ForkChatButton onClick={forkHandler} /> : null}
        {archiveToggleButton}
      </>
    ) : undefined;
  const lastShownBlocks =
    renderedVisibleMessages[renderedVisibleMessages.length - 1]?.blocks ?? [];
  const lastShownBlock = lastShownBlocks[lastShownBlocks.length - 1];
  const stepShimmersOnScreen =
    lastShownBlock !== undefined &&
    (((lastShownBlock.type === 'tool_use' || lastShownBlock.type === 'agent') &&
      lastShownBlock.result === undefined) ||
      lastShownBlock.type === 'thinking');
  const lastCleanSegment = cleanSegments[cleanSegments.length - 1];
  const liveLineInSteps = !groupToolCalls && lastCleanSegment?.kind === 'steps';
  const turnPaused = isTurnTimerPaused({
    finishedAt: timerBlock?.completedAt,
    pausedAt: timerBlock?.pausedAt,
    resumedAt: timerBlock?.resumedAt,
    waitingForUser,
  });
  const liveLineAfterSteps =
    groupToolCalls && lastCleanSegment?.kind !== 'steps' && !turnPaused;
  const lineKeyAfter = (index: number): string => {
    const before = index === 0 ? undefined : cleanSegments[index - 1];
    return `clean-run-after-${
      before === undefined
        ? 'start'
        : before.kind === 'message'
          ? stepPieceOf(before.message).key
          : before.key
    }`;
  };
  const timerRowHoldsNoLine = groupToolCalls || liveLineInSteps || turnPaused;
  const thinkingDue = useLiveThinkingDue(
    !group.isComplete && !turnPaused && !stepShimmersOnScreen,
  );
  const cleanLiveLine =
    !showStarting &&
    !group.isComplete &&
    (groupToolCalls
      ? liveLineAfterSteps
      : thinkingDue || (showChoosingModel && !stepShimmersOnScreen)) ? (
      <CleanToolStepGroup
        key={lineKeyAfter(cleanSegments.length)}
        live
        workingLabel={showChoosingModel ? 'Choosing a model…' : undefined}
        isCodeReviewChat={isCodeReviewChat}
      />
    ) : null;

  const wrapReverted = (children: ReactNode): JSX.Element =>
    isReverted ? (
      <RevertedTurnWrapper>{children}</RevertedTurnWrapper>
    ) : (
      <>{children}</>
    );

  const userPromptPreview = useMemo(() => {
    const text = group.userMessage.blocks
      .flatMap((b) => (b.type === 'text' ? [b.text.trim()] : []))
      .filter((t) => t.length > 0)
      .join(' ')
      .replace(/\s+/g, ' ');
    if (text.length <= 80) return text;
    return text.slice(0, 80).trimEnd() + '…';
  }, [group.userMessage.blocks]);

  const pinnedHeader = hideUserMessage && !isReverted;
  const memoryCount = appliedMemory?.facts.length ?? 0;
  const memoryAfter =
    memoryCount > 0
      ? (leadingSeparator: boolean): JSX.Element => (
          <TurnMemoryControl
            count={memoryCount}
            onOpen={(): void => setMemoryDialogOpen(true)}
            triggerRef={memoryTriggerRef}
            leadingSeparator={leadingSeparator}
          />
        )
      : undefined;
  const memoryControl = memoryAfter?.(true);
  const liveHeader = (
    <TurnWorkHeader
      key={
        group.foldedTimerIds?.length
          ? group.timerMessage.id
          : group.userMessage.id
      }
      starting={showStarting}
      keepInitialStart={false}
      setup={startingSetup}
      startedAt={timerBlock?.startedAt}
      finishedAt={null}
      pausedAt={timerBlock?.pausedAt}
      resumedAt={timerBlock?.resumedAt}
      accumulatedPausedDurationMs={timerBlock?.accumulatedPausedDurationMs}
      waitingForUser={waitingForUser}
      live
      trailing={showStarting ? undefined : cleanLiveActions}
      outcome={memoryControl}
      pinned={pinnedHeader}
      dataTestId={showStarting ? 'turn-starting-status' : 'turn-work-header'}
    />
  );

  const revertedFolded = isRevertedCollapsed && readingKey === null;
  const revertedHeader = isReverted ? (
    <RevertedTurnHeader
      isOpen={!revertedFolded}
      onToggle={(): void => setIsRevertedCollapsed(!revertedFolded)}
      preview={userPromptPreview}
    />
  ) : null;
  if (revertedFolded && revertedHeader) return wrapReverted(revertedHeader);

  const placeHeader = (header: JSX.Element): ReactNode =>
    pinnedHeader ? (
      <StickyTurnHeaderPortal>{header}</StickyTurnHeaderPortal>
    ) : (
      header
    );

  return wrapReverted(
    <ToolApprovalWaitProvider value={approvalWait}>
      {revertedHeader}
      {!hideUserMessage && (
        <ChatMessageItem
          message={group.userMessage}
          outputlessAutoResume={outputlessAutoResume}
          appliedMemory={appliedMemory}
          chatPendingQuestions={chatPendingQuestions}
          onResetToPoint={userResetHandler}
          invocableMentionIndex={invocableMentionIndex}
          filePathMentionIndex={filePathMentionIndex}
          originChatTabId={chatId}
          forceExpandedUserMessage={forceExpandedUserMessage}
          onJumpToMessage={onJumpToMessage}
          onShowSpawningCall={onShowSpawningCall}
        />
      )}
      {showStarting || !group.isComplete ? placeHeader(liveHeader) : null}

      {hasIntermediateContent && group.isComplete
        ? placeHeader(
            <DesktopCollapsedTurnSummary
              counts={summary}
              outcomes={outcomes}
              recoveredFailed={recoveredFailed}
              outcomeSteps={outcomeSteps}
              isExpanded={!isCollapsed}
              onToggle={toggleSummary}
              onJumpToOutcome={jumpToOutcome}
              userMessageId={group.userMessage.id}
              timer={timerBlock ?? undefined}
              outcome={headerOutcome}
              pinned={pinnedHeader}
              memory={memoryAfter}
            />,
          )
        : group.isComplete && !showStarting
          ? placeHeader(
              <TurnWorkHeader
                startedAt={timerBlock?.startedAt}
                finishedAt={timerBlock?.completedAt ?? null}
                pausedAt={timerBlock?.pausedAt}
                resumedAt={timerBlock?.resumedAt}
                accumulatedPausedDurationMs={
                  timerBlock?.accumulatedPausedDurationMs
                }
                live={false}
                completionStatus={headerOutcome ?? 'complete'}
                outcome={memoryControl}
                pinned={pinnedHeader}
                dataTestId="turn-work-header"
              />,
            )
          : null}

      {(historyLoading || !isCollapsed || !group.isComplete) &&
        pagingTurn?.before !== undefined &&
        onLoadHistory && (
          <TranscriptPagingControls
            key={pagingTurn.before}
            loading={historyLoading}
            suspended={historySuspended}
            error={historyError}
            hasEarlier
            onLoadEarlier={loadHistory}
            onReload={loadHistory}
          />
        )}

      <WorkCardStackContext.Provider value={workCardSlots}>
        <WorkCardFoldContext.Provider value={workCardFolds}>
          <AgentSentRunsProvider
            rows={agentSentBodyRows}
            messageText={userMessageCopyText}
          >
            {[...cleanSegments, null].map((segment, index) =>
              segment === null ? (
                liveLineAfterSteps ? (
                  cleanLiveLine
                ) : null
              ) : segment.kind === 'message' ? (
                renderMessageItem(segment.message)
              ) : !groupToolCalls ? (
                <div
                  key={`clean-steps-${segment.key}`}
                  className={STEP_GROUP_BODY_CLASS}
                  data-testid="chat-tool-step-detailed"
                >
                  {segment.messages.map(renderMessageItem)}
                  {segment === lastCleanSegment &&
                    liveLineInSteps &&
                    cleanLiveLine}
                </div>
              ) : (
                <CleanToolStepGroup
                  key={lineKeyAfter(index)}
                  segment={segment}
                  live={!group.isComplete && index === cleanSegments.length - 1}
                  outcomeEvidence={outcomeEvidence}
                  deniedToolUseIds={cleanDeniedToolUseIds}
                  workingLabel={
                    showChoosingModel ? 'Choosing a model…' : undefined
                  }
                  forceExpanded={segment.messages.some((message) => {
                    const id = stepPieceOf(message).source.id;
                    return (
                      (searchMessageId !== undefined &&
                        id === searchMessageId) ||
                      (revealMessageId !== undefined && id === revealMessageId)
                    );
                  })}
                  forceExpandedFor={searchMessageId ?? revealMessageId}
                  openRequest={
                    revealRequest !== undefined &&
                    segment.messages.some(
                      (message) => message.id === revealRequest.messageId,
                    )
                      ? revealRequest
                      : undefined
                  }
                  isCodeReviewChat={isCodeReviewChat}
                >
                  {segment.messages.map(renderMessageItem)}
                </CleanToolStepGroup>
              ),
            )}
          </AgentSentRunsProvider>
        </WorkCardFoldContext.Provider>
      </WorkCardStackContext.Provider>

      {agentArtifacts.length > 0 ? (
        <DesktopAgentActivitySection
          key={group.userMessage.id}
          artifacts={agentArtifacts}
          defaultExpanded={isLastTurnGroup}
          ownerUserMessageId={group.userMessage.id}
          chatTarget={routedChatTarget}
        />
      ) : null}

      {group.isComplete &&
      ((!hideTurnDiffSummary && turnDiff && turnDiff.files.length > 0) ||
        locatedTurnFiles.length > 0) ? (
        <TurnDiffSummary
          turnDiff={hideTurnDiffSummary ? undefined : turnDiff}
          files={locatedTurnFiles}
          fileTarget={routedChatTarget}
          turnId={group.userMessage.id}
          isLastTurnGroup={isLastTurnGroup}
          originChatTabId={chatId}
          {...(userResetHandler
            ? {
                onUndo: (): void => {
                  setUndoConfirmOpen(true);
                },
              }
            : {})}
        />
      ) : null}
      {memoryDialogOpen && appliedMemory ? (
        <MemoryUsedDialog
          memory={appliedMemory}
          onClose={(): void => setMemoryDialogOpen(false)}
          restoreFocusRef={memoryTriggerRef}
        />
      ) : null}
      {undoConfirmOpen && userResetHandler ? (
        <ResetToPointDialog
          onConfirm={async (): Promise<void> => {
            await userResetHandler(resetTurnId ?? group.userMessage.id);
            setUndoConfirmOpen(false);
          }}
          onCancel={(): void => {
            setUndoConfirmOpen(false);
          }}
        />
      ) : null}

      {showStarting ? null : timerBlock ? (
        <TurnHoverScope>
          <TurnTimer
            key={`timer-${group.userMessage.id}`}
            pending={pendingTimer}
            startedAt={timerBlock.startedAt}
            pausedAt={timerBlock.pausedAt}
            resumedAt={timerBlock.resumedAt}
            accumulatedPausedDurationMs={timerBlock.accumulatedPausedDurationMs}
            waitingForUser={waitingForUser}
            completedAt={timerBlock.completedAt ?? null}
            completionStatus={completionStatus}
            workingLabel={showChoosingModel ? 'Choosing a model…' : undefined}
            liveLine={timerRowHoldsNoLine ? null : cleanLiveLine}
            autoRoutedModel={autoRoutedModel}
            watcherButton={watcherButton}
            archiveToggleButton={archiveToggleButton}
            shareButton={moreMenu ? undefined : shareButton}
            moreMenu={moreMenu}
            feedbackControl={moreMenu ? undefined : feedbackControl}
            {...(planCopy !== undefined
              ? { planCopy }
              : group.isComplete
                ? { copyText: replyCopyText }
                : {})}
            {...(readAloudAction !== null
              ? { readAloud: readAloudAction }
              : {})}
            commentsButton={moreMenu ? undefined : commentsButton}
            showForkAction={showForkAction}
            onFork={forkHandler}
            forkDisabled={cloudForkPending}
            showBranchAction={
              !moreMenu && showLocalTurnActions && canBranch && !isActiveTimer
            }
            onBranch={
              showLocalTurnActions && canBranch && chatId
                ? (): void => {
                    void branchTab(chatId, forkTarget, {
                      forkAfterUserMessageId,
                    });
                  }
                : undefined
            }
          />
        </TurnHoverScope>
      ) : (
        <TurnHoverScope>
          <ChatMessageItem
            message={group.timerMessage}
            chatPendingQuestions={chatPendingQuestions}
            invocableMentionIndex={null}
            filePathMentionIndex={null}
            originChatTabId={chatId}
          />
          {((fallbackCopyAction !== undefined && !textDrawing) ||
            (readAloudAction !== null && !textDrawing) ||
            forkHandler !== undefined ||
            moreMenu !== undefined ||
            feedbackControl !== undefined ||
            (liveShareReply !== undefined && commentsButton !== undefined)) && (
            <TurnFooterRow variant="actions" data-testid="turn-feedback-row">
              {textDrawing ? null : fallbackCopyAction}
              {textDrawing ? null : readAloudAction}
              {forkHandler ? (
                <ForkChatButton
                  onClick={forkHandler}
                  disabled={cloudForkPending}
                />
              ) : null}
              {moreMenu ?? (
                <>
                  {shareButton}
                  {commentsButton}
                  {feedbackControl}
                </>
              )}
            </TurnFooterRow>
          )}
        </TurnHoverScope>
      )}
      {showForkAction && cloudForkTarget !== null ? (
        <CloudForkNotice target={cloudForkTarget} />
      ) : null}
    </ToolApprovalWaitProvider>,
  );
});

export function TurnGroupRenderer(
  props: ComponentProps<typeof TurnGroupContent>,
): JSX.Element {
  return (
    <TurnTextDrawingScope>
      <TurnGroupContent {...props} />
    </TurnTextDrawingScope>
  );
}
