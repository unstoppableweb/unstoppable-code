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
import { collapsedTurnMessages, keepsToolRow } from './collapsed-turn-messages';
import {
  computeTurnOutcomes,
  computeTurnRecoveredFailures,
  computeTurnSummary,
  getTurnOutcomeStepDetails,
  getTurnOutcomeSteps,
  getTurnSafetyDeniedToolUseIds,
  splitFinalMessages,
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
  useChatDetail,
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
  useWorkCardStackSlots,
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
  liveStepWindow,
  segmentCleanSteps,
  stepPieceOf,
  stepsBeforeLiveWindow,
  turnStepCounts,
} from './tool-step-groups';
import type { DisplayMessage, TurnGroup, TurnSummaryCounts } from './types';
import { TASK_MGMT_TOOLS, toActiveComposerView } from './types';

const PROGRESSIVE_TURN_MESSAGE_THRESHOLD = 100;
const PROGRESSIVE_TURN_MESSAGE_BATCH = 16;

// ---------------------------------------------------------------------------
// Collapsed turn summary
// ---------------------------------------------------------------------------

/**
 * Travel time when expanding a turn scrolls its section head to the top of the
 * transcript. Long enough to read as a movement between two places rather than
 * a cut, short enough not to hold up the reader.
 */
const SECTION_SCROLL_DURATION_MS = 320;

/**
 * How long a landing keeps looking for its step's row after the turn's last
 * lifecycle change (opened, loaded, more rows mounted), before leaving the
 * reader at the section head.
 */
const LANDING_RETRY_MS = 2000;

/** A turn no approval holds. */
const NO_APPROVALS: readonly ApprovalRequestEvent[] = [];

/** A turn's timer, as the clean chat look's header reads it. */
interface TurnHeaderTimer {
  startedAt?: number;
  completedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
}

/**
 * The scroll travel running in each transcript scroller. Starting another
 * (expanding a turn, then landing on its blocked step) replaces it instead
 * of fighting it frame by frame.
 */
const activeScrollTravel = new WeakMap<HTMLElement, () => void>();

/**
 * Drives `scroller` to the offset `measure` returns, re-measured every frame
 * so a destination that moves while expanded rows are measured is followed.
 *
 * Hand-animated rather than `scrollTo({behavior: 'smooth'})`, because a
 * native smooth scroll is cancelled outright by the first competing
 * `scrollTop` write — and there are two of those here:
 *
 *  - the transcript re-pins to the bottom whenever content grows while the
 *    reader was near the bottom, which is exactly the case here;
 *  - under virtualization the expanded rows are re-measured and every later
 *    row is repositioned, so the destination itself moves.
 *
 * Driving the scroll frame by frame wins against both, and also keeps the
 * transcript out of its near-bottom state so nothing pulls back once the
 * travel finishes. Reduced motion gets the destination, not the journey:
 * still applied over several frames, without easing. A wheel scroll of the
 * reader's own outranks the travel. Returns a cancel function.
 */
/**
 * Where Fork and Branch cut the transcript for a group: after the selected
 * execution, up to the next prompt or autonomous execution. A wake's head is
 * display-only, so its timer anchors the cut. A compacted prompt turn holds
 * the peer wakes folded into it and shows their replies, so its cut follows
 * its owning timer, the group's last execution (a folded wake, or a Resume
 * after one); everything before that timer is kept too.
 */
export function forkCutPoint(group: TurnGroup, compacted: boolean): string {
  if (group.userMessage.role !== 'user') return group.timerMessage.id;
  const owner = group.timerMessage.blocks[0];
  return compacted && owner?.type === 'turn_timer' && owner.turnId !== undefined
    ? group.timerMessage.id
    : group.userMessage.id;
}

/** The evidence entries whose key names one of the rows, in one pass. */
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

/**
 * The prompts a wake group's later runs ran under (a Resume of an earlier
 * prompt joins the wake's group): their rows are the wake's, but the approval
 * service names the prompt on their receipts. Every run counts, so a newer
 * run joining the group never drops an earlier one's receipts.
 */
export function resumedRunPromptIds(
  head: TurnGroup['userMessage'],
  receiptOwnerId: string,
  runPromptIds: readonly string[] | undefined,
): readonly string[] {
  if (head.role === 'user' || runPromptIds === undefined) return NO_PROMPT_IDS;
  return runPromptIds.filter((id) => id !== receiptOwnerId);
}
const NO_PROMPT_IDS: readonly string[] = [];
/**
 * The run that owns a group, and how it ended. The head's record is the
 * turn's end: main writes it, keyed by the prompt, and can record a run as
 * failed where its timer says completed (an empty provider completion). It
 * describes the prompt's latest run, so it applies only to the group that
 * run owns: a later run with no prompt owning the turn, or a Resume of the
 * prompt that runs in a later wake's group, leaves the prompt's group its own
 * timer's outcome, and that wake's group takes the record instead.
 */
export function recordedTurnEnd(
  group: TurnGroup,
  turnOutcome: TurnTimerOutcome | undefined,
  /** A later run of this group's prompt shows in a wake's group. */
  promptRunsLater = false,
  /** A wake group owned by its prompt's latest run: the record's prompt. */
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
/**
 * The files a turn shows. A compacted turn (rows still unloaded before its
 * history cursor) keeps the files its unloaded rows showed from the index,
 * whose span can include wakes folded into the turn. A fully loaded group
 * reads its own rows, plus the indexed files whose evidence names one of
 * them (a row's blocks can still be paged out), so a wake split out of the
 * prompt's span shows its files once, in its own group. `spanFiles` is the
 * file list of the indexed turn whose span holds this group: its own, or
 * for a wake, its prompt's.
 */
export function turnFilesForGroup(
  transcriptTurn: TranscriptTurnSummary | undefined,
  groupComplete: boolean,
  messages: Parameters<typeof collectTurnFiles>[0],
  spanFiles: TranscriptTurnSummary['files'] = transcriptTurn?.files,
  /** The group's transcript rows, paged-out ones included. */
  ownRowIds: readonly string[] = messages.map((message) => message.id),
  /** The span's evidence by encoded row id, built once per page of turns. */
  spanEvidenceByRow?: SpanTurnFiles['evidenceByRow'],
): ReturnType<typeof collectTurnFiles> {
  if (transcriptTurn?.before !== undefined) {
    return transcriptTurn.files && transcriptTurn.complete && groupComplete
      ? transcriptTurn.files
      : collectTurnFiles(messages, transcriptTurn.files);
  }
  const withEvidence = spanFiles?.find((file) => file.evidence);
  if (withEvidence?.evidence === undefined) {
    // An older index without evidence can't attribute files to rows.
    return transcriptTurn?.files && transcriptTurn.complete && groupComplete
      ? transcriptTurn.files
      : collectTurnFiles(messages, transcriptTurn?.files);
  }
  // An evidence key is the JSON array [message id, origin, ordinal]: read
  // its encoded message id once and look it up among this group's rows.
  const evidence = spanEvidenceByRow
    ? ownRowIds.flatMap((id) => spanEvidenceByRow.get(JSON.stringify(id)) ?? [])
    : ownEvidence(withEvidence.evidence, ownRowIds);
  // The group's own indexed files, as retained records, with their evidence.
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
    // easeOutCubic: leaves quickly, settles gently.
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

/** `element`'s offset in `scroller`'s content, stable while it scrolls. */
function contentOffsetTop(element: HTMLElement, scroller: HTMLElement): number {
  return (
    element.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop
  );
}

/**
 * Brings a turn's tool row into view below the pinned head (the prompt and
 * its turn's header), and focuses its toggle without a second
 * scroll. Leaves focus alone when the reader has moved it elsewhere than the
 * banner or the `control` they used.
 */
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
    // The pinned head holds the prompt and its turn's header.
    const pinnedHead =
      section instanceof HTMLElement ? readStickyUserHeight(section) : 0;
    const overlayInset = scrollerInset + pinnedHead + 8;
    cancelTravel = startScrollTravel(scroller, () => {
      // A third of the way down, never under the pinned prompt and summary.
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

/**
 * A summary banner action's elements: `origin` is the banner (the pinned
 * summary a landing scrolls below), `control` the element the reader used,
 * for focus handoff on landing.
 */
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
  /** Blocked, errored and interrupted steps; omitted without metadata. */
  outcomes?: TurnOutcomeCounts;
  /** How many of the errors a later call of the same kind recovered. */
  recoveredFailed?: number;
  /** The steps behind `outcomes`, when the turn's rows are loaded. */
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
  isExpanded: boolean;
  onToggle: SummaryActionHandler;
  /** Lands on an outcome step: the given one, else the first. */
  onJumpToOutcome?: (
    origin: HTMLElement,
    control: HTMLElement | null,
    toolUseId?: string,
  ) => void;
  /** The turn's user message, used to scope scroll cleanup. */
  userMessageId?: string;
  /** Clean chat look: the turn's time, for "Worked for 3m 24s". */
  timer?: TurnHeaderTimer;
  /** Clean chat look: how the turn ended, when not plainly complete. */
  outcome?: TurnTerminalStatus;
  /** The header renders in its section's sticky head, under the prompt. */
  pinned?: boolean;
  /** Used N memories, after the outcomes; renders its own "·" or not. */
  memory?: (leadingSeparator: boolean) => ReactNode;
}): JSX.Element {
  // The work header owns the disclosure toggle.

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

  // Clean chat look: the turn's header, "Worked for 3m 24s", opens the
  // steps; what they did reads as words on hover.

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

    // Expanding inserts the turn's steps above whatever the reader was
    // looking at, so without this the prompt they just opened scrolls out
    // of view. Travel to its section head at the top of the scrollport
    // (where it also becomes the pinned header). When the turn has a
    // blocked or failed step, landing on it takes over from here.
    //
    // The offset is computed explicitly rather than via `scrollIntoView` —
    // the section's head is `position: sticky`, so scrollIntoView targets
    // the pinned box instead of the section's real top and lands short.
    // The scrollport's own top padding is the resting gap above the first
    // item. Landing on the section's raw offset scrolls that padding away,
    // which pins the banners one notch higher than they sit at rest and
    // closes the gap between the last banner and the content under it —
    // the same turn then reads tighter after the travel than it does
    // anywhere else. Stopping the padding short of the edge reproduces the
    // resting layout exactly.
    const scrollerInset =
      Number.parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;

    // A turn that does not head its section (a watcher-fired follow-up,
    // or any turn in a virtualized continuation) sits below a section head
    // that belongs to an earlier prompt. Travelling to the section top
    // would leave the opened turn far below the viewport, so land the
    // turn itself just under the pinned head and its 8px gap, the way
    // `jumpToUserMessage` lands in-flow bubbles.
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
        // Read before the tooltip closes: a tooltip entry then leaves
        // focus on the document, the outcome button keeps it.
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
      // Right after the header's chevron: no "·" before the words.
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

// ---------------------------------------------------------------------------
// Reverted-turn wrapper — module-level so its component identity is stable
// across re-renders (an inline definition would create a new component type
// per render, forcing React to unmount/remount its children — see
// CLAUDE.md "Performance Patterns").
// ---------------------------------------------------------------------------

function RevertedTurnWrapper({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return <RevertedTurnSurface>{children}</RevertedTurnSurface>;
}

// ---------------------------------------------------------------------------
// Turn group renderer
// ---------------------------------------------------------------------------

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
  /**
   * Files of the indexed turn whose span holds a wake's group (its prompt's
   * turn); a group with its own indexed turn reads that turn's files.
   */
  spanFiles?: TranscriptTurnSummary['files'];
  /** The group's transcript rows, including rows grouping drops while paged out. */
  ownRowIds?: readonly string[];
  /** The prompts this group's runs ran under, from their timers. */
  runPromptIds?: readonly string[];
  /** Those prompts' indexed denials, for receipts on a page not loaded yet. */
  indexedRunDenials?: readonly string[];
  /** A later run of this prompt (a Resume after a wake) shows in a wake's group. */
  promptRunsLater?: boolean;
  /**
   * For a wake group whose owning run is a prompt's latest (a Resume after
   * the wake), the prompt its recorded end and restart mark are filed under.
   */
  recordPromptId?: string;
  /** A wake's span evidence by encoded row id (see `spanTurnFiles`). */
  spanEvidenceByRow?: SpanTurnFiles['evidenceByRow'];
  /**
   * The indexed turn whose span holds this group when it has none of its own
   * (a tools-loaded continuation, in its prompt's span). Pages only.
   */
  historyTurn?: TranscriptTurnSummary;
  /** The diff shows on a later group of the prompt (its continuation). */
  hideTurnDiffSummary?: boolean;
  /** The prompt a continuation's diff and Undo belong to. */
  resetTurnId?: string;
  /** This prompt's tools-loaded continuation still runs in its session. */
  continuationActive?: boolean;
  /**
   * Loads the owning turn's missing history page. Receives the turn's user
   * message id so the list can hand every row the same stable callback
   * instead of a per-row closure that would defeat this component's memo.
   */
  onLoadHistory?: (userMessageId: string) => void | Promise<void>;
  searchMessageId?: string;
  historyLoading?: boolean;
  historyError?: string | null;
  historySuspended?: boolean;
  chatId?: string;
  group: TurnGroup;
  outputlessAutoResume?: boolean;
  pendingTimer?: boolean;
  /**
   * The turn is a just-submitted first send: until its first visible output
   * or a finished timer it shows the shared "Starting…" status instead of the
   * working header and timer.
   */
  starting?: boolean;
  /**
   * With `starting`: the chat's worktree is still being set up, so the status
   * reads "Setting up this chat's copy of <project>" with its clock.
   */
  startingSetup?: TurnStartingSetup;
  /**
   * The owning chat has a pending tool approval. The list sets it only on
   * the latest turn, so historical turns keep a stable prop; it pauses this
   * turn's timer only while the turn is unfinished.
   */
  waitingForApproval?: boolean;
  chatPendingQuestions: PendingQuestion[];
  turnDiff?: TurnDiffData;
  appliedMemory?: AppliedOrgMemoryTurn;
  /** Still drives turn-diff summary placement even when another turn owns fork actions. */
  isLastTurnGroup: boolean;
  isLastForkableTurnGroup: boolean;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  /**
   * True when this turn's code changes have been rolled back by a later
   * `revert_info` marker in the transcript. Renders the whole turn with a
   * faded + bordered treatment so the reverted attempt is visually
   * distinguishable from active history.
   */
  isReverted?: boolean;
  targetOverride?: { projectId: string; worktreeId: string; chatId: string };
  hideBranchActions?: boolean;
  sourceSdkSessionId?: string;
  suppressActiveForkAction?: boolean;
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  /**
   * What the turn's box lists, live or finished: its capability tiles and
   * the runs placed in it. Runs the composer's background drawer lists are
   * placed in no turn, and each other run in one (`placeAgentActivity`,
   * CAN-4690).
   */
  agentArtifacts?: readonly AgentArtifactReceiptV1[];
  /**
   * True when the transcript list hoisted this turn's user message into a
   * sticky section header and renders it there itself. The group then skips
   * its own user bubble so the message appears exactly once, and renders its
   * "Working for" / "Worked for" header into the head's slot under that
   * prompt (`StickyTurnHeaderPortal`), so the two pin as one box. Never
   * combined with `isReverted` — reverted turns keep their internal
   * collapsed rendering and are not hoisted. Other turns in the section
   * (watcher-fired follow-ups) keep their header in place.
   */
  hideUserMessage?: boolean;
  forceExpandedUserMessage?: boolean;
  /** Transcript-supplied click-to-jump handler for this turn's user bubble. */
  onJumpToMessage?: (element: HTMLElement) => void;
  /** Brings a wake's spawning tool call (or its prompt) into view. */
  onShowSpawningCall?: (target: SpawningCallTarget) => void;
  /**
   * Opens this turn and the step row holding `messageId` so the host can
   * bring that message into view. A new object for each request.
   */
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
  // This turn's chat. Its selectors run only when this chat's tab changes,
  // never for another chat's commit.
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
  // The model Auto picked for this turn, recorded by main per user message.
  const autoRoutedModel = useChatTabRenderState(chatTarget, ({ tab }) =>
    hasRoutingTarget
      ? tab?.autoRoutedModels?.[group.userMessage.id]
      : undefined,
  );
  // Main files a run's end and restart mark by its prompt.
  const recordKey = recordPromptId ?? group.userMessage.id;
  const turnOutcome = useChatTabRenderState(
    chatTarget,
    ({ tab }) =>
      tab?.turnEnds?.[recordKey]?.outcome ??
      tab?.unacceptedTurnEnds?.[recordKey],
  );
  // Main records each turn a restart cut off, keyed by its own prompt, so a
  // turn that resumed or started afterwards never inherits it.
  const turnInterrupted = useChatTabRenderState(
    chatTarget,
    ({ tab }) => tab?.interruptedTurns?.[recordKey] !== undefined,
  );
  const [showChoosingModel, setShowChoosingModel] = useState(false);

  const chatDetail = useChatDetail();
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
  // Threaded down to `ChatMessageItem` → `ChatBlockRenderer` → `ToolCallBlock`
  // and used locally for the collapsed-turn summary chip so the shared
  // plan/review comment tools (`RespondToComment`, `GetReviewComments`) get
  // the code-flavored icon in a Code Review sidecar chat instead of the Plan
  // Explore map glyph (see `ToolDisplayScope`).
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
  // Share-session state for the completed-turn Share button. Reuse the
  // composer view's idle/session fields so the guard stays consistent across
  // both surfaces.
  const shareTabState = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab }) => {
      if (!tab || tab.kind === 'file') {
        return null;
      }
      const composerView = toActiveComposerView(tab);
      return {
        title: composerView.title,
        hasMessages: composerView.hasStartedSession,
        busy: composerView.shareSessionBusy,
        sharedRun: composerView.sharedRun,
      };
    }),
  );
  // Read-only scopes keep the transcript and
  // drop every footer control that forks, branches, shares, rates, comments
  // on, watches or rewinds a turn.
  const readOnly = useWorkspaceIsReadOnly();
  const canBranch =
    !readOnly &&
    !hideBranchActions &&
    selectedWorktreeProjectId !== undefined &&
    !isCoworkChatTarget(selectedWorktreeProjectId);
  const [collapsed, setIsCollapsed] = useTurnCollapse(
    group.isComplete,
    chatDetail,
  );
  // A search hit opens the turn without changing its saved state, until the
  // person folds it again: their click wins over the hit that opened it.
  const [searchFoldedFor, setSearchFoldedFor] = useState<string>();
  // A fold lasts only for the hit it was made on: moving to another hit, or
  // closing the search, forgets it, so coming back to this hit opens the
  // turn again.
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
  // A tools-loaded continuation runs under its prompt; its receipts name it.
  const receiptOwnerId =
    continuationPromptId(group.userMessage) ?? userMessageId;
  const progressivelyMountedMessageIdsRef = useRef<Set<string>>(new Set());
  const progressiveTurnIdRef = useRef(userMessageId);
  if (progressiveTurnIdRef.current !== userMessageId) {
    progressiveTurnIdRef.current = userMessageId;
    progressivelyMountedMessageIdsRef.current.clear();
  }
  // Latest-ref so the refresh effect below keys on transcript state only. A
  // parent re-rendering during a streaming turn may hand this row a new
  // callback identity; that must not re-request the same history page.
  const onLoadHistoryRef = useRef(onLoadHistory);
  onLoadHistoryRef.current = onLoadHistory;
  // The turn this group pages through: its own, or the span that holds it.
  const pagingTurn = transcriptTurn ?? historyTurn;
  const pagingTurnId = pagingTurn?.id ?? userMessageId;
  const loadHistory = useCallback(
    (): void | Promise<void> => onLoadHistoryRef.current?.(pagingTurnId),
    [pagingTurnId],
  );
  useEffect(() => {
    // A resumed, partially loaded turn can finish while this view is open.
    // Refresh its completed preview/counts once; keep already inspected rows.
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
  // Landing (CAN-4810, CAN-5056): an explicit expand of a turn with a
  // blocked or errored step, or a click on its outcome or a tooltip entry,
  // reveals that step's row, focuses its toggle and rings it. The request
  // outlives the history load and the expanded rows' mount; collapsing,
  // another request, the reader acting elsewhere, or its deadline ends it.
  // Each request is a fresh object, so a repeated jump lands again.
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
  // The step a landing revealed; its folded step group stays open until the
  // turn collapses, since a forced open would otherwise close again.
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
      // Install the initial lazy page while the turn is still collapsed. The
      // subsequent expansion then uses the existing section-head scroll; it
      // must not be mistaken for an infinite-scroll prepend above the viewport.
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
          // The existing history error control owns retry. Open the section
          // without landing rather than leaving an unhandled rejection.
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

  // When a turn newly transitions to reverted (a later marker covered it),
  // collapse it. Doesn't auto-expand if the turn becomes un-reverted, which
  // shouldn't happen in normal flow but is a defensive default.
  useEffect(() => {
    if (!prevRevertedRef.current && isReverted) {
      setIsRevertedCollapsed(true);
    }
    prevRevertedRef.current = isReverted;
  }, [isReverted]);

  // Opened as saved state, so the person can collapse the turn again. A
  // reverted turn's fold opens too: a reveal shows the message it names. A
  // request naming the turn's own head row (CAN-9098) opens only the fold;
  // the head shows whether or not the turn's steps are collapsed.
  useLayoutEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.messageId !== userMessageId) setIsCollapsed(false);
    setIsRevertedCollapsed(false);
  }, [revealRequest, setIsCollapsed, userMessageId]);

  const { intermediateMessages, finalMessages, trailingToolMessages } =
    useMemo(() => {
      if (transcriptTurn?.before === undefined)
        return splitFinalMessages(group.assistantMessages);
      // A sparse preview can omit the tool row separating a question from the
      // final response. Keep the selection computed from the complete turn.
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

  // Summary counts include both intermediate and trailing tool messages
  // since both are hidden when collapsed. A paged turn shows the counts its
  // index projected for the whole turn, so its loaded rows (hundreds, on the
  // long turn a chat opens to) are not counted for a result nobody reads.
  const projectedSummary =
    transcriptTurn?.before !== undefined ? transcriptTurn.summary : undefined;
  const summary = useMemo(
    () =>
      projectedSummary ??
      computeTurnSummary([...intermediateMessages, ...trailingToolMessages]),
    [projectedSummary, intermediateMessages, trailingToolMessages],
  );

  // Outcomes count the same steps as the summary; receipts may sit on any
  // message of the turn, including a system notice beside the final answer.
  // A complete turn's own rows can be loaded while its delayed receipt is
  // omitted elsewhere. Merge projected denial IDs with loaded receipts so
  // newer live denials still apply. Without those IDs, retain the projection;
  // a sparse page also needs its full-turn counts. Missing metadata is unknown.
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
  // Settled only on an authoritative completion stamp; a turn that merely
  // went quiet keeps its unresolved calls pending.
  const turnSettled =
    group.isComplete &&
    group.timerMessage.blocks.some(
      (block) =>
        block.type === 'turn_timer' && typeof block.completedAt === 'number',
    );
  // The tooltip's steps, from fully loaded rows only: a paged turn's
  // tooltip says its counts instead. A paged turn's missing results may be
  // on another page, so they are no evidence of an interruption.
  const pagedTurn = transcriptTurn?.before !== undefined;
  const outcomeEvidence = useMemo(
    () => ({ settled: turnSettled, resultsComplete: !pagedTurn }),
    [turnSettled, pagedTurn],
  );
  const usesProjectedOutcomes =
    transcriptTurn?.before !== undefined ||
    (transcriptTurn?.complete === true &&
      projectedDeniedToolUseIds === undefined);
  // Likewise computed only for a turn that does not show projected outcomes.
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
  // Errors a later call of the same kind recovered, from the same source as
  // `outcomes`. A summary saved before this count existed has none.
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
  // Most turns have no outcome to list.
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
  // The step a landing aims at: the requested one when it is loaded, else
  // the first blocked one in transcript order, else the first errored one,
  // else the first interrupted one, among the rows loaded so far.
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
      // A sparse tail cannot establish the first affected step unless all
      // outcomes of the preferred kind are present. Keep section-head focus
      // rather than landing on a later failure or a later blocked row.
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
    // A row reused for another turn starts without its predecessor's landing.
    setLanding(null);
    setRevealMessageId(undefined);
  }, [userMessageId]);
  useEffect(() => {
    if (landing === null) return;
    // The reader acting anywhere outranks a landing still waiting for its row.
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
  // Clicking the outcome or a tooltip entry: a collapsed turn expands (and
  // loads) first; an open one keeps its state and lands again.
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

  // Pre-compute whether any final message has visible (non-task-mgmt) content,
  // so we don't recompute inside the .map() on every render.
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

  // Bot proposals that wait for an answer keep their row (CAN-8163).
  // Started work keeps its card in view too, and so does a Bot's Decided
  // row with its Override (CAN-10156), and a held call's "Waiting for you"
  // row (CAN-10159).
  const keepsOwnRow = useBotApprovalRows(
    useBotDecisionRows(useWorkStartRows(useBotProposalRows(chatId))),
  );
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const needsCollapsedMessages =
    group.isComplete &&
    (isCollapsed ||
      (searchMessageId === undefined &&
        group.assistantMessages.length >= PROGRESSIVE_TURN_MESSAGE_THRESHOLD));
  // While this turn holds the active Read aloud key (`readAloudHolders`),
  // neither its fold nor its reverted bar takes the message being read off
  // the screen, so its Stop stays while it plays; once the reading ends,
  // the fold drops a steer like any other step and the bar folds again.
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
        // Answer reservation is optimistic. Keep its component mounted until
        // the card finishes submission, so rollback retains input and errors.
        // Settled answered cards render nothing themselves.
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
    // Mounted IDs live in a ref so admitting a batch does not itself force an
    // extra commit. The revision invalidates this memo on the next animation
    // frame after that ref has been populated.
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
  // Chat detail: `compact` folds back-to-back tool calls into one row ("Ran
  // 3 commands"); `recent` (CAN-4274) also keeps the newest steps of the run
  // a turn is still adding to in view; `detailed` keeps every step its own
  // row.
  const groupToolCalls = chatDetail === 'compact';
  const liveStepWindowEnabled = chatDetail === 'recent';
  // Clean chat look with grouping on: every step between two replies is one
  // closed line, and the running turn's tail is a live line that shimmers
  // what it does, in the run's own place. "Show only recent steps" also
  // keeps the work on one line.
  const cleanGrouping = groupToolCalls || liveStepWindowEnabled;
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
  // The turn's rows in render order: a message segment is a row, and a step
  // group between rows ends any work card stack (see `work-card-stack.ts`).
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
  const workCardSlots = useWorkCardStackSlots(workCardRows, botsEnabled);
  // The body's rows as drawn now, after this turn's fold: back-to-back
  // agent-sent steers from one sender share a line and a footer. The prompt
  // above and the rows after the turn are never part of a body run, so the
  // fold can only change runs it draws itself.
  const agentSentBodyRows = useMemo(
    () => agentSentBodyRowsOf(cleanSegments, rendersVisualOnly),
    [cleanSegments, rendersVisualOnly],
  );
  const renderMessageItem = (msg: DisplayMessage): JSX.Element => {
    // With the live step window a row can be part of a message, or a trimmed
    // copy of one; key, settle and place it by the message it came from.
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
    // Wait for the existing lifecycle: the expansion committed, the turn's
    // history page installed and the expanded rows mounted, progressively
    // and in order for a large turn, so rows above the target are already in
    // place when it appears. Each of those re-runs this effect; between them
    // a bounded frame retry covers rows that mount a frame late, and a turn
    // that stops making progress gives up. A failed load keeps the
    // section-head landing.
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

  // Reset is eligible only on turns whose snapshot was captured, that
  // produced visible file changes, AND that haven't already been rolled
  // back by a later marker — there's nothing to undo on a turn with no
  // diff stats or on an already-reverted turn (its snapshot is what's
  // currently checked out), and the action would be confusing.
  const turnEligibleForReset =
    (turnDiff?.treeRefs?.length ?? 0) > 0 &&
    (turnDiff?.files.length ?? 0) > 0 &&
    !isReverted;
  // Reset to point restores a prompt's start and cuts the transcript after
  // it, so it needs a prompt: a wake's turn (its head is the wake's display
  // row, not a user message) has none unless it continues one.
  const hasResetTarget =
    group.userMessage.role === 'user' || resetTurnId !== undefined;
  const userResetHandler =
    !readOnly && onResetToPoint && turnEligibleForReset && hasResetTarget
      ? onResetToPoint
      : undefined;
  // The clean changes card's Undo asks first, like the prompt's Revert.
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  // The header's "Used 3 memories" opens this. It lives here, not in the
  // control, so the dialog and its unsent feedback survive the live header
  // giving way to the finished one.
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  // Whichever header's "Used 3 memories" is mounted: the dialog's opener
  // may be gone by the time it closes, so focus returns here.
  const memoryTriggerRef = useRef<HTMLButtonElement>(null);
  // The reply's Copy button copies the turn's answer, the final messages'
  // text, or every reply text when there is no final one (CAN-4704).
  const replyCopyText = useMemo((): string => {
    const textOf = (messages: readonly DisplayMessage[]): string =>
      messages
        .flatMap((message) =>
          message.blocks.flatMap((block) =>
            block.type === 'text' && block.text.trim() !== ''
              ? [block.text]
              : [],
          ),
        )
        .join('\n\n');
    return textOf(finalMessages) || textOf(group.assistantMessages);
  }, [finalMessages, group.assistantMessages]);
  // A finished plan turn copies its plan, not its prose, through the same
  // policy as the web transcript; only reading these blocks is desktop's
  // (CAN-5354). Each call counts once, in the order the agent made it.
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
  // The reply is still typing in (Smooth streaming): its Copy and Read aloud
  // wait, as the timer row's do.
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
  // Read aloud reads the reply's prose, even on a plan turn (CAN-8467).
  const readAloudAction =
    group.isComplete && replyCopyText.trim() !== '' ? (
      <TurnReadAloudAction
        key={`${group.userMessage.id}:read-aloud`}
        readKey={group.userMessage.id}
        text={replyCopyText}
        chat={routedChatTarget}
      />
    ) : null;
  const timerBlock =
    group.timerMessage.blocks.length === 1 &&
    group.timerMessage.blocks[0].type === 'turn_timer'
      ? group.timerMessage.blocks[0]
      : null;
  const isActiveTimer =
    timerBlock !== null &&
    (timerBlock.completedAt === null || timerBlock.completedAt === undefined);
  // The dock's pending approval pauses only this chat's unfinished turn.
  const waitingForUser = waitingForApproval && isActiveTimer;
  // Which of this turn's unresolved calls those approvals hold. Only the
  // waiting turn subscribes; every other turn keeps the empty signal.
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
  // One pending status from submission to the first visible reply or step.
  // Auto routing names its own wait, so "Choosing a model…" replaces it.
  const showStarting =
    starting &&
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
  // Running prompt actions retain their live-session rules; every completed
  // reply, including a background wake, gets its own snapshot actions.
  const promptHead = group.userMessage.role === 'user';
  // One resolved end for the summary, header and footer, so none of them
  // says "Completed" for a turn the others call interrupted (see
  // `recordedTurnEnd`).
  const canonicalOwner = timerBlock?.turnId !== undefined ? timerBlock : null;
  const { ownerIsHeadRun, recordedOutcome } = recordedTurnEnd(
    group,
    turnOutcome,
    promptRunsLater,
    recordPromptId,
  );
  // A restart that cut off the head's run marks the head interrupted; it
  // says nothing about a later continuation that owns the turn.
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
  // A whole-chat fork into a new task (a cloud chat, CAN-7007) has no fork
  // point, so it sits on the latest completed turn only.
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
          ? // A prompt's run, including a Resume that runs in a wake's turn
            // (its timer is the prompt's); an autonomous wake's run isn't.
            (promptHead || canonicalOwner?.userMessageId !== undefined) &&
            sourceSdkSessionId !== undefined &&
            !suppressActiveForkAction
          : group.isComplete &&
            (isLastForkableTurnGroup || hasForkableAssistantContent(group))));
  // Branch, Share and Run comments act on a local session, so they ride
  // only with the local fork; a cloud chat's whole-chat fork shows Fork alone.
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
  // Note: in raw `source.messages` the turn timer is appended right after
  // the user message (before any assistant content arrives) — only
  // `reorderMessagesForDisplay` floats it to the end for rendering. So we
  // identify the turn for fork/branch truncation by the user message id;
  // the store cuts up to the next reply boundary.
  // Wake heads are display-only. Their persisted timer anchors the selected
  // execution; the store stops before the next prompt or autonomous execution.
  const forkAfterUserMessageId = forkCutPoint(
    group,
    transcriptTurn?.before !== undefined,
  );

  // Watcher (eye) button next to the active-turn fork action. Only shown for a
  // real worktree chat while its turn is active — a chat-completion watcher can
  // only be created against a turn that is still running (or held open).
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
  // Share affordance sits with the fork/branch actions on each substantive
  // completed reply (its natural "share this finished session" home now that it
  // has moved out of the composer). Only rendered for a real, non-file chat tab
  // resolved from the store; enablement (busy/empty) is handled by the control.
  // Turn-level thumbs up/down (CAN-1521). The `chatId === undefined` check is
  // the ENTIRE read-only gate: `TranscriptViewer` passes no `chatId` and is the
  // only consumer behind the audit trail, pipeline step detail, and workflow
  // run views, so those surfaces are excluded by construction.
  //
  // Reverted turns intentionally keep the control — a reverted turn is the
  // highest-signal thumbs-down there is.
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

  // Comments affordance rides next to the share control, but only once the
  // session is actually shared as a run (CAN-397) — an unshared session has no
  // comment surface, so the footer stays exactly as it was.
  // A live share viewer's Reply (CAN-10119): their next message answers
  // this turn's reply.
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

  // Clean chat look: the reply row is Copy, Fork, then "•••" with Branch,
  // Share (and Run comments) and Good / Bad response, then the time.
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
  // Clean chat look: while the turn runs, its watch, fork and auto-archive
  // actions sit at the end of the "Working for" header, and the row under
  // the reply holds the live line, so that row keeps one height from the
  // first frame to the last.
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
  // Without grouping, the step still running on screen shimmers itself; the
  // live line only says "Thinking" while none does.
  const lastShownBlocks =
    renderedVisibleMessages[renderedVisibleMessages.length - 1]?.blocks ?? [];
  const lastShownBlock = lastShownBlocks[lastShownBlocks.length - 1];
  const stepShimmersOnScreen =
    lastShownBlock !== undefined &&
    (((lastShownBlock.type === 'tool_use' || lastShownBlock.type === 'agent') &&
      lastShownBlock.result === undefined) ||
      lastShownBlock.type === 'thinking');
  const lastCleanSegment = cleanSegments[cleanSegments.length - 1];
  const liveLineInSteps =
    (!cleanGrouping || liveStepWindowEnabled) &&
    lastCleanSegment?.kind === 'steps';
  // A paused turn is not working, so it shows no "Thinking".
  const turnPaused = isTurnTimerPaused({
    finishedAt: timerBlock?.completedAt,
    pausedAt: timerBlock?.pausedAt,
    resumedAt: timerBlock?.resumedAt,
    waitingForUser,
  });
  // Compact: one line a run, in the run's own place. The run the turn is
  // adding to says what the turn does now (and where a held call says it
  // waits); after a reply the same place reads "Thinking" until the next run
  // takes it over, so the work never swaps a row under the turn for one
  // inside it. The row under the turn then holds no line.
  const liveLineAfterSteps =
    groupToolCalls && lastCleanSegment?.kind !== 'steps' && !turnPaused;
  // A run's line is named by what comes before it, not by its first step, so
  // the "Thinking" line after a reply and the run that takes its place are
  // one row: its held words, its wipe and its open state carry over when the
  // first call arrives.
  const lineKeyAfter = (index: number): string => {
    const before = index === 0 ? undefined : cleanSegments[index - 1];
    // A message split around its steps shows as several pieces with one id;
    // the piece's own key tells them apart.
    return `clean-run-after-${
      before === undefined
        ? 'start'
        : before.kind === 'message'
          ? stepPieceOf(before.message).key
          : before.key
    }`;
  };
  const timerRowHoldsNoLine = groupToolCalls || liveLineInSteps || turnPaused;
  // Recent and Detailed: the "Thinking" line stands apart from the steps
  // and shows only after a quiet moment with none running, so it does not
  // flash between two quick calls. A wait the host names ("Choosing a
  // model…") follows "Starting…" at once, so the turn never shows nothing.
  const thinkingDue = useLiveThinkingDue(
    !group.isComplete && !stepShimmersOnScreen,
  );
  const cleanLiveLine =
    !showStarting &&
    !group.isComplete &&
    (groupToolCalls
      ? liveLineAfterSteps
      : thinkingDue || (showChoosingModel && !stepShimmersOnScreen)) ? (
      <CleanToolStepGroup
        // A line of its own after each reply, so the words it held for the
        // run before never follow it down the turn.
        key={lineKeyAfter(cleanSegments.length)}
        live
        workingLabel={showChoosingModel ? 'Choosing a model…' : undefined}
        isCodeReviewChat={isCodeReviewChat}
      />
    ) : null;

  // When this turn was rolled back by a later revert_info marker, wrap the
  // whole turn output in a faded + bordered container so the discarded
  // attempt reads as inactive without altering the data model. Plain
  // function so the wrapper component identity is stable across renders.
  const wrapReverted = (children: ReactNode): JSX.Element =>
    isReverted ? (
      <RevertedTurnWrapper>{children}</RevertedTurnWrapper>
    ) : (
      <>{children}</>
    );

  // Reverted turns collapse to a single bar by default — the bad attempt
  // shouldn't dominate the transcript. The bar shows a preview of the
  // user's prompt so it's still scannable; click expands the full content.
  const userPromptPreview = useMemo(() => {
    const text = group.userMessage.blocks
      .flatMap((b) => (b.type === 'text' ? [b.text.trim()] : []))
      .filter((t) => t.length > 0)
      .join(' ')
      .replace(/\s+/g, ' ');
    if (text.length <= 80) return text;
    return text.slice(0, 80).trimEnd() + '…';
  }, [group.userMessage.blocks]);

  // A turn heading its section renders its header under the hoisted prompt,
  // in the sticky head, so they pin as one box.
  const pinnedHeader = hideUserMessage && !isReverted;
  // "· Used 3 memories" after the outcomes on the turn's header, live or
  // finished, so the memories added on send read as part of the turn.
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
  // Headers without a chevron say it after their words, behind a "·".
  const memoryControl = memoryAfter?.(true);
  const liveHeader = (
    <TurnWorkHeader
      startedAt={timerBlock?.startedAt}
      finishedAt={null}
      pausedAt={timerBlock?.pausedAt}
      resumedAt={timerBlock?.resumedAt}
      accumulatedPausedDurationMs={timerBlock?.accumulatedPausedDurationMs}
      waitingForUser={waitingForUser}
      live
      trailing={cleanLiveActions}
      outcome={memoryControl}
      pinned={pinnedHeader}
      dataTestId="turn-work-header"
    />
  );

  // A reverted turn whose message is being read stays open until the reading
  // stops or ends, even after the person folds its bar.
  const revertedFolded = isRevertedCollapsed && readingKey === null;
  const revertedHeader = isReverted ? (
    <RevertedTurnHeader
      isOpen={!revertedFolded}
      onToggle={(): void => setIsRevertedCollapsed(!revertedFolded)}
      preview={userPromptPreview}
    />
  ) : null;
  if (revertedFolded && revertedHeader) return wrapReverted(revertedHeader);

  // The head's slot exists from its first commit, before paint.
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
      {/* Clean chat look: the running turn opens with "Working for 28s"; once
          it is done the folded steps' header reads "Worked for 3m 24s". The
          header opens a just-submitted first send with "Starting…" instead. */}
      {showStarting ? (
        <TurnWorkHeader
          starting
          setup={startingSetup}
          outcome={memoryControl}
          dataTestId="turn-starting-status"
        />
      ) : !group.isComplete ? (
        placeHeader(liveHeader)
      ) : null}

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
          ? // A finished reply-only turn keeps its header, with nothing to
            // fold, so the hairline and time stay where they were.
            placeHeader(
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

      {/* One keyed list keeps question input mounted through turn completion
          and expand/collapse, while preserving the original message order.
          Questions never fold into a tool-step group, so they stay keyed at
          this level. */}
      <WorkCardStackContext.Provider value={workCardSlots}>
        <AgentSentRunsProvider
          rows={agentSentBodyRows}
          messageText={userMessageCopyText}
        >
          {/* One keyed list, the line after the last reply at its end, so
              that line is matched with the run that replaces it. */}
          {[...cleanSegments, null].map((segment, index) =>
            segment === null ? (
              liveLineAfterSteps ? (
                cleanLiveLine
              ) : null
            ) : segment.kind === 'message' ? (
              renderMessageItem(segment.message)
            ) : !cleanGrouping ? (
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
                key={
                  groupToolCalls
                    ? lineKeyAfter(index)
                    : `clean-steps-${segment.key}`
                }
                segment={segment}
                trailingActivity={
                  liveStepWindowEnabled && segment === lastCleanSegment
                    ? cleanLiveLine
                    : undefined
                }
                alwaysFolded={groupToolCalls}
                live={!group.isComplete && index === cleanSegments.length - 1}
                outcomeEvidence={outcomeEvidence}
                deniedToolUseIds={cleanDeniedToolUseIds}
                workingLabel={
                  showChoosingModel ? 'Choosing a model…' : undefined
                }
                forceExpanded={segment.messages.some((message) => {
                  const id = stepPieceOf(message).source.id;
                  return (
                    (searchMessageId !== undefined && id === searchMessageId) ||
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
                liveSteps={
                  liveStepWindowEnabled &&
                  !group.isComplete &&
                  index === cleanSegments.length - 1
                    ? liveStepWindow(segment.messages).map(renderMessageItem)
                    : undefined
                }
                hiddenSteps={
                  liveStepWindowEnabled &&
                  !group.isComplete &&
                  index === cleanSegments.length - 1
                    ? stepsBeforeLiveWindow(segment.messages).map(
                        renderMessageItem,
                      )
                    : undefined
                }
              >
                {segment.messages.map(renderMessageItem)}
              </CleanToolStepGroup>
            ),
          )}
        </AgentSentRunsProvider>
      </WorkCardStackContext.Provider>

      {/* Placement keeps live runs in the drawer. What the turn made, and
          its finished runs, list here while it streams and after. */}
      {agentArtifacts.length > 0 ? (
        <DesktopAgentActivitySection
          key={group.userMessage.id}
          artifacts={agentArtifacts}
          defaultExpanded={isLastTurnGroup}
          ownerUserMessageId={group.userMessage.id}
          chatTarget={routedChatTarget}
        />
      ) : null}

      {/* The turn's files appear only once it is done. */}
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
          {/*
            `timerBlock` is null whenever the timer message carries anything
            other than exactly one `turn_timer` block, and the feedback control
            normally rides beside `TurnTimer`'s completion stamp. Without
            this branch a completed turn in that shape would render no thumbs at
            all, so the control is pinned to its own right-aligned row here and
            the affordance stays available for every completed turn. The
            reply's Copy joins it there for the same reason (CAN-4704). Like
            the timer row's, both stay visible at rest.
          */}
          {((fallbackCopyAction !== undefined && !textDrawing) ||
            (readAloudAction !== null && !textDrawing) ||
            forkHandler !== undefined ||
            moreMenu !== undefined ||
            feedbackControl !== undefined ||
            (liveShareReply !== undefined && commentsButton !== undefined)) && (
            <TurnFooterRow variant="actions" data-testid="turn-feedback-row">
              {/* Like the timer row's, Copy and Read aloud wait until the
                  reply has finished typing in. */}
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

/**
 * One turn of the transcript. The scope lets its footer wait for a reply
 * that is still typing in.
 */
export function TurnGroupRenderer(
  props: ComponentProps<typeof TurnGroupContent>,
): JSX.Element {
  return (
    <TurnTextDrawingScope>
      <TurnGroupContent {...props} />
    </TurnTextDrawingScope>
  );
}
