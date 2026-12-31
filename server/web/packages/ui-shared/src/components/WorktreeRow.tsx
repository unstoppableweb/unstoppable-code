import { Tooltip } from '../primitives/Tooltip';
import { TextLink, type WorktreePrLinkTone } from '../primitives/TextLink';
import type { WorkEntryAutoDeleteRowState } from '@canopy/protocol';
import { SidebarAutoDeleteBadge } from './SidebarAutoDeleteBadge';
import { Dot, type DotTone } from '../primitives/Badge';
import { ChoiceMark } from '../primitives/Choice';
import type {
  CSSProperties,
  FocusEvent,
  ForwardedRef,
  JSX,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  ReactNode,
} from 'react';
import {
  cloneElement,
  createContext,
  forwardRef,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { Button } from '../primitives/Button';
import { GroupedDiffStats } from './GroupedDiffStats';
import {
  ITEM_PREVIEW_OPEN_DELAY_MS,
  PREVIEW_CARD_SURFACE,
  HoverCard,
} from '../primitives/HoverCard';
import {
  isPrStatusInMergeQueue,
  PR_STATUS_ICONS,
  prHasSuccessIndicator,
  prStatusColorClass,
  prStatusIconKind,
  type WorktreePrBadgeCheckStatus,
  type WorktreeRowMergeQueuePhase,
  type WorktreeRowPrStatus,
} from './pr-status-glyph';
import { SharedWithTeammatesBadge } from './SharedWithTeammatesBadge';
import { SidebarPinnedBadge } from './SidebarPinnedBadge';
import {
  formatCompactAge,
  formatRelativeTime,
} from '../lib/format-relative-time';
import { useMinuteClock } from '../lib/useMinuteClock';
import { trackInputModality, wasFocusVisible } from '../lib/input-modality';
import { CometSpinner } from '../primitives/CometSpinner';
import { RunSpinner } from './RunSpinner';
import { ThinkingSpinner } from '../primitives/ThinkingSpinner';
import {
  AgentStateGlyph,
  HELD_TASK_GLYPH_LABEL,
  backgroundTasksLabel,
} from './AgentStateGlyph';
import { AppAdvisorWatcherIcon } from '../icons/AppAdvisorWatcherIcon';
import { HoverCardIconSlot } from './HoverCardIconSlot';
import { PlanMapIcon } from '../icons/PlanMapIcon';
import { DoneCheckIcon } from '../icons/DoneCheckIcon';
import {
  BranchIcon,
  GitForkIcon,
  FolderIcon,
  GitDraftIcon,
  GitMergeConflictIcon,
  CircleCheckIcon,
  GitMergeIcon,
  GitMergeQueueIcon,
  PinFilledIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
  GraphIcon,
  HookIcon,
  PipelineIcon,
  QuestionMarkIcon,
  RaisedHandIcon,
  RocketLaunchIcon,
  SplitPrIcon,
  TerminalIcon,
  TimeFliesIcon,
  ShareIcon,
  WarningIcon,
  CheckIcon as AppCatalogCheckIcon,
} from '../icons/AppIcons';
import type { IconSize } from '../icons/icon-size';
import { formatCondensedCount } from '../lib/condensedCount';
import {
  OPERATIONAL_STATUS_COLORS,
  SIDEBAR_INDICATOR_COLORS,
} from '../lib/operational-status-colors';
import { STATUS_GLYPHS } from '../lib/status-glyph';
import { StatusGlyph } from '../primitives/StatusGlyph';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export type WorktreeRowUiStatus =
  | 'idle'
  | 'planning'
  | 'working'
  | 'unread'
  | 'done';

export type WorktreePipelineStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure'
  | 'paused';

export type WorktreeTerminalStatus = 'running' | 'unseen' | 'unseen-failure';

export type WorktreeScriptStatus = 'running';

export type WorktreeHookStatus = 'running';

export type WorktreeGraphBuildStatus = 'building';

export type WorktreeSplitStatus = 'active' | 'review' | 'done';

export type WorktreeSetupPhase =
  | 'idle'
  | 'git-pending'
  | 'running-setup'
  | 'running-teardown'
  | 'running-archive'
  | 'creating';

export function isSetupLifecyclePhase(
  phase: WorktreeSetupPhase | undefined,
): phase is 'git-pending' | 'running-setup' {
  return phase === 'git-pending' || phase === 'running-setup';
}

function presentedSetupPhase(
  setupPhase: WorktreeSetupPhase | undefined,
  healthIssue: WorktreeRowHealthIssue | undefined,
): WorktreeSetupPhase | undefined {
  return setupPhase === 'git-pending' && healthIssue?.status === 'broken'
    ? undefined
    : setupPhase;
}

export interface WorktreeCreationFailure {
  readonly reason: string;
  readonly onRetry?: () => void;
  readonly onDiscard?: () => void;
}

export type WorktreeRowRuntimeState = 'fresh' | 'done' | 'archived';

export type {
  WorktreePrBadgeCheckStatus,
  WorktreeRowMergeQueuePhase,
  WorktreeRowPrStatus,
} from './pr-status-glyph';

function withTestIdSuffix(testId: string, suffix?: string): string {
  return suffix ? `${testId}${suffix}` : testId;
}

export interface WorktreeRowHoverPreview {
  projectName?: string;
  projectIcon?: ReactNode;
  baseBranch?: string;
}

export interface WorktreeRowDiffStats {
  insertions: number;
  deletions: number;
}

export interface WorktreeRowHealthIssue {
  status: 'broken' | 'mismatch';
  reason?: string;
}

export interface WorktreeRowDepthBadge {
  depth: number;
  topMost: { branchName: string; animalName: string };
  directParent?: { branchName: string; animalName: string };
}

export interface WorktreeRowMultiSelect {
  readonly selectMode?: boolean;
  readonly selectable?: boolean;
  readonly selected: boolean;
}

function rowHighlightClassName(
  selected: boolean,
  multiSelected: boolean,
): string | null {
  if (multiSelected || selected) return 'bg-muted fg-primary';
  return null;
}

export interface WorktreeRowProps {
  branchLabel: string;
  branchName?: string;
  worktreeId?: string;
  testIdSuffix?: string;
  uiStatus: WorktreeRowUiStatus;
  statusModel?: 'classic' | 'focused';
  selected?: boolean;
  multiSelect?: WorktreeRowMultiSelect;
  isStreaming?: boolean;
  held?: boolean;
  backgroundTasks?: number;
  isRunningRun?: boolean;
  isDiscovering?: boolean;
  pipelineStatus?: WorktreePipelineStatus;
  terminalStatus?: WorktreeTerminalStatus;
  scriptStatus?: WorktreeScriptStatus;
  hookStatus?: WorktreeHookStatus;
  graphBuildStatus?: WorktreeGraphBuildStatus;
  splitStatus?: WorktreeSplitStatus;
  splitStatusMessage?: string;
  awaitingApproval?: boolean;
  hasPendingToolApproval?: boolean;
  hasPendingQuestion?: boolean;
  hasWaitingDecision?: boolean;
  hasUnread?: boolean;
  hasIdleWatcherChats?: boolean;
  hasScheduledMessages?: boolean;
  healthIssue?: WorktreeRowHealthIssue;
  hasMismatch?: boolean;
  setupPhase?: WorktreeSetupPhase;
  creationFailure?: WorktreeCreationFailure;
  queuedRemoval?: 'archive' | 'delete';
  lastKnownPrStatus?: WorktreeRowPrStatus;
  sharedWithTeammates?: boolean;
  pinnedToTop?: boolean;
  autoDelete?: WorkEntryAutoDeleteRowState;
  onAutoDeleteActivate?: () => void;
  autoDeleteReadOnly?: boolean;
  lastActivityAt?: string | number;
  hoverPreview?: WorktreeRowHoverPreview;
  isCreatingPr?: boolean;
  prCreatingSlot?: ReactNode;
  prMergingSlot?: ReactNode;
  diffStats?: WorktreeRowDiffStats;
  diffStatsStyle?: 'short' | 'complete';
  runtimeState?: WorktreeRowRuntimeState;
  doneLabel?: string;
  textScale?: 'default' | 'sidebar';
  compact?: boolean;
  nested?: boolean;
  nestedChildDepth?: number;
  isDragging?: boolean;
  dragCursor?: boolean;
  nonSortableInteraction?: boolean;
  isTearingDownVisual?: boolean;
  unavailable?: boolean;
  onIntent?: (phase: 'start' | 'end', source: 'pointer' | 'focus') => void;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onDragPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  dragHandleSlot?: ReactNode;
  actionChipSlot?: ReactNode;
  actionChipButtonCount?: number;
  archiveAfterPin?: boolean;
  actionChipAlwaysVisible?: boolean;
  pipelinePopoverSlot?: ReactNode;
  pipelinePopoverListId?: string;
  terminalPopoverSlot?: ReactNode;
  scriptPopoverSlot?: ReactNode;
  hookPopoverSlot?: ReactNode;
  approvalPopoverSlot?: ReactNode;
  unreadPopoverSlot?: ReactNode;
  toolApprovalPopoverSlot?: ReactNode;
  watcherPopoverSlot?: ReactNode;
  scheduledMessagesPopoverSlot?: ReactNode;
  depthBadge?: WorktreeRowDepthBadge;
  worktreeIdSlot?: ReactNode;
  runStatusSlot?: ReactNode;
  statusSlot?: ReactNode;
  trailingIconSlot?: ReactNode;
  creatorSlot?: ReactNode;
  onWarningClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  onPipelineIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onPipelineIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onPipelineIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onPipelineIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onPipelineIconClick?: (event: MouseEvent<HTMLSpanElement>) => void;
  onPipelineIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onTerminalIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onTerminalIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onTerminalIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onTerminalIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onTerminalIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onScriptIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onScriptIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onScriptIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onScriptIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onScriptIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onHookIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onHookIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onHookIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onHookIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onHookIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onApprovalIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onApprovalIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onApprovalIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onApprovalIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onApprovalIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onToolApprovalIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onToolApprovalIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onToolApprovalIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onToolApprovalIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onToolApprovalIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onUnreadIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onUnreadIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onUnreadIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onUnreadIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onUnreadIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onWatcherIconMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onWatcherIconMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onWatcherIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onWatcherIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onWatcherIconKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onScheduledMessagesIconMouseEnter?: (
    event: MouseEvent<HTMLSpanElement>,
  ) => void;
  onScheduledMessagesIconMouseLeave?: (
    event: MouseEvent<HTMLSpanElement>,
  ) => void;
  onScheduledMessagesIconFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onScheduledMessagesIconBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onScheduledMessagesIconKeyDown?: (
    event: KeyboardEvent<HTMLSpanElement>,
  ) => void;
  dataWorktreeId?: string;
  dataWorktreeName?: string;
  dataProjectId?: string;
  dataBranch?: string;
  dataTestId?: string;
  style?: CSSProperties;
  touchTarget?: boolean;
}

const TRAILING_PR_GLYPH_SIZE: IconSize = 'sm';
const TRAILING_PR_CHECK_SIZE: IconSize = 'md';
const CLASSIC_LEADING_GLYPH_CLASS =
  'relative inline-flex h-6 w-6 items-center justify-center rounded-sm';
const CLASSIC_TRAILING_DOT_CLASS =
  'relative inline-flex h-5 w-6 shrink-0 items-center justify-center rounded-sm';

const SUBTITLE_BADGE_HIT_AREA =
  "relative before:absolute before:-inset-x-0.5 before:-inset-y-1 before:content-['']";
const TRAILING_GLYPH_SLOT_CLASS =
  'inline-flex h-4 w-4 shrink-0 items-center justify-center box-content';

const WorktreeRowDragCursorContext = createContext({
  enabled: false,
  isDragging: false,
});

export function WorktreeRowDragCursorProvider({
  isDragging,
  children,
}: {
  isDragging: boolean;
  children: ReactNode;
}): JSX.Element {
  const value = useMemo(
    () => ({ enabled: isDragging, isDragging }),
    [isDragging],
  );
  return (
    <WorktreeRowDragCursorContext.Provider value={value}>
      {children}
    </WorktreeRowDragCursorContext.Provider>
  );
}

function statusDotTokens(status: WorktreeRowUiStatus): {
  color: string;
  label: string;
} {
  switch (status) {
    case 'planning':
      return {
        color: SIDEBAR_INDICATOR_COLORS.warning,
        label: 'Planning',
      };
    case 'working':
      return {
        color: SIDEBAR_INDICATOR_COLORS.purple,
        label: 'Working',
      };
    case 'unread':
      return {
        color: SIDEBAR_INDICATOR_COLORS.blue,
        label: 'Unread',
      };
    case 'done':
      return {
        color: STATUS_GLYPHS.done.ink,
        label: 'Done',
      };
    case 'idle':
    default:
      return {
        color: SIDEBAR_INDICATOR_COLORS.neutral,
        label: 'Idle',
      };
  }
}

export function WorktreeRowPrimaryIndicator({
  uiStatus,
  setupPhase,
  doneLabel = 'Done',
  planningLabel = 'Planning',
  layout = 'compact',
  merged = false,
  testIdSuffix,
}: {
  uiStatus: WorktreeRowUiStatus;
  setupPhase?: WorktreeSetupPhase;
  doneLabel?: string;
  merged?: boolean;
  planningLabel?: string;
  layout?: 'classic' | 'compact';
  testIdSuffix?: string;
}): JSX.Element {
  const isCreating = setupPhase === 'creating';
  const isRunningSetup = isSetupLifecyclePhase(setupPhase) || isCreating;
  const isArchiving = setupPhase === 'running-archive';
  const isTearingDown = setupPhase === 'running-teardown' || isArchiving;
  const statusTitle = isTearingDown
    ? isArchiving
      ? 'Archiving worktree…'
      : 'Deleting worktree…'
    : isRunningSetup
      ? isCreating
        ? 'Creating task…'
        : 'Running setup…'
      : null;
  if (statusTitle) {
    if (layout === 'classic') {
      return withStatusTooltip(
        statusTitle,
        <span
          className="inline-flex h-3 w-3 items-center justify-center"
          aria-label={statusTitle}
        >
          <LoadingSpinner tone="accent" className="-translate-y-px" />
        </span>,
      );
    }
    return withStatusTooltip(
      statusTitle,
      <span
        className="inline-flex h-6 w-6 items-center justify-center"
        aria-label={statusTitle}
      >
        <span className="inline-flex h-4 w-4 items-center justify-center">
          <LoadingSpinner tone="accent" />
        </span>
      </span>,
    );
  }

  if (uiStatus === 'done') {
    return withStatusTooltip(
      doneLabel,
      <span
        className={
          layout === 'classic'
            ? 'inline-flex h-4 w-4 items-center justify-center'
            : 'inline-flex h-6 w-6 items-center justify-center'
        }
        aria-label={doneLabel}
        data-testid={withTestIdSuffix('worktree-row-done', testIdSuffix)}
      >
        <StatusGlyph state={merged ? 'merged' : 'done'} />
      </span>,
    );
  }

  if (uiStatus === 'idle') {
    return (
      <span
        className={
          layout === 'classic' ? 'inline-flex h-3 w-3' : 'inline-flex h-6 w-6'
        }
        aria-hidden="true"
        data-testid={withTestIdSuffix(
          'worktree-idle-status-placeholder',
          testIdSuffix,
        )}
      />
    );
  }

  if (uiStatus === 'planning') {
    return withStatusTooltip(
      planningLabel,
      <span
        className={
          layout === 'classic'
            ? 'inline-flex h-4 w-4 items-center justify-center fg-warning'
            : 'inline-flex h-6 w-6 items-center justify-center fg-warning'
        }
        aria-label={planningLabel}
        data-testid={withTestIdSuffix(
          'worktree-row-planning-approval',
          testIdSuffix,
        )}
      >
        <PlanMapIcon size="sm" aria-hidden="true" />
      </span>,
    );
  }

  if (uiStatus === 'working') {
    return withStatusTooltip(
      'Working',
      <span
        className={
          layout === 'classic'
            ? 'inline-flex h-4 w-4 items-center justify-center'
            : 'inline-flex h-6 w-6 items-center justify-center'
        }
        aria-label="Working"
        data-testid={withTestIdSuffix(
          'worktree-row-working-pipeline',
          testIdSuffix,
        )}
      >
        <StatusGlyph state="running" spinnerSize={12} />
      </span>,
    );
  }

  return withStatusTooltip(
    'Unread',
    <span
      aria-label="Unread"
      className={
        layout === 'classic'
          ? 'inline-flex'
          : 'inline-flex h-6 w-6 items-center justify-center'
      }
    >
      <Dot tone="unread" />
    </span>,
  );
}

const WAITING_DECISION_LABEL = 'Decision waiting';

interface OperationalStatusDotProps {
  label: string;
  tone: DotTone;
  testId?: string;
  host?: RowStatusBadgeHostHandlers;
  describedBy?: string;
}

function OperationalStatusDot({
  label,
  tone,
  testId,
  host,
  describedBy,
}: OperationalStatusDotProps): JSX.Element {
  return (
    <RowStatusBadge
      label={label}
      className="inline-flex h-6 w-6 items-center justify-center rounded-md"
      testId={testId}
      host={host}
      describedBy={describedBy}
    >
      <Dot tone={tone} />
    </RowStatusBadge>
  );
}

function OperationalStatusLoader({
  label,
  children,
}: {
  label: string;
  children?: ReactNode;
}): JSX.Element {
  return withStatusTooltip(
    label,
    <span
      className="inline-flex h-6 w-6 items-center justify-center fg-accent"
      aria-label={label}
    >
      <span className="inline-flex h-4 w-4 items-center justify-center">
        {children ?? <LoadingSpinner />}
      </span>
    </span>,
  );
}

interface WatcherStatusIndicatorProps {
  testIdSuffix?: string;
  host?: RowStatusBadgeHostHandlers;
  describedBy?: string;
}

function WatcherStatusIndicator({
  testIdSuffix,
  host,
  describedBy,
}: WatcherStatusIndicatorProps): JSX.Element {
  return (
    <RowStatusBadge
      label="Chats with watchers"
      className="inline-flex h-6 w-6 items-center justify-center rounded-md fg-blue"
      testId={withTestIdSuffix('worktree-row-watchers', testIdSuffix)}
      host={host}
      describedBy={describedBy}
    >
      <AppAdvisorWatcherIcon size="sm" />
    </RowStatusBadge>
  );
}

function PrBadgeContent({
  label,
  testIdSuffix,
}: {
  label: string;
  testIdSuffix?: string;
}): JSX.Element {
  return (
    <span
      className="fg-tertiary"
      data-testid={withTestIdSuffix('worktree-row-pr-label', testIdSuffix)}
    >
      {label}
    </span>
  );
}

function ClassicMergeQueueIndicator({
  status,
  testIdSuffix,
}: {
  status: WorktreeRowPrStatus;
  testIdSuffix?: string;
}): JSX.Element {
  return (
    <span
      className="inline-flex h-3 w-3 shrink-0 items-center justify-center"
      role="img"
      aria-label={mergeQueueAriaLabel(status)}
      data-testid={withTestIdSuffix(
        'worktree-row-pr-merge-queue',
        testIdSuffix,
      )}
    >
      <GitMergeQueueIcon size="sm" />
    </span>
  );
}

function ClassicReviewApprovalIndicator({
  isMergeReady,
  hasUnresolvedComments,
  plain = false,
  testIdSuffix,
}: {
  isMergeReady: boolean;
  hasUnresolvedComments: boolean;
  plain?: boolean;
  testIdSuffix?: string;
}): JSX.Element {
  const colorClass = plain
    ? ''
    : !isMergeReady
      ? 'fg-secondary'
      : hasUnresolvedComments
        ? 'fg-warning'
        : 'fg-success';
  const label = !isMergeReady
    ? 'Has PR approval but is not ready to merge'
    : hasUnresolvedComments
      ? 'Approved and ready to merge, with unresolved comments'
      : 'Approved and ready to merge';
  return (
    <span
      className={`inline-flex h-3 w-3 shrink-0 items-center justify-center ${colorClass}`}
      role="img"
      aria-label={label}
      data-testid={withTestIdSuffix('worktree-row-pr-approved', testIdSuffix)}
    >
      <AppCatalogCheckIcon size="xs" aria-hidden="true" />
    </span>
  );
}

function truncateText(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).trimEnd()}…` : trimmed;
}

function ciStatusLabel(status: WorktreePrBadgeCheckStatus | undefined): string {
  switch (status) {
    case 'passing':
      return 'Passing';
    case 'failing':
      return 'Failing';
    case 'pending':
      return 'Running';
    case 'neutral':
      return 'Neutral';
    default:
      return 'No checks';
  }
}

function reviewStatusLabel(
  status: WorktreeRowPrStatus['reviewStatus'],
): string {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'changes_requested':
      return 'Changes requested';
    case 'pending':
      return 'Review pending';
    default:
      return 'No reviews';
  }
}

export function PrBadgeTooltipContent({
  pr,
  textScale = 'default',
}: {
  pr: WorktreeRowPrStatus;
  textScale?: 'default' | 'sidebar';
}): JSX.Element {
  const title = pr.title ? truncateText(pr.title, 50) : undefined;
  const description = pr.description
    ? truncateText(pr.description.replace(/\s+/g, ' '), 100)
    : undefined;
  const unresolved = pr.unresolvedCommentCount ?? 0;
  const readyToMerge = pr.isMergeReady === true;
  const readyToMergeColorClass = !readyToMerge
    ? ''
    : unresolved > 0
      ? 'fg-warning'
      : 'fg-success';
  const mergeQueuePhase = isPrStatusInMergeQueue(pr)
    ? mergeQueuePhaseLabel(pr.mergeQueuePhase)
    : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      {title && (
        <div
          className={`${textScale === 'sidebar' ? 'font-normal' : 'font-medium'} fg-primary`}
        >
          {title}
        </div>
      )}
      {description && (
        <div
          className={`${textScale === 'sidebar' ? 'text-xs' : 'text-2xs'} leading-snug fg-secondary`}
        >
          {description}
        </div>
      )}
      <div
        className={`flex flex-col gap-0.5 ${textScale === 'sidebar' ? 'text-xs' : 'text-2xs'} fg-secondary`}
      >
        <div className="grid grid-cols-2 gap-x-3">
          <div>
            <span className="fg-primary/70">CI checks:</span>{' '}
            {ciStatusLabel(pr.ciStatus)}
          </div>
          <div>
            <span className="fg-primary/70">Ready to merge:</span>{' '}
            <span className={readyToMergeColorClass}>
              {readyToMerge ? 'Yes' : 'No'}
            </span>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-x-3">
          <div>
            <span className="fg-primary/70">Review:</span>{' '}
            {reviewStatusLabel(pr.reviewStatus)}
          </div>
          {unresolved > 0 && (
            <div>
              <span className="fg-primary/70">Unresolved comments:</span>{' '}
              {unresolved}
            </div>
          )}
        </div>
        {pr.hasConflicts && (
          <div className="fg-warning">Has merge conflicts</div>
        )}
        {isPrStatusInMergeQueue(pr) && (
          <div data-testid="pr-tooltip-merge-queue">
            {mergeQueueTooltipLabel(pr)}
          </div>
        )}
        {mergeQueuePhase && (
          <div data-testid="pr-tooltip-merge-queue-phase">
            <span className="fg-primary/70">Queue:</span>{' '}
            <span className={mergeQueuePhase.colorClass}>
              {mergeQueuePhase.label}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function pipelineStatusAriaLabel(status: WorktreePipelineStatus): string {
  if (status === 'running') return 'Workflow running';
  if (status === 'unseen-failure') return 'Workflow failed';
  if (status === 'unseen') return 'Workflow completed';
  return 'Workflow paused';
}

function pipelineGlyphColorClass(status: WorktreePipelineStatus): string {
  if (status === 'paused') return SIDEBAR_INDICATOR_COLORS.warning;
  if (status === 'unseen') return SIDEBAR_INDICATOR_COLORS.success;
  if (status === 'unseen-failure') return SIDEBAR_INDICATOR_COLORS.destructive;
  return 'fg-secondary';
}

function terminalStatusAriaLabel(status: WorktreeTerminalStatus): string {
  if (status === 'running') return 'Terminal running';
  if (status === 'unseen-failure') return 'Terminal failed';
  return 'Terminal completed';
}

function terminalStatusColorClass(status: WorktreeTerminalStatus): string {
  if (status === 'running') return 'fg-secondary';
  if (status === 'unseen-failure') {
    return OPERATIONAL_STATUS_COLORS.failed.foreground;
  }
  return OPERATIONAL_STATUS_COLORS.unread.foreground;
}

function scriptStatusAriaLabel(): string {
  return 'Scripts running';
}

function hookStatusAriaLabel(): string {
  return 'Hooks running';
}

function splitStatusAriaLabel(status: WorktreeSplitStatus): string {
  if (status === 'active') return 'Split PR in progress';
  if (status === 'review') return 'Split PR awaiting plan approval';
  return 'Split PR complete';
}

function splitStatusHeaderLabel(status: WorktreeSplitStatus): string {
  if (status === 'active') return 'in progress';
  if (status === 'review') return 'in review';
  return 'complete';
}

function splitStatusDotTone(status: WorktreeSplitStatus): DotTone {
  return status === 'review' ? 'attention' : 'unread';
}

function splitStatusColorClass(status: WorktreeSplitStatus): string {
  if (status === 'active') return 'fg-secondary';
  if (status === 'review') return 'fg-warning';
  return OPERATIONAL_STATUS_COLORS.unread.foreground;
}

function mergeQueueAriaLabel(status: WorktreeRowPrStatus): string {
  return status.mergeQueuePosition === undefined
    ? 'In merge queue'
    : `In merge queue, position ${status.mergeQueuePosition}`;
}

function mergeQueueTooltipLabel(status: WorktreeRowPrStatus): string {
  return status.mergeQueuePosition === undefined
    ? 'In merge queue'
    : `In merge queue (#${status.mergeQueuePosition})`;
}

function focusedPrStatusColor(status: WorktreeRowPrStatus): WorktreePrLinkTone {
  return status.checkStatus === 'failing' || status.hasConflicts === true
    ? 'fg-destructive'
    : '';
}

function mergeQueuePhaseLabel(
  phase: WorktreeRowMergeQueuePhase | undefined,
): { label: string; colorClass: string } | undefined {
  switch (phase) {
    case 'queued':
      return { label: 'Waiting in queue', colorClass: '' };
    case 'awaiting_checks':
      return { label: 'Awaiting queue checks', colorClass: '' };
    case 'mergeable':
      return { label: 'Queue checks passed', colorClass: '' };
    case 'locked':
      return { label: 'Locked for merge', colorClass: '' };
    case 'unmergeable':
      return { label: "Can't merge from queue", colorClass: 'fg-warning' };
    default:
      return undefined;
  }
}

function focusedMergeQueueAriaLabel(status: WorktreeRowPrStatus): string {
  const phase = mergeQueuePhaseLabel(status.mergeQueuePhase);
  const queue = mergeQueueAriaLabel(status);
  return phase ? `${queue}. ${phase.label}` : queue;
}

function previewMergeQueueDetail(
  status: WorktreeRowPrStatus,
): string | undefined {
  if (!isPrStatusInMergeQueue(status)) return undefined;
  const phase = mergeQueuePhaseLabel(status.mergeQueuePhase);
  const queue = mergeQueueTooltipLabel(status);
  return phase ? `${queue} · ${phase.label}` : queue;
}

function previewPrDetail(
  pr: WorktreeRowPrStatus,
  row: WorktreeRowProps,
): string | undefined {
  if (pr.state === 'merged') return 'Merged';
  if (pr.state === 'closed')
    return row.runtimeState === 'done' || row.uiStatus === 'done'
      ? `Closed · ${row.doneLabel ?? 'Done'}`
      : 'Closed';
  const details: string[] = [];
  if (row.isCreatingPr) details.push('Creating pull request');
  if (row.prMergingSlot != null) details.push('Merging pull request');
  if (pr.state === 'open') {
    const checks = pr.ciStatus ?? pr.checkStatus;
    if (pr.hasConflicts) details.push('Merge conflicts');
    else if (isPrStatusInMergeQueue(pr)) {
      const queue = previewMergeQueueDetail(pr);
      if (queue) details.push(queue);
    } else {
      if (checks === 'pending') details.push('Checks running');
      if (checks === 'failing') details.push('Checks failing');
      if (
        checks === 'passing' &&
        !pr.isMergeReady &&
        pr.reviewStatus !== 'approved'
      )
        details.push('Checks passing');
      if (pr.reviewStatus === 'changes_requested')
        details.push('Changes requested');
      else {
        if (pr.reviewStatus === 'approved') details.push('Approved');
        if (pr.isMergeReady) details.push('Ready to merge');
      }
    }
    const comments = pr.unresolvedCommentCount ?? 0;
    if (comments > 0)
      details.push(
        `${comments} unresolved ${comments === 1 ? 'comment' : 'comments'}`,
      );
  }
  if (row.runtimeState === 'done' || row.uiStatus === 'done')
    details.push(row.doneLabel ?? 'Done');
  return details.length ? details.join(' · ') : undefined;
}

function classicPrStatusColor(status: WorktreeRowPrStatus): WorktreePrLinkTone {
  if (status.hasConflicts !== true && isPrStatusInMergeQueue(status)) {
    return 'fg-warning';
  }
  if (status.checkStatus === 'passing') return 'fg-success';
  if (status.checkStatus === 'failing') return 'fg-destructive';
  if (status.checkStatus === 'pending') return 'fg-warning';
  return 'fg-secondary';
}

export function WorktreePrMetadata({
  status,
  textScale = 'default',
  focused = false,
  testIdSuffix,
}: {
  status: WorktreeRowPrStatus;
  textScale?: 'default' | 'sidebar';
  focused?: boolean;
  testIdSuffix?: string;
}): JSX.Element {
  const label = status.label ?? 'PR';
  const tone = focused
    ? focusedPrStatusColor(status)
    : classicPrStatusColor(status);
  const showMergeQueue =
    status.hasConflicts !== true && isPrStatusInMergeQueue(status);
  const showApproval =
    status.reviewStatus === 'approved' &&
    status.state === 'open' &&
    !showMergeQueue;
  const content = (
    <>
      <span
        data-testid={withTestIdSuffix('worktree-row-pr-label', testIdSuffix)}
      >
        {label}
      </span>
      {showMergeQueue && (
        <ClassicMergeQueueIndicator
          status={status}
          testIdSuffix={testIdSuffix}
        />
      )}
      {showApproval && (
        <ClassicReviewApprovalIndicator
          testIdSuffix={testIdSuffix}
          plain={focused}
          isMergeReady={status.isMergeReady === true}
          hasUnresolvedComments={(status.unresolvedCommentCount ?? 0) > 0}
        />
      )}
    </>
  );
  return (
    <HoverCard
      surfaceClassName="min-w-65 max-w-85"
      surfacePadding="card"
      preferRightPlacement
      content={<PrBadgeTooltipContent pr={status} textScale={textScale} />}
    >
      {status.url ? (
        <TextLink
          href={status.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
          variant="worktree-pr-metadata"
          tone={tone}
          data-testid={withTestIdSuffix('worktree-row-pr-badge', testIdSuffix)}
        >
          {content}
        </TextLink>
      ) : (
        <span
          className={`inline-flex h-4 items-center gap-1 whitespace-nowrap align-bottom font-normal leading-4 ${tone}`}
          data-testid={withTestIdSuffix('worktree-row-pr-badge', testIdSuffix)}
        >
          {content}
        </span>
      )}
    </HoverCard>
  );
}

function prStatusAriaLabel(status: WorktreeRowPrStatus): string {
  const prLabel = status.label ?? 'Pull request';
  if (status.hasConflicts === true) return `${prLabel}, has merge conflicts`;
  if (isPrStatusInMergeQueue(status)) return mergeQueueAriaLabel(status);
  if (status.state === 'merged') return `${prLabel}, merged`;
  if (status.reviewStatus !== 'approved') return prLabel;

  if (status.isMergeReady !== true) {
    return 'Has PR approval but is not ready to merge';
  }

  return (status.unresolvedCommentCount ?? 0) > 0
    ? 'Approved and ready to merge, with unresolved comments'
    : 'Approved and ready to merge';
}

const GROUPED_COUNT_FORMAT = new Intl.NumberFormat('en-US');

export interface DiffStatsBadgeProps {
  stats: WorktreeRowDiffStats;
  variant?: 'default' | 'condensed';
  tone?: 'semantic' | 'plain';
  exactTitle?: boolean;
}

export function DiffStatsBadge({
  stats,
  variant = 'default',
  tone = 'semantic',
  exactTitle: showExactTitle = true,
}: DiffStatsBadgeProps): JSX.Element {
  const plain = tone === 'plain';
  const hasInsertions = stats.insertions > 0;
  const hasDeletions = stats.deletions > 0;
  const condensed = variant === 'condensed';
  const insertionsLabel = condensed
    ? formatCondensedCount(stats.insertions)
    : String(stats.insertions);
  const deletionsLabel = condensed
    ? formatCondensedCount(stats.deletions)
    : String(stats.deletions);

  const abbreviated =
    (hasInsertions && insertionsLabel !== String(stats.insertions)) ||
    (hasDeletions && deletionsLabel !== String(stats.deletions));
  let exactTitle: string | undefined;
  if (abbreviated && showExactTitle) {
    const parts: string[] = [];
    if (hasInsertions) {
      parts.push(`+${GROUPED_COUNT_FORMAT.format(stats.insertions)}`);
    }
    if (hasDeletions) {
      parts.push(`-${GROUPED_COUNT_FORMAT.format(stats.deletions)}`);
    }
    exactTitle = parts.join(' ');
  }

  return (
    <span
      data-testid="diff-stats-badge"
      title={exactTitle}
      className="inline-flex items-center gap-1 whitespace-nowrap text-2xs font-normal leading-4 tabular-nums"
    >
      {hasInsertions && (
        <span className={plain ? undefined : 'fg-success'}>
          +{insertionsLabel}
        </span>
      )}
      {hasDeletions && (
        <span className={plain ? undefined : 'fg-destructive'}>
          -{deletionsLabel}
        </span>
      )}
      {!hasInsertions && !hasDeletions && (
        <span className="fg-secondary">0</span>
      )}
    </span>
  );
}

export function worktreeRowActionButtonClass(hoverRevealed: boolean): string {
  return hoverRevealed
    ? 'focus-ring inline-flex shrink-0 items-center justify-center rounded-md p-1.5 fg-secondary opacity-0 transition-opacity hover:fg-primary focus:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:opacity-100'
    : 'focus-ring inline-flex shrink-0 items-center justify-center rounded-md p-1.5 fg-secondary transition-opacity hover:fg-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11';
}

export interface WorktreeRowActionChipProps {
  menuOpen?: boolean;
  marksRowWhileOpen?: boolean;
  alwaysVisible?: boolean;
  testIdSuffix?: string;
  children: ReactNode;
}

type WorktreeRowEndBadges = 'none' | 'creator' | 'auto-delete' | 'both';

const WorktreeRowChipBesideBadge = createContext<WorktreeRowEndBadges>('none');

const CHIP_INSET_BESIDE_BADGES: Readonly<Record<WorktreeRowEndBadges, string>> =
  {
    none: 'right-0.5 group-data-[worktree-single-line=true]:right-1',
    creator:
      'right-7.5 pointer-fine:group-data-[worktree-single-line=true]:right-8 pointer-coarse:group-data-[worktree-single-line=true]:right-8',
    'auto-delete':
      'right-7.5 pointer-fine:group-data-[worktree-single-line=true]:right-8 pointer-coarse:right-11.5 pointer-coarse:group-data-[worktree-single-line=true]:right-12',
    both: 'right-14.5 pointer-fine:group-data-[worktree-single-line=true]:right-15 pointer-coarse:right-18.5 pointer-coarse:group-data-[worktree-single-line=true]:right-19',
  };

const COARSE_END_RESERVE: Readonly<
  Record<'chip' | 'none', Readonly<Record<WorktreeRowEndBadges, string>>>
> = {
  chip: {
    none: 'pointer-coarse:pr-12',
    creator: 'pointer-coarse:pr-19',
    'auto-delete': 'pointer-coarse:pr-23',
    both: 'pointer-coarse:pr-30',
  },
  none: {
    none: '',
    creator: 'pointer-coarse:pr-8',
    'auto-delete': 'pointer-coarse:pr-10',
    both: 'pointer-coarse:pr-17',
  },
};

export function WorktreeRowActionChip({
  menuOpen = false,
  marksRowWhileOpen = false,
  alwaysVisible = false,
  testIdSuffix,
  children,
}: WorktreeRowActionChipProps): JSX.Element {
  const endBadges = useContext(WorktreeRowChipBesideBadge);
  return (
    <div
      data-testid={withTestIdSuffix('worktree-row-action-chip', testIdSuffix)}
      data-row-menu-open={menuOpen && marksRowWhileOpen ? 'true' : undefined}
      data-row-menu-active={menuOpen ? 'true' : undefined}
      data-always-visible={alwaysVisible || undefined}
      className={`absolute top-[calc(50%-0.5625rem)] flex -translate-y-1/2 items-center justify-end group-data-[worktree-single-line=true]:top-1/2 pointer-coarse:top-1/2 ${
        CHIP_INSET_BESIDE_BADGES[endBadges]
      } ${menuOpen ? 'opacity-0' : ''}`}
    >
      {children}
    </div>
  );
}

function withStatusTooltip(
  label: string | undefined,
  badge: JSX.Element,
): JSX.Element {
  if (!label) return badge;
  return (
    <HoverCard
      surfaceClassName="w-max"
      surfacePadding="relaxed"
      content={<div className="text-xs fg-primary">{label}</div>}
    >
      {badge}
    </HoverCard>
  );
}

type FocusedPrKind =
  | 'merged'
  | 'closed'
  | 'draft'
  | 'conflicts'
  | 'queue'
  | 'passing'
  | 'open';

function FocusedPrBadge({
  kind,
  pr,
  lastActivityAt,
  testIdSuffix,
}: {
  readonly kind: FocusedPrKind;
  readonly pr: WorktreeRowPrStatus;
  readonly lastActivityAt: string | number | undefined;
  readonly testIdSuffix: string | undefined;
}): JSX.Element {
  const now = useMinuteClock();
  const checks = pr.ciStatus ?? pr.checkStatus;
  const badge: {
    label: string;
    ink: string;
    testId: string;
    glyph: JSX.Element;
  } =
    kind === 'merged'
      ? {
          label:
            lastActivityAt === undefined
              ? 'Merged'
              : `Merged ${formatRelativeTime(lastActivityAt, now)}`,
          ink: 'fg-special',
          testId: 'worktree-row-merged',
          glyph: <GitMergeIcon size={TRAILING_PR_GLYPH_SIZE} />,
        }
      : kind === 'closed'
        ? {
            label: 'PR closed',
            ink: 'fg-destructive',
            testId: 'worktree-row-closed',
            glyph: <GitPullRequestClosedIcon size={TRAILING_PR_GLYPH_SIZE} />,
          }
        : kind === 'draft'
          ? {
              label: 'PR draft',
              ink: 'fg-quaternary',
              testId: 'worktree-row-draft',
              glyph: <GitDraftIcon size={TRAILING_PR_GLYPH_SIZE} />,
            }
          : kind === 'conflicts'
            ? {
                label: 'PR has merge conflicts',
                ink: 'fg-destructive',
                testId: 'worktree-row-conflicts',
                glyph: <GitMergeConflictIcon size={TRAILING_PR_GLYPH_SIZE} />,
              }
            : kind === 'queue'
              ? {
                  label: `PR ${lowerFirst(focusedMergeQueueAriaLabel(pr))}`,
                  ink: 'fg-warning',
                  testId: 'worktree-row-merge-queue',
                  glyph: <GitMergeQueueIcon size={TRAILING_PR_GLYPH_SIZE} />,
                }
              : kind === 'passing'
                ? {
                    label:
                      checks === 'passing'
                        ? 'PR checks passing'
                        : pr.reviewStatus === 'approved'
                          ? 'PR approved'
                          : 'PR ready to merge',
                    ink: 'fg-success',
                    testId: 'worktree-row-checks-passing',
                    glyph: <CircleCheckIcon size={TRAILING_PR_CHECK_SIZE} />,
                  }
                : {
                    label:
                      pr.reviewStatus === 'changes_requested'
                        ? 'PR open, changes requested'
                        : checks === 'failing'
                          ? 'PR open, checks failing'
                          : 'PR open',
                    ink:
                      checks === 'failing' ||
                      pr.reviewStatus === 'changes_requested'
                        ? 'fg-destructive'
                        : 'fg-quaternary',
                    testId: 'worktree-row-open-pr',
                    glyph: <GitPullRequestIcon size={TRAILING_PR_GLYPH_SIZE} />,
                  };
  return (
    <span
      className={`${TRAILING_GLYPH_SLOT_CLASS} ${badge.ink}`}
      role="img"
      aria-label={badge.label}
      data-testid={withTestIdSuffix(badge.testId, testIdSuffix)}
    >
      {badge.glyph}
    </span>
  );
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

interface RowStatusBadgeHostHandlers {
  onMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
  onFocus?: (event: FocusEvent<HTMLSpanElement>) => void;
  onBlur?: (event: FocusEvent<HTMLSpanElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  onClick?: (event: MouseEvent<HTMLSpanElement>) => void;
}

type RowStatusBadgeData = Readonly<
  Record<`data-${string}`, string | number | undefined>
>;

interface RowStatusBadgeProps {
  label: string;
  className: string;
  testId?: string;
  data?: RowStatusBadgeData;
  host?: RowStatusBadgeHostHandlers;
  describedBy?: string;
  disclosure?: { readonly expanded: boolean; readonly listId?: string };
  tooltipFocusable?: boolean;
  tooltip?: ReactNode;
  children: ReactNode;
}

function RowStatusBadge({
  label,
  className,
  testId,
  data,
  host,
  describedBy,
  disclosure,
  tooltipFocusable = true,
  tooltip,
  children,
}: RowStatusBadgeProps): JSX.Element {
  const hostOwnsSurface = host?.onMouseEnter !== undefined;
  const badge = (
    <span
      className={`focus-ring outline-none ${className}`}
      role={disclosure ? 'button' : 'img'}
      aria-label={label}
      aria-describedby={describedBy}
      aria-expanded={disclosure?.expanded}
      aria-controls={disclosure?.expanded ? disclosure.listId : undefined}
      tabIndex={
        disclosure !== undefined || hostOwnsSurface || tooltipFocusable
          ? 0
          : undefined
      }
      onMouseDown={
        disclosure ? (event): void => event.preventDefault() : undefined
      }
      {...host}
      data-testid={testId}
      {...data}
    >
      {children}
    </span>
  );
  if (hostOwnsSurface) return badge;
  if (tooltip === undefined) return withStatusTooltip(label, badge);
  return (
    <HoverCard
      content={tooltip}
      surfaceClassName="min-w-40 max-w-65"
      surfacePadding="card"
    >
      {badge}
    </HoverCard>
  );
}

function withPopoverId(slot: ReactNode, id: string): ReactNode {
  return isValidElement<{ id?: string }>(slot)
    ? cloneElement(slot, { id })
    : slot;
}

function SplitStatusTooltip({
  status,
  message,
  textScale,
}: {
  status: WorktreeSplitStatus;
  message?: string;
  textScale: 'default' | 'sidebar';
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <div
        className={`${textScale === 'sidebar' ? 'text-xs font-normal' : 'text-3xs font-semibold'} fg-secondary`}
      >
        Split PR {splitStatusHeaderLabel(status)}
      </div>
      {message && (
        <div className="flex items-center gap-1.5 text-xs">
          <Dot tone={splitStatusDotTone(status)} />
          <span className="fg-primary">{message}</span>
        </div>
      )}
    </div>
  );
}

const GRAPH_TOOLTIP = (
  <div className="text-xs fg-primary">Updating project graph…</div>
);

export function buildDepthBadgeAriaLabel(badge: WorktreeRowDepthBadge): string {
  return `Depth ${badge.depth} under top-most parent ${badge.topMost.branchName}`;
}

export function DepthBadgeTooltipContent({
  badge,
  textScale = 'default',
}: {
  badge: WorktreeRowDepthBadge;
  textScale?: 'default' | 'sidebar';
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p
        className={`${textScale === 'sidebar' ? 'font-normal' : 'font-semibold'} fg-primary`}
      >
        Depth {badge.depth} under the top-most parent
      </p>
      <p className="fg-secondary">
        {`Top-most parent: ${badge.topMost.branchName} (${badge.topMost.animalName})`}
      </p>
      {badge.directParent && (
        <p className="fg-secondary">
          {`Direct parent: ${badge.directParent.branchName} (${badge.directParent.animalName})`}
        </p>
      )}
    </div>
  );
}

function DepthBadgeTrigger({
  badge,
  value,
  textScale,
  testId,
}: {
  badge: WorktreeRowDepthBadge;
  value: number;
  textScale: 'default' | 'sidebar';
  testId: string;
}): JSX.Element {
  return (
    <HoverCard
      content={<DepthBadgeTooltipContent badge={badge} textScale={textScale} />}
    >
      <span
        data-testid={testId}
        data-depth={badge.depth}
        role="img"
        tabIndex={0}
        aria-label={buildDepthBadgeAriaLabel(badge)}
        className="focus-ring -mx-2.25 inline-flex h-4 min-w-6 items-center justify-center rounded-sm px-2.25 outline-none"
      >
        {value}
      </span>
    </HoverCard>
  );
}

function WorktreeRowImpl(
  {
    branchLabel,
    branchName,
    hoverPreview,
    worktreeId,
    testIdSuffix,
    uiStatus,
    statusModel = 'classic',
    selected = false,
    multiSelect,
    isStreaming = false,
    held = false,
    backgroundTasks = 0,
    isRunningRun = false,
    isDiscovering: isDiscoveringProp = false,
    pipelineStatus,
    terminalStatus: terminalStatusProp,
    scriptStatus: scriptStatusProp,
    hookStatus: hookStatusProp,
    graphBuildStatus: graphBuildStatusProp,
    splitStatus: splitStatusProp,
    splitStatusMessage,
    awaitingApproval = false,
    hasPendingQuestion = false,
    hasWaitingDecision = false,
    hasPendingToolApproval = false,
    hasUnread = false,
    hasIdleWatcherChats: hasIdleWatcherChatsProp = false,
    hasScheduledMessages: hasScheduledMessagesProp = false,
    healthIssue,
    hasMismatch = false,
    setupPhase: setupPhaseProp,
    creationFailure,
    queuedRemoval,
    lastKnownPrStatus,
    sharedWithTeammates = false,
    pinnedToTop = false,
    autoDelete,
    onAutoDeleteActivate,
    autoDeleteReadOnly = false,
    lastActivityAt,
    isCreatingPr = false,
    prCreatingSlot,
    prMergingSlot,
    diffStats,
    diffStatsStyle = 'short',
    runtimeState,
    doneLabel = 'Done',
    textScale = 'default',
    compact = false,
    nested = false,
    nestedChildDepth,
    isDragging = false,
    dragCursor = false,
    nonSortableInteraction = false,
    isTearingDownVisual = false,
    unavailable = false,
    onClick,
    onIntent,
    onContextMenu,
    onDragPointerDown,
    dragHandleSlot,
    actionChipSlot,
    actionChipButtonCount = 2,
    archiveAfterPin = false,
    actionChipAlwaysVisible = false,
    pipelinePopoverSlot,
    pipelinePopoverListId,
    terminalPopoverSlot,
    scriptPopoverSlot,
    hookPopoverSlot,
    approvalPopoverSlot,
    unreadPopoverSlot,
    toolApprovalPopoverSlot,
    watcherPopoverSlot,
    scheduledMessagesPopoverSlot,
    depthBadge,
    worktreeIdSlot,
    runStatusSlot,
    statusSlot,
    trailingIconSlot,
    creatorSlot,
    onWarningClick,
    onPipelineIconMouseEnter,
    onPipelineIconMouseLeave,
    onPipelineIconFocus,
    onPipelineIconBlur,
    onPipelineIconClick,
    onPipelineIconKeyDown,
    onTerminalIconMouseEnter,
    onTerminalIconMouseLeave,
    onTerminalIconFocus,
    onTerminalIconBlur,
    onTerminalIconKeyDown,
    onScriptIconMouseEnter,
    onScriptIconMouseLeave,
    onScriptIconFocus,
    onScriptIconBlur,
    onScriptIconKeyDown,
    onHookIconMouseEnter,
    onHookIconMouseLeave,
    onHookIconFocus,
    onHookIconBlur,
    onHookIconKeyDown,
    onApprovalIconMouseEnter,
    onApprovalIconMouseLeave,
    onApprovalIconFocus,
    onApprovalIconBlur,
    onApprovalIconKeyDown,
    onToolApprovalIconMouseEnter,
    onToolApprovalIconMouseLeave,
    onToolApprovalIconFocus,
    onToolApprovalIconBlur,
    onToolApprovalIconKeyDown,
    onUnreadIconMouseEnter,
    onUnreadIconMouseLeave,
    onUnreadIconFocus,
    onUnreadIconBlur,
    onUnreadIconKeyDown,
    onWatcherIconMouseEnter,
    onWatcherIconMouseLeave,
    onWatcherIconFocus,
    onWatcherIconBlur,
    onWatcherIconKeyDown,
    onScheduledMessagesIconMouseEnter,
    onScheduledMessagesIconMouseLeave,
    onScheduledMessagesIconFocus,
    onScheduledMessagesIconBlur,
    onScheduledMessagesIconKeyDown,
    dataWorktreeId,
    dataWorktreeName,
    dataProjectId,
    dataBranch,
    dataTestId,
    style,
    touchTarget = false,
  }: WorktreeRowProps,
  ref: ForwardedRef<HTMLDivElement>,
): JSX.Element {
  const dragCursorContext = useContext(WorktreeRowDragCursorContext);
  const showsDragCursor = dragCursor || dragCursorContext.enabled;
  const rowIsDragging = isDragging || dragCursorContext.isDragging;
  const intentHandlers = onIntent
    ? {
        onPointerEnter: (): void => onIntent('start', 'pointer'),
        onPointerLeave: (): void => onIntent('end', 'pointer'),
        onFocus: (event: FocusEvent<HTMLDivElement>): void => {
          if (event.target === event.currentTarget) onIntent('start', 'focus');
        },
        onBlur: (event: FocusEvent<HTMLDivElement>): void => {
          if (event.target === event.currentTarget) onIntent('end', 'focus');
        },
      }
    : undefined;
  const [isRightStatusFocused, setIsRightStatusFocused] = useState(false);
  const isDone = runtimeState === 'done';
  const isClassicSidebar = textScale === 'sidebar';
  const multiSelected = multiSelect?.selected === true;
  const highlightClassName = rowHighlightClassName(selected, multiSelected);
  const focusedStatus = isClassicSidebar && statusModel === 'focused';
  const isDiscovering = focusedStatus ? false : isDiscoveringProp;
  const terminalStatus = focusedStatus ? undefined : terminalStatusProp;
  const scriptStatus = focusedStatus ? undefined : scriptStatusProp;
  const hookStatus = focusedStatus ? undefined : hookStatusProp;
  const graphBuildStatus = focusedStatus ? undefined : graphBuildStatusProp;
  const splitStatus =
    focusedStatus && splitStatusProp === 'done' ? undefined : splitStatusProp;
  const hasIdleWatcherChats = focusedStatus ? false : hasIdleWatcherChatsProp;
  const hasScheduledMessages = focusedStatus ? false : hasScheduledMessagesProp;
  const setupPhase = presentedSetupPhase(setupPhaseProp, healthIssue);
  const isCreating = setupPhase === 'creating';
  const isRunningSetup = isSetupLifecyclePhase(setupPhase) || isCreating;
  const setupLabel = isCreating ? 'Creating task' : 'Running setup';
  const isArchiving = setupPhase === 'running-archive';
  const isTearingDown = setupPhase === 'running-teardown' || isArchiving;
  const heldShown =
    held &&
    !isDone &&
    !isTearingDown &&
    !isStreaming &&
    !hasPendingQuestion &&
    !hasPendingToolApproval &&
    !hasWaitingDecision &&
    !awaitingApproval;
  const queuedRemovalLabel =
    queuedRemoval === undefined || isTearingDown || isRunningSetup
      ? null
      : queuedRemoval === 'archive'
        ? 'Queued for archiving'
        : 'Queued for deletion';
  const hasLineChanges =
    diffStats !== undefined &&
    (diffStats.insertions > 0 || diffStats.deletions > 0);
  const showHealthWarning =
    !isRunningSetup && (hasMismatch || healthIssue?.status === 'broken');
  const actionChipRestingPadding =
    actionChipButtonCount <= 1
      ? 'pr-8'
      : actionChipButtonCount === 2
        ? 'pr-15'
        : actionChipButtonCount === 3
          ? 'pr-22'
          : 'pr-29';
  const actionChipHoverPadding =
    actionChipButtonCount <= 1
      ? 'pointer-fine:group-hover:pr-8 pointer-fine:group-focus-within:pr-8'
      : actionChipButtonCount === 2
        ? 'pointer-fine:group-hover:pr-15 pointer-fine:group-focus-within:pr-15'
        : actionChipButtonCount === 3
          ? 'pointer-fine:group-hover:pr-22 pointer-fine:group-focus-within:pr-22'
          : 'pointer-fine:group-hover:pr-29 pointer-fine:group-focus-within:pr-29';
  const showPrBadge = lastKnownPrStatus !== undefined && !isDone;
  const prColorClass = lastKnownPrStatus
    ? prStatusColorClass(lastKnownPrStatus)
    : 'fg-secondary';
  const prLabel =
    lastKnownPrStatus?.label ??
    (lastKnownPrStatus !== undefined ? 'PR' : undefined);
  const prIconKind = lastKnownPrStatus
    ? prStatusIconKind(lastKnownPrStatus)
    : 'pull-request';
  const PrStatusIcon = PR_STATUS_ICONS[prIconKind];
  const isPrApproved = lastKnownPrStatus?.reviewStatus === 'approved';
  const pipelineDisclosureEnabled =
    onPipelineIconMouseEnter !== undefined ||
    onPipelineIconClick !== undefined ||
    onPipelineIconKeyDown !== undefined ||
    pipelinePopoverSlot !== undefined;
  const pipelineDisclosure = pipelineDisclosureEnabled
    ? {
        expanded: Boolean(pipelinePopoverSlot),
        listId: pipelinePopoverListId,
      }
    : undefined;
  const popoverIdBase = useId();
  const popoverId = (kind: string): string => `${popoverIdBase}${kind}`;
  const describedByPopover = (
    slot: ReactNode,
    kind: string,
  ): string | undefined => (isValidElement(slot) ? popoverId(kind) : undefined);
  const popoverSlots = (
    <>
      {pipelinePopoverSlot}
      {withPopoverId(terminalPopoverSlot, popoverId('terminal'))}
      {withPopoverId(scriptPopoverSlot, popoverId('script'))}
      {withPopoverId(hookPopoverSlot, popoverId('hook'))}
      {withPopoverId(approvalPopoverSlot, popoverId('approval'))}
      {withPopoverId(unreadPopoverSlot, popoverId('unread'))}
      {withPopoverId(toolApprovalPopoverSlot, popoverId('tool-approval'))}
      {withPopoverId(watcherPopoverSlot, popoverId('watcher'))}
      {withPopoverId(scheduledMessagesPopoverSlot, popoverId('scheduled'))}
    </>
  );
  const pipelineHost: RowStatusBadgeHostHandlers = {
    onMouseEnter: onPipelineIconMouseEnter,
    onMouseLeave: onPipelineIconMouseLeave,
    onFocus: onPipelineIconFocus,
    onBlur: onPipelineIconBlur,
    onClick: onPipelineIconClick,
    onKeyDown: onPipelineIconKeyDown,
  };
  const terminalBadge = {
    host: {
      onMouseEnter: onTerminalIconMouseEnter,
      onMouseLeave: onTerminalIconMouseLeave,
      onFocus: onTerminalIconFocus,
      onBlur: onTerminalIconBlur,
      onKeyDown: onTerminalIconKeyDown,
    },
    describedBy: describedByPopover(terminalPopoverSlot, 'terminal'),
  };
  const scriptBadge = {
    host: {
      onMouseEnter: onScriptIconMouseEnter,
      onMouseLeave: onScriptIconMouseLeave,
      onFocus: onScriptIconFocus,
      onBlur: onScriptIconBlur,
      onKeyDown: onScriptIconKeyDown,
    },
    describedBy: describedByPopover(scriptPopoverSlot, 'script'),
  };
  const hookBadge = {
    host: {
      onMouseEnter: onHookIconMouseEnter,
      onMouseLeave: onHookIconMouseLeave,
      onFocus: onHookIconFocus,
      onBlur: onHookIconBlur,
      onKeyDown: onHookIconKeyDown,
    },
    describedBy: describedByPopover(hookPopoverSlot, 'hook'),
  };
  const approvalBadge = {
    host: {
      onMouseEnter: onApprovalIconMouseEnter,
      onMouseLeave: onApprovalIconMouseLeave,
      onFocus: onApprovalIconFocus,
      onBlur: onApprovalIconBlur,
      onKeyDown: onApprovalIconKeyDown,
    },
    describedBy: describedByPopover(approvalPopoverSlot, 'approval'),
  };
  const toolApprovalBadge = {
    host: {
      onMouseEnter: onToolApprovalIconMouseEnter,
      onMouseLeave: onToolApprovalIconMouseLeave,
      onFocus: onToolApprovalIconFocus,
      onBlur: onToolApprovalIconBlur,
      onKeyDown: onToolApprovalIconKeyDown,
    },
    describedBy: describedByPopover(toolApprovalPopoverSlot, 'tool-approval'),
  };
  const unreadBadge = {
    host: {
      onMouseEnter: onUnreadIconMouseEnter,
      onMouseLeave: onUnreadIconMouseLeave,
      onFocus: onUnreadIconFocus,
      onBlur: onUnreadIconBlur,
      onKeyDown: onUnreadIconKeyDown,
    },
    describedBy: describedByPopover(unreadPopoverSlot, 'unread'),
  };
  const watcherBadge = {
    host: {
      onMouseEnter: onWatcherIconMouseEnter,
      onMouseLeave: onWatcherIconMouseLeave,
      onFocus: onWatcherIconFocus,
      onBlur: onWatcherIconBlur,
      onKeyDown: onWatcherIconKeyDown,
    },
    describedBy: describedByPopover(watcherPopoverSlot, 'watcher'),
  };
  const scheduledBadge = {
    host: {
      onMouseEnter: onScheduledMessagesIconMouseEnter,
      onMouseLeave: onScheduledMessagesIconMouseLeave,
      onFocus: onScheduledMessagesIconFocus,
      onBlur: onScheduledMessagesIconBlur,
      onKeyDown: onScheduledMessagesIconKeyDown,
    },
    describedBy: describedByPopover(scheduledMessagesPopoverSlot, 'scheduled'),
  };
  const leadingMetadataIndicator = showHealthWarning ? (
    withStatusTooltip(
      healthIssue?.reason ?? 'Worktree issue',
      <Button
        variant="ghost"
        size="2xs"
        iconOnly
        ink="warning"
        touchArea="contained"
        className="-m-0.5"
        onClick={onWarningClick}
        aria-label="Worktree issue - click for details"
      >
        <WarningIcon size="xs" />
      </Button>,
    )
  ) : showPrBadge ? (
    <span
      className={`shrink-0 rounded-sm ${prColorClass}`}
      role="img"
      aria-label={prStatusAriaLabel(lastKnownPrStatus)}
      data-testid={withTestIdSuffix('worktree-row-pr-icon', testIdSuffix)}
      data-pr-icon={prIconKind}
    >
      <PrStatusIcon size={16} />
    </span>
  ) : pipelineStatus ? (
    <RowStatusBadge
      label={pipelineStatusAriaLabel(pipelineStatus)}
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-pipeline-badge', testIdSuffix)}
      host={pipelineHost}
      disclosure={pipelineDisclosure}
    >
      <PipelineIcon size={16} />
    </RowStatusBadge>
  ) : terminalStatus ? (
    <RowStatusBadge
      label={terminalStatusAriaLabel(terminalStatus)}
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-terminal-badge', testIdSuffix)}
      {...terminalBadge}
    >
      <TerminalIcon size={16} />
    </RowStatusBadge>
  ) : scriptStatus ? (
    <RowStatusBadge
      label={scriptStatusAriaLabel()}
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-script-badge', testIdSuffix)}
      {...scriptBadge}
    >
      <RocketLaunchIcon size={16} />
    </RowStatusBadge>
  ) : hookStatus ? (
    <RowStatusBadge
      label={hookStatusAriaLabel()}
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-hook-badge', testIdSuffix)}
      {...hookBadge}
    >
      <HookIcon size={16} />
    </RowStatusBadge>
  ) : splitStatus ? (
    <RowStatusBadge
      label={splitStatusAriaLabel(splitStatus)}
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-split-badge', testIdSuffix)}
      data={{ 'data-split-status': splitStatus }}
      tooltip={
        <SplitStatusTooltip
          status={splitStatus}
          message={splitStatusMessage}
          textScale={textScale}
        />
      }
    >
      <SplitPrIcon size={16} />
    </RowStatusBadge>
  ) : graphBuildStatus === 'building' ? (
    <RowStatusBadge
      label="Updating project graph…"
      className="shrink-0 rounded-sm"
      testId={withTestIdSuffix('worktree-row-graph-badge', testIdSuffix)}
      tooltip={GRAPH_TOOLTIP}
    >
      <GraphIcon size={16} />
    </RowStatusBadge>
  ) : null;

  const prNeedsAttention =
    showPrBadge &&
    (lastKnownPrStatus?.checkStatus === 'failing' ||
      lastKnownPrStatus?.reviewStatus === 'changes_requested' ||
      lastKnownPrStatus?.hasConflicts === true);
  const rightStatusIndicator =
    hasPendingQuestion && !isDone ? (
      <OperationalStatusDot
        label="Question waiting"
        tone="attention"
        testId="worktree-row-question"
        {...unreadBadge}
      />
    ) : hasPendingToolApproval && !isDone ? (
      <OperationalStatusDot
        label="Approval needed"
        tone="attention"
        testId="worktree-row-tool-approval"
        {...toolApprovalBadge}
      />
    ) : hasWaitingDecision && !isDone ? (
      <OperationalStatusDot
        label={WAITING_DECISION_LABEL}
        tone="attention"
        testId={withTestIdSuffix('worktree-row-decision', testIdSuffix)}
      />
    ) : heldShown ? (
      <span
        className="inline-flex h-6 w-6 items-center justify-center"
        data-testid={withTestIdSuffix('worktree-row-held', testIdSuffix)}
      >
        <AgentStateGlyph state="held" />
      </span>
    ) : isStreaming ? (
      <OperationalStatusLoader label="Working">
        <ThinkingSpinner tone="accent" />
      </OperationalStatusLoader>
    ) : isRunningRun ? (
      (runStatusSlot ?? (
        <OperationalStatusLoader label="Running">
          <RunSpinner />
        </OperationalStatusLoader>
      ))
    ) : prMergingSlot !== undefined && showPrBadge ? (
      prMergingSlot
    ) : isCreatingPr ? (
      (prCreatingSlot ?? (
        <OperationalStatusLoader label="Creating pull request" />
      ))
    ) : isRunningSetup || isTearingDown ? (
      <WorktreeRowPrimaryIndicator
        testIdSuffix={testIdSuffix}
        uiStatus={uiStatus}
        setupPhase={setupPhase}
        doneLabel={doneLabel}
        merged={lastKnownPrStatus?.state === 'merged'}
      />
    ) : pipelineStatus === 'running' ? (
      <OperationalStatusLoader
        label={pipelineStatusAriaLabel(pipelineStatus)}
      />
    ) : terminalStatus === 'running' ? (
      <OperationalStatusLoader
        label={terminalStatusAriaLabel(terminalStatus)}
      />
    ) : scriptStatus === 'running' ? (
      <OperationalStatusLoader label={scriptStatusAriaLabel()} />
    ) : hookStatus === 'running' ? (
      <OperationalStatusLoader label={hookStatusAriaLabel()} />
    ) : graphBuildStatus === 'building' ? (
      <OperationalStatusLoader label="Updating project graph" />
    ) : splitStatus === 'active' ? (
      <OperationalStatusLoader label={splitStatusAriaLabel(splitStatus)} />
    ) : isDiscovering ? (
      <OperationalStatusLoader label="Discovering environment" />
    ) : awaitingApproval && !isDone ? (
      <OperationalStatusDot
        label="Review plan"
        tone="unread"
        testId="worktree-row-awaiting-approval"
        {...approvalBadge}
      />
    ) : hasUnread && !isDone ? (
      <OperationalStatusDot
        label="Unread messages"
        tone="unread"
        testId="worktree-row-unread"
        {...unreadBadge}
      />
    ) : hasIdleWatcherChats && !isDone ? (
      <WatcherStatusIndicator testIdSuffix={testIdSuffix} {...watcherBadge} />
    ) : hasScheduledMessages && !isDone ? (
      <OperationalStatusDot
        label="Scheduled messages"
        tone="unread"
        testId="worktree-row-scheduled-messages"
        {...scheduledBadge}
      />
    ) : showHealthWarning ? (
      <OperationalStatusDot
        label={healthIssue?.reason ?? 'Worktree issue'}
        tone="danger"
      />
    ) : pipelineStatus === 'unseen-failure' ? (
      <OperationalStatusDot
        label={pipelineStatusAriaLabel(pipelineStatus)}
        tone="danger"
      />
    ) : pipelineStatus === 'unseen' ? (
      <OperationalStatusDot
        label={pipelineStatusAriaLabel(pipelineStatus)}
        tone="unread"
      />
    ) : pipelineStatus === 'paused' ? (
      <OperationalStatusDot
        label={pipelineStatusAriaLabel(pipelineStatus)}
        tone="filter"
      />
    ) : terminalStatus === 'unseen-failure' ? (
      <OperationalStatusDot
        label={terminalStatusAriaLabel(terminalStatus)}
        tone="danger"
      />
    ) : terminalStatus === 'unseen' ? (
      <OperationalStatusDot
        label={terminalStatusAriaLabel(terminalStatus)}
        tone="unread"
      />
    ) : splitStatus === 'review' || splitStatus === 'done' ? (
      <OperationalStatusDot
        label={splitStatusAriaLabel(splitStatus)}
        tone="unread"
      />
    ) : prNeedsAttention ? (
      <OperationalStatusDot
        label="Pull request needs attention"
        tone="danger"
      />
    ) : showPrBadge && lastKnownPrStatus?.ciStatus === 'pending' ? (
      <OperationalStatusLoader label="Pull request checks running" />
    ) : backgroundTasks > 0 ? (
      <AgentStateGlyph state="background" backgroundTasks={backgroundTasks} />
    ) : uiStatus !== 'idle' ? (
      <WorktreeRowPrimaryIndicator
        testIdSuffix={testIdSuffix}
        uiStatus={uiStatus}
        setupPhase={setupPhase}
        doneLabel={doneLabel}
        merged={lastKnownPrStatus?.state === 'merged'}
      />
    ) : null;
  const hasRightStatusIndicator = rightStatusIndicator !== null;
  const hasAlwaysVisibleActionChip =
    actionChipAlwaysVisible && actionChipSlot !== undefined;
  const renderRightStatusIndicator =
    hasRightStatusIndicator && !hasAlwaysVisibleActionChip;
  const endBadges: WorktreeRowEndBadges =
    isClassicSidebar && creatorSlot != null
      ? autoDelete
        ? 'both'
        : 'creator'
      : autoDelete
        ? 'auto-delete'
        : 'none';
  const holdsCreatorStill =
    !isClassicSidebar && creatorSlot != null && actionChipSlot !== undefined;
  const creatorTitleLineReserve =
    !holdsCreatorStill || hasAlwaysVisibleActionChip
      ? ''
      : `${
          renderRightStatusIndicator
            ? actionChipButtonCount <= 1
              ? 'pointer-fine:pr-1'
              : actionChipButtonCount === 2
                ? 'pointer-fine:pr-8'
                : actionChipButtonCount === 3
                  ? 'pointer-fine:pr-15'
                  : 'pointer-fine:pr-22'
            : actionChipButtonCount <= 1
              ? 'pointer-fine:pr-8'
              : actionChipButtonCount === 2
                ? 'pointer-fine:pr-15'
                : actionChipButtonCount === 3
                  ? 'pointer-fine:pr-22'
                  : 'pointer-fine:pr-29'
        } pointer-fine:group-hover:pr-0 pointer-fine:group-focus-within:pr-0`;

  const specialStatusLabel = (
    [
      [isTearingDown, isArchiving ? 'Archiving' : 'Running teardown'],
      [isRunningSetup, setupLabel],
      [hasPendingQuestion && !isDone, 'Question waiting'],
      [hasPendingToolApproval && !isDone, 'Approval needed'],
      [hasWaitingDecision && !isDone, WAITING_DECISION_LABEL],
      [isStreaming, 'Working'],
      [isRunningRun, 'Running'],
      [prMergingSlot !== undefined && showPrBadge, 'Merging PR'],
      [isCreatingPr, 'Creating PR'],
      [showHealthWarning, healthIssue?.reason ?? 'Worktree issue'],
      [
        pipelineStatus !== undefined,
        pipelineStatus && pipelineStatusAriaLabel(pipelineStatus),
      ],
      [
        terminalStatus !== undefined,
        terminalStatus && terminalStatusAriaLabel(terminalStatus),
      ],
      [scriptStatus !== undefined, scriptStatusAriaLabel()],
      [hookStatus !== undefined, hookStatusAriaLabel()],
      [graphBuildStatus === 'building', 'Updating project graph'],
      [
        splitStatus !== undefined,
        splitStatusMessage ??
          (splitStatus && splitStatusAriaLabel(splitStatus)),
      ],
      [awaitingApproval && !isDone, 'Awaiting approval'],
      [hasUnread && !isDone, 'Unread'],
      [hasIdleWatcherChats && !isDone, 'Watchers'],
      [hasScheduledMessages && !isDone, 'Scheduled'],
      [isDiscovering, 'Discovering'],
      [isDone, doneLabel],
      [prNeedsAttention, 'Needs attention'],
      [showPrBadge && isPrApproved, 'Approved'],
      [
        showPrBadge && lastKnownPrStatus?.ciStatus === 'pending',
        'Checks running',
      ],
      [uiStatus !== 'idle', statusDotTokens(uiStatus).label],
    ] satisfies ReadonlyArray<readonly [boolean, string | undefined]>
  ).find(([applies]) => applies)?.[1];
  const inlineDepthBadge =
    depthBadge &&
    nestedChildDepth === undefined &&
    leadingMetadataIndicator === null ? (
      <DepthBadgeTrigger
        badge={depthBadge}
        value={depthBadge.depth}
        textScale={textScale}
        testId="worktree-row-depth-badge"
      />
    ) : null;
  const nestedChildIndicator =
    nestedChildDepth !== undefined ? (
      depthBadge ? (
        <DepthBadgeTrigger
          badge={depthBadge}
          value={nestedChildDepth}
          textScale={textScale}
          testId="worktree-row-nested-child-depth"
        />
      ) : (
        <span
          data-testid={withTestIdSuffix(
            'worktree-row-nested-child-depth',
            testIdSuffix,
          )}
        >
          {nestedChildDepth}
        </span>
      )
    ) : null;
  const sharedTitleBadge = sharedWithTeammates ? (
    <SharedWithTeammatesBadge fadeOnRowHover testIdSuffix={testIdSuffix} />
  ) : null;
  const sharedSubtitleBadge = sharedWithTeammates ? (
    <SharedWithTeammatesBadge testIdSuffix={testIdSuffix} />
  ) : null;
  const prSubtitleBadge =
    showPrBadge && prLabel !== undefined && lastKnownPrStatus !== undefined ? (
      <HoverCard
        surfaceClassName="min-w-65 max-w-85"
        surfacePadding="card"
        preferRightPlacement
        content={
          <PrBadgeTooltipContent pr={lastKnownPrStatus} textScale={textScale} />
        }
      >
        {lastKnownPrStatus.url ? (
          <TextLink
            href={lastKnownPrStatus.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => event.stopPropagation()}
            variant="worktree-pr-badge"
            data-testid={withTestIdSuffix(
              'worktree-row-pr-badge',
              testIdSuffix,
            )}
          >
            <PrBadgeContent label={prLabel} testIdSuffix={testIdSuffix} />
          </TextLink>
        ) : (
          <span
            className="inline-flex items-center whitespace-nowrap text-2xs font-normal leading-4"
            data-testid={withTestIdSuffix(
              'worktree-row-pr-badge',
              testIdSuffix,
            )}
          >
            <PrBadgeContent label={prLabel} testIdSuffix={testIdSuffix} />
          </span>
        )}
      </HoverCard>
    ) : null;
  const subtitleMetadata =
    prSubtitleBadge !== null || sharedSubtitleBadge !== null ? (
      <>
        {prSubtitleBadge}
        {sharedSubtitleBadge}
      </>
    ) : null;
  const trailingDiffMetadata =
    hasLineChanges &&
    !isDone &&
    (!showPrBadge || isClassicSidebar) &&
    diffStats ? (
      <span
        data-testid={withTestIdSuffix(
          'worktree-row-trailing-diff',
          testIdSuffix,
        )}
        className="pointer-events-auto ml-auto inline-flex shrink-0 pr-0.75"
      >
        <DiffStatsBadge
          stats={diffStats}
          variant={diffStatsStyle === 'short' ? 'condensed' : 'default'}
          tone={focusedStatus ? 'plain' : 'semantic'}
        />
      </span>
    ) : null;
  const focusedDiffMetadata =
    focusedStatus && hasLineChanges && !isDone && diffStats ? (
      <span
        data-testid={withTestIdSuffix(
          'worktree-row-subtitle-diff',
          testIdSuffix,
        )}
        className="pl-1.5 inline-flex"
      >
        <DiffStatsBadge
          stats={diffStats}
          variant={diffStatsStyle === 'short' ? 'condensed' : 'default'}
          exactTitle={hoverPreview === undefined}
        />
      </span>
    ) : null;
  const nativeTitles = hoverPreview === undefined;
  const nativeSubtitleTitle =
    (specialStatusLabel?.trim() ? specialStatusLabel : undefined) ??
    (typeof worktreeIdSlot === 'string' && worktreeIdSlot.trim()
      ? worktreeIdSlot
      : undefined) ??
    (worktreeId?.trim() && !isWorktreeUuid(worktreeId)
      ? worktreeId
      : undefined);
  const worktreeIdentity =
    worktreeIdSlot === null
      ? null
      : (worktreeIdSlot ?? (worktreeId !== undefined ? worktreeId : null));
  const subtitleBody =
    specialStatusLabel === 'Question waiting' ? (
      <span
        className="inline-flex items-center gap-1"
        data-testid={withTestIdSuffix(
          'worktree-row-question-label',
          testIdSuffix,
        )}
      >
        <Dot tone="attention" />
        {specialStatusLabel}
      </span>
    ) : (
      (specialStatusLabel ??
      (worktreeIdentity !== null && worktreeIdentity !== undefined ? (
        <>
          {nestedChildDepth !== undefined && <>{nestedChildIndicator} · </>}
          <span className={REPLAY_MASK_CLASS}>{worktreeIdentity}</span>
        </>
      ) : null))
    );
  const subtitleContent =
    inlineDepthBadge !== null ? (
      <>
        {inlineDepthBadge}
        {subtitleBody !== null && subtitleBody !== undefined && <> · </>}
        {subtitleBody}
      </>
    ) : (
      subtitleBody
    );

  const classicPrMetadata =
    isClassicSidebar &&
    showPrBadge &&
    prLabel !== undefined &&
    lastKnownPrStatus !== undefined ? (
      <WorktreePrMetadata
        status={lastKnownPrStatus}
        textScale={textScale}
        focused={focusedStatus}
        testIdSuffix={testIdSuffix}
      />
    ) : null;

  if (isClassicSidebar) {
    const classicHasSetupLoader =
      (isRunningSetup && !heldShown) || isTearingDown;
    const classicStreamingSpinner =
      !classicHasSetupLoader &&
      !heldShown &&
      (isStreaming || (uiStatus === 'working' && pipelineStatus !== 'running'));
    const classicBackgroundSpinner =
      !classicHasSetupLoader &&
      !classicStreamingSpinner &&
      !heldShown &&
      backgroundTasks > 0;
    const classicAttentionDot = classicHasSetupLoader
      ? null
      : hasPendingQuestion
        ? 'question'
        : hasPendingToolApproval
          ? 'tool-approval'
          : hasWaitingDecision && !isDone
            ? 'decision'
            : pipelineStatus === 'unseen-failure'
              ? 'pipeline'
              : hasUnread
                ? 'unread'
                : pipelineStatus === 'unseen'
                  ? 'pipeline'
                  : null;
    const classicUnreadPreviewDot = classicAttentionDot === 'unread';
    const classicToolApprovalDot = classicAttentionDot === 'tool-approval';
    const classicDecisionDot = classicAttentionDot === 'decision';
    const classicPipelineAttentionDot = classicAttentionDot === 'pipeline';
    const classicWorkingPipeline = pipelineStatus === 'running';
    const classicPausedPipelineShield = pipelineStatus === 'paused';
    const classicPipelineAttentionGlyph =
      pipelineStatus === 'unseen' || pipelineStatus === 'unseen-failure';
    const classicApprovalShield = awaitingApproval;
    const classicQuestionDot = classicAttentionDot === 'question';
    const classicQuestionGlyph = classicQuestionDot;
    const classicPlanningLabel = awaitingApproval
      ? 'Review plan'
      : pipelineStatus === 'paused'
        ? 'Workflow paused'
        : 'Planning';
    const classicLeadingUiStatus =
      uiStatus === 'unread' || uiStatus === 'working' ? 'idle' : uiStatus;
    const classicSetupRocket =
      !focusedStatus && !isTearingDown && isSetupLifecyclePhase(setupPhase);
    const classicLeadingFallback:
      | 'split'
      | 'watchers'
      | 'scheduled'
      | 'script'
      | 'hook'
      | 'terminal'
      | 'graph'
      | null =
      classicApprovalShield ||
      classicQuestionGlyph ||
      classicPausedPipelineShield ||
      classicPipelineAttentionGlyph ||
      classicWorkingPipeline ||
      classicLeadingUiStatus === 'planning'
        ? null
        : splitStatus !== undefined
          ? 'split'
          : hasIdleWatcherChats
            ? 'watchers'
            : hasScheduledMessages
              ? 'scheduled'
              : scriptStatus === 'running' || classicSetupRocket
                ? 'script'
                : hookStatus === 'running'
                  ? 'hook'
                  : terminalStatus !== undefined
                    ? 'terminal'
                    : graphBuildStatus === 'building'
                      ? 'graph'
                      : null;
    const classicIndicator = (
      <WorktreeRowPrimaryIndicator
        testIdSuffix={testIdSuffix}
        uiStatus={classicLeadingUiStatus}
        setupPhase={undefined}
        doneLabel={doneLabel}
        merged={lastKnownPrStatus?.state === 'merged'}
        planningLabel={classicPlanningLabel}
        layout="classic"
      />
    );
    const classicSetupStatusTitle = isTearingDown
      ? isArchiving
        ? 'Archiving worktree…'
        : 'Deleting worktree…'
      : isRunningSetup && !heldShown
        ? `${setupLabel}…`
        : null;
    const classicGlyphClass =
      actionChipSlot === undefined
        ? 'inline-flex'
        : 'inline-flex pointer-fine:group-hover/sidebar-item:sr-only pointer-fine:group-focus-within/sidebar-item:sr-only';
    const classicSystemStatus =
      focusedStatus ? null : classicSetupStatusTitle ? (
        <span className={classicGlyphClass}>
          {withStatusTooltip(
            classicSetupStatusTitle,
            <span
              className="inline-flex h-5 w-6 shrink-0 items-center justify-center"
              aria-label={classicSetupStatusTitle}
            >
              <span className="inline-flex h-3 w-3 items-center justify-center">
                <LoadingSpinner tone="accent" />
              </span>
            </span>,
          )}
        </span>
      ) : classicStreamingSpinner ||
        classicBackgroundSpinner ||
        heldShown ||
        classicAttentionDot !== null ? (
        <>
          {(heldShown ||
            classicBackgroundSpinner ||
            classicStreamingSpinner) && (
            <span className={classicGlyphClass}>
              {heldShown && (
                <AgentStateGlyph
                  state="held"
                  slot="row"
                  testId={withTestIdSuffix(
                    'worktree-row-classic-held',
                    testIdSuffix,
                  )}
                />
              )}
              {classicBackgroundSpinner && (
                <AgentStateGlyph
                  state="background"
                  backgroundTasks={backgroundTasks}
                  slot="row"
                  testId={withTestIdSuffix(
                    'worktree-row-classic-background-spinner',
                    testIdSuffix,
                  )}
                />
              )}
              {classicStreamingSpinner &&
                withStatusTooltip(
                  'Working',
                  <span
                    className="inline-flex h-5 w-6 shrink-0 items-center justify-center"
                    aria-label="Working"
                    data-testid={withTestIdSuffix(
                      'worktree-row-classic-streaming-spinner',
                      testIdSuffix,
                    )}
                  >
                    <span className="inline-flex h-3 w-3 items-center justify-center">
                      <ThinkingSpinner tone="accent" />
                    </span>
                  </span>,
                )}
            </span>
          )}
          {classicQuestionDot && (
            <RowStatusBadge
              label="Question waiting"
              className={CLASSIC_TRAILING_DOT_CLASS}
              testId={withTestIdSuffix('worktree-row-question', testIdSuffix)}
              {...unreadBadge}
            >
              <Dot tone="attention" />
            </RowStatusBadge>
          )}
          {classicToolApprovalDot && (
            <RowStatusBadge
              label="Approval needed"
              className={CLASSIC_TRAILING_DOT_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-tool-approval',
                testIdSuffix,
              )}
              {...toolApprovalBadge}
            >
              <Dot tone="attention" />
            </RowStatusBadge>
          )}
          {classicDecisionDot && (
            <RowStatusBadge
              label={WAITING_DECISION_LABEL}
              className={CLASSIC_TRAILING_DOT_CLASS}
              testId={withTestIdSuffix('worktree-row-decision', testIdSuffix)}
            >
              <Dot tone="attention" />
            </RowStatusBadge>
          )}
          {classicUnreadPreviewDot && (
            <RowStatusBadge
              label="Unread messages"
              className={CLASSIC_TRAILING_DOT_CLASS}
              testId={withTestIdSuffix('worktree-row-unread', testIdSuffix)}
              {...unreadBadge}
            >
              <Dot tone="unread" />
            </RowStatusBadge>
          )}
          {classicPipelineAttentionDot && (
            <RowStatusBadge
              label={pipelineStatusAriaLabel(pipelineStatus ?? 'unseen')}
              className={CLASSIC_TRAILING_DOT_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-pipeline-attention',
                testIdSuffix,
              )}
              host={pipelineHost}
              disclosure={pipelineDisclosure}
            >
              <Dot
                tone={pipelineStatus === 'unseen-failure' ? 'danger' : 'unread'}
              />
            </RowStatusBadge>
          )}
        </>
      ) : null;
    const classicTrailingStatus =
      statusSlot != null || classicSystemStatus !== null ? (
        <>
          {statusSlot}
          {classicSystemStatus}
        </>
      ) : null;
    const classicDragOverlay =
      dragHandleSlot != null && typeof dragHandleSlot !== 'boolean' ? (
        <span
          className="absolute inset-0 inline-flex items-center justify-center"
          data-testid={withTestIdSuffix(
            'worktree-row-drag-overlay',
            testIdSuffix,
          )}
        >
          {dragHandleSlot}
        </span>
      ) : null;
    const focusedNeedsInput: string | null = !focusedStatus
      ? null
      : hasPendingQuestion
        ? 'Question waiting'
        : hasPendingToolApproval
          ? 'Approval needed'
          : hasWaitingDecision
            ? WAITING_DECISION_LABEL
            : awaitingApproval
              ? 'Review plan'
              : pipelineStatus === 'paused'
                ? 'Workflow paused'
                : splitStatus === 'review'
                  ? 'Split ready for review'
                  : null;
    const focusedRunning =
      isStreaming ||
      uiStatus === 'working' ||
      pipelineStatus === 'running' ||
      splitStatus === 'active' ||
      hookStatusProp === 'running' ||
      graphBuildStatusProp === 'building' ||
      isCreatingPr;
    const focusedRowStatus:
      | 'needs-input'
      | 'failed'
      | 'held'
      | 'working'
      | 'unread'
      | 'background'
      | 'idle'
      | null = !focusedStatus
      ? null
      : classicHasSetupLoader
        ? 'working'
        : focusedNeedsInput !== null
          ? 'needs-input'
          : pipelineStatus === 'unseen-failure'
            ? 'failed'
            : heldShown
              ? 'held'
              : focusedRunning
                ? 'working'
                : hasUnread || pipelineStatus === 'unseen'
                  ? 'unread'
                  : backgroundTasks > 0
                    ? 'background'
                    : 'idle';
    const focusedLabel =
      focusedRowStatus === 'needs-input'
        ? focusedNeedsInput
        : focusedRowStatus === 'failed'
          ? pipelineStatusAriaLabel('unseen-failure')
          : focusedRowStatus === 'held'
            ? HELD_TASK_GLYPH_LABEL
            : focusedRowStatus === 'working'
              ? (classicSetupStatusTitle ??
                (pipelineStatus === 'running' ? 'Workflow running' : 'Working'))
              : focusedRowStatus === 'unread'
                ? hasUnread
                  ? 'Unread messages'
                  : pipelineStatusAriaLabel('unseen')
                : focusedRowStatus === 'background'
                  ? backgroundTasksLabel(backgroundTasks)
                  : null;
    const focusedDotTone: DotTone =
      focusedRowStatus === 'needs-input'
        ? 'attention'
        : focusedRowStatus === 'failed'
          ? 'danger'
          : focusedRowStatus === 'unread'
            ? 'unread'
            : 'filter';
    const focusedGlyph =
      focusedRowStatus === 'working' ||
      focusedRowStatus === 'held' ||
      focusedRowStatus === 'background' ? (
        <AgentStateGlyph
          state={focusedRowStatus}
          backgroundTasks={backgroundTasks}
          sizePx={12}
          tooltip={false}
        />
      ) : (
        <Dot tone={focusedDotTone} />
      );
    const focusedIndicatorClassName =
      'relative inline-flex h-6 w-6 items-center justify-center rounded-sm';
    const focusedIndicator =
      focusedRowStatus === null ? null : (
        <span
          className={focusedIndicatorClassName}
          role={focusedLabel === null ? undefined : 'img'}
          aria-label={focusedLabel ?? undefined}
          aria-hidden={focusedLabel === null ? true : undefined}
          data-testid={withTestIdSuffix('worktree-row-status', testIdSuffix)}
          data-row-status={focusedRowStatus}
        >
          {focusedGlyph}
          {classicDragOverlay}
        </span>
      );
    const classicHasSubtitle = Boolean(
      worktreeIdentity != null ||
      (!focusedStatus && inlineDepthBadge != null) ||
      (!focusedStatus && nestedChildDepth !== undefined) ||
      showHealthWarning ||
      (terminalStatus && classicLeadingFallback !== 'terminal') ||
      (scriptStatus && classicLeadingFallback !== 'script') ||
      (hookStatus && classicLeadingFallback !== 'hook') ||
      (splitStatus && classicLeadingFallback !== 'split' && !focusedStatus) ||
      (graphBuildStatus === 'building' && classicLeadingFallback !== 'graph') ||
      (!focusedStatus && runStatusSlot) ||
      (hasIdleWatcherChats && classicLeadingFallback !== 'watchers') ||
      (hasScheduledMessages && classicLeadingFallback !== 'scheduled') ||
      isDiscovering ||
      splitStatusMessage ||
      isTearingDown ||
      isRunningSetup ||
      creationFailure !== undefined ||
      queuedRemovalLabel !== null ||
      (!focusedStatus &&
        (isDone || classicPrMetadata || isCreatingPr || trailingDiffMetadata)),
    );
    const focusedPinned = focusedStatus && pinnedToTop;
    const focusedClosed =
      focusedStatus && lastKnownPrStatus?.state === 'closed';
    const focusedMerged =
      focusedStatus && lastKnownPrStatus?.state === 'merged';
    const focusedDraft =
      focusedStatus && !focusedMerged && lastKnownPrStatus?.state === 'draft';
    const focusedPrConflicts =
      focusedStatus &&
      !focusedMerged &&
      lastKnownPrStatus?.state === 'open' &&
      lastKnownPrStatus.hasConflicts === true;
    const focusedPrQueued =
      focusedStatus &&
      !focusedMerged &&
      lastKnownPrStatus !== undefined &&
      isPrStatusInMergeQueue(lastKnownPrStatus);
    const focusedMergeQueue =
      focusedPrQueued && lastKnownPrStatus?.hasConflicts !== true;
    const focusedChecksPassing =
      focusedStatus && prHasSuccessIndicator(lastKnownPrStatus);
    const focusedOpenPr =
      focusedStatus &&
      !focusedMerged &&
      lastKnownPrStatus?.state === 'open' &&
      !focusedPrConflicts &&
      !focusedPrQueued &&
      !focusedChecksPassing;
    const focusedPrKind: FocusedPrKind | null = focusedMerged
      ? 'merged'
      : focusedClosed
        ? 'closed'
        : focusedDraft
          ? 'draft'
          : focusedPrConflicts
            ? 'conflicts'
            : focusedMergeQueue
              ? 'queue'
              : focusedChecksPassing
                ? 'passing'
                : focusedOpenPr
                  ? 'open'
                  : null;
    const focusedPrBadge =
      focusedPrKind !== null && lastKnownPrStatus !== undefined ? (
        <FocusedPrBadge
          kind={focusedPrKind}
          pr={lastKnownPrStatus}
          lastActivityAt={lastActivityAt}
          testIdSuffix={testIdSuffix}
        />
      ) : null;
    const focusedMetaSpacing = !archiveAfterPin
      ? 'gap-1.5 pr-0.5'
      : focusedPrBadge === null
        ? 'pr-7.5'
        : 'gap-3 pr-0.5';
    const classicSingleLine = compact && !classicHasSubtitle;
    const focusedSubtitleStatus: { text: string; shimmer: boolean } | null =
      !focusedStatus
        ? null
        : isTearingDown
          ? {
              text: isArchiving ? 'Archiving…' : 'Running teardown…',
              shimmer: true,
            }
          : isRunningSetup
            ? { text: `${setupLabel}…`, shimmer: true }
            : queuedRemovalLabel
              ? { text: queuedRemovalLabel, shimmer: false }
              : splitStatusMessage
                ? {
                    text: splitStatusMessage,
                    shimmer: splitStatus === 'active',
                  }
                : null;
    return (
      <div
        ref={ref}
        data-testid={dataTestId}
        data-worktree-id={dataWorktreeId}
        data-worktree-name={dataWorktreeName}
        data-project-id={dataProjectId}
        data-branch={dataBranch}
        data-multiselected={multiSelected || undefined}
        data-worktree-layout="classic"
        data-unavailable={unavailable || undefined}
        data-worktree-single-line={classicSingleLine || undefined}
        style={style}
        onClick={onClick}
        {...intentHandlers}
        onContextMenu={onContextMenu}
        onPointerDown={onDragPointerDown}
        className={`group group/sidebar-item relative w-full min-w-0 ${showsDragCursor ? (rowIsDragging ? 'pointer-fine:cursor-grabbing' : 'cursor-default pointer-fine:hover:cursor-grab') : onDragPointerDown ? 'cursor-default touch-none select-none' : nonSortableInteraction ? 'cursor-default select-none' : onClick ? 'cursor-pointer' : 'cursor-default'} rounded-row ${
          nested ? 'py-1.5 pl-4.5 pr-1.5' : 'px-1.5 py-1.5'
        } flex items-center gap-1.5 ${touchTarget ? 'min-h-11' : classicSingleLine ? 'min-h-9 pointer-coarse:min-h-11' : ''} ${rowIsDragging ? 'opacity-60' : ''} ${isTearingDownVisual ? 'pointer-events-none' : ''} ${highlightClassName ?? 'fg-secondary hover:bg-subtle has-[[data-row-menu-open]]:bg-subtle'}`}
      >
        <div
          className={`flex w-5 shrink-0 ${classicSingleLine ? '' : '-translate-y-2.25'} items-center justify-center ${
            nested ? '-translate-x-3' : ''
          }`}
          data-testid={withTestIdSuffix(
            'worktree-row-leading-slot',
            testIdSuffix,
          )}
        >
          {multiSelect?.selectMode ? (
            <ChoiceMark
              kind="checkbox"
              checked={multiSelected}
              disabled={multiSelect.selectable === false}
            />
          ) : focusedIndicator !== null ? (
            focusedIndicator
          ) : classicPausedPipelineShield || classicPipelineAttentionGlyph ? (
            <RowStatusBadge
              label={pipelineStatusAriaLabel(pipelineStatus ?? 'paused')}
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={
                classicPausedPipelineShield
                  ? 'worktree-row-paused-pipeline'
                  : 'worktree-row-pipeline-glyph'
              }
              host={pipelineHost}
              disclosure={pipelineDisclosure}
            >
              <span
                className={`inline-flex h-4 w-4 items-center justify-center ${pipelineGlyphColorClass(pipelineStatus ?? 'paused')}`}
              >
                <PipelineIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicWorkingPipeline ? (
            <RowStatusBadge
              label="Workflow running"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              host={pipelineHost}
              disclosure={pipelineDisclosure}
            >
              <span
                className="inline-flex h-4 w-4 items-center justify-center fg-secondary"
                data-testid={withTestIdSuffix(
                  'worktree-row-working-pipeline',
                  testIdSuffix,
                )}
              >
                <PipelineIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicQuestionGlyph ? (
            <RowStatusBadge
              label="Question waiting"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-question-glyph',
                testIdSuffix,
              )}
              {...unreadBadge}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center fg-warning">
                <QuestionMarkIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicApprovalShield ? (
            <RowStatusBadge
              label="Review plan"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-awaiting-approval',
                testIdSuffix,
              )}
              {...approvalBadge}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center fg-warning">
                <PlanMapIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'split' ? (
            <RowStatusBadge
              label={splitStatusAriaLabel(splitStatus ?? 'active')}
              className={`${CLASSIC_LEADING_GLYPH_CLASS} ${splitStatusColorClass(splitStatus ?? 'active')}`}
              testId={withTestIdSuffix(
                'worktree-row-split-badge',
                testIdSuffix,
              )}
              data={{ 'data-split-status': splitStatus }}
              tooltip={
                <SplitStatusTooltip
                  status={splitStatus ?? 'active'}
                  message={splitStatusMessage}
                  textScale={textScale}
                />
              }
            >
              <span className="inline-flex h-4 w-4 items-center justify-center">
                <SplitPrIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'watchers' ? (
            <RowStatusBadge
              label="Chats with watchers"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix('worktree-row-watchers', testIdSuffix)}
              {...watcherBadge}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center fg-secondary">
                <AppAdvisorWatcherIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'scheduled' ? (
            <RowStatusBadge
              label="Scheduled messages"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-scheduled-messages',
                testIdSuffix,
              )}
              {...scheduledBadge}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center fg-secondary">
                <TimeFliesIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'script' ? (
            <RowStatusBadge
              label={
                scriptStatus === 'running'
                  ? scriptStatusAriaLabel()
                  : setupLabel
              }
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-script-badge',
                testIdSuffix,
              )}
              {...(scriptStatus === 'running' ? scriptBadge : {})}
            >
              <span
                className={`inline-flex h-4 w-4 items-center justify-center ${OPERATIONAL_STATUS_COLORS.active.foreground}`}
              >
                <RocketLaunchIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'hook' ? (
            <RowStatusBadge
              label={hookStatusAriaLabel()}
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix('worktree-row-hook-badge', testIdSuffix)}
              {...hookBadge}
            >
              <span
                className={`inline-flex h-4 w-4 items-center justify-center ${OPERATIONAL_STATUS_COLORS.active.foreground}`}
              >
                <HookIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'terminal' ? (
            <RowStatusBadge
              label={terminalStatusAriaLabel(terminalStatus ?? 'running')}
              className={`${CLASSIC_LEADING_GLYPH_CLASS} ${terminalStatusColorClass(terminalStatus ?? 'running')}`}
              testId={withTestIdSuffix(
                'worktree-row-terminal-badge',
                testIdSuffix,
              )}
              data={{ 'data-terminal-status': terminalStatus }}
              {...terminalBadge}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center">
                <TerminalIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : classicLeadingFallback === 'graph' ? (
            <RowStatusBadge
              label="Updating project graph…"
              className={CLASSIC_LEADING_GLYPH_CLASS}
              testId={withTestIdSuffix(
                'worktree-row-graph-badge',
                testIdSuffix,
              )}
              tooltip={GRAPH_TOOLTIP}
            >
              <span className="inline-flex h-4 w-4 items-center justify-center">
                <GraphIcon size="sm" aria-hidden="true" />
              </span>
              {classicDragOverlay}
            </RowStatusBadge>
          ) : (
            <span className="relative inline-flex items-center justify-center">
              {classicIndicator}
              {classicDragOverlay}
            </span>
          )}
        </div>

        <div
          className={`min-w-0 flex-1 self-center ${isTearingDownVisual || unavailable ? 'opacity-50' : ''} ${
            COARSE_END_RESERVE[actionChipSlot !== undefined ? 'chip' : 'none'][
              endBadges
            ]
          }`}
        >
          <div
            className={`flex min-h-5 items-center gap-1 ${
              actionChipSlot !== undefined ? actionChipHoverPadding : ''
            }`}
          >
            <p
              title={nativeTitles ? branchName || undefined : undefined}
              data-testid="worktree-row-title"
              className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate-fade text-s font-normal leading-snug`}
            >
              {branchLabel}
            </p>
            {pinnedToTop && !focusedStatus && (
              <SidebarPinnedBadge
                testId={withTestIdSuffix(
                  'worktree-row-pinned-badge',
                  testIdSuffix,
                )}
                footprint="status"
                className="group-data-[worktree-single-line=true]:mr-0.5"
              />
            )}
            {!focusedStatus && sharedTitleBadge}
            {classicTrailingStatus === null &&
              (focusedPinned || focusedPrBadge !== null) && (
                <span
                  className={`ml-auto inline-flex h-5 shrink-0 items-center group-data-[worktree-single-line=true]:mr-0.5 ${focusedMetaSpacing} ${
                    actionChipSlot !== undefined
                      ? `pointer-fine:group-hover/sidebar-item:hidden pointer-fine:group-focus-within/sidebar-item:hidden ${focusedPrBadge === null ? 'pointer-coarse:hidden' : ''}`
                      : ''
                  }`}
                  data-testid={withTestIdSuffix(
                    'worktree-row-trailing-meta',
                    testIdSuffix,
                  )}
                >
                  {!archiveAfterPin && focusedPrBadge}
                  {focusedPinned && (
                    <span
                      className={`${TRAILING_GLYPH_SLOT_CLASS} fg-secondary ${
                        actionChipSlot !== undefined
                          ? 'pointer-coarse:hidden'
                          : ''
                      }`}
                      role="img"
                      aria-label="Pinned"
                      data-testid={withTestIdSuffix(
                        'worktree-row-pinned',
                        testIdSuffix,
                      )}
                    >
                      <PinFilledIcon size={16} />
                    </span>
                  )}
                  {archiveAfterPin && focusedPrBadge}
                </span>
              )}
            {classicTrailingStatus !== null && (
              <span
                className="inline-flex h-5 shrink-0 items-center justify-end gap-0.5 -mr-0.5 group-data-[worktree-single-line=true]:mr-0"
                data-testid={withTestIdSuffix(
                  'worktree-row-trailing-slot',
                  testIdSuffix,
                )}
              >
                {classicTrailingStatus}
              </span>
            )}
            {trailingIconSlot != null && (
              <span
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center group-data-[worktree-single-line=true]:mr-0.5"
                data-testid={withTestIdSuffix(
                  'worktree-row-trailing-icon',
                  testIdSuffix,
                )}
              >
                {trailingIconSlot}
              </span>
            )}
            {endBadges !== 'none' && (
              <span
                aria-hidden="true"
                className={`${
                  endBadges === 'both' ? 'w-13' : 'w-6'
                } shrink-0 pointer-coarse:hidden`}
              />
            )}
          </div>

          <div
            data-testid={withTestIdSuffix(
              'worktree-row-subtitle',
              testIdSuffix,
            )}
            className="relative mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-2xs font-normal leading-4 fg-tertiary group-data-[worktree-single-line=true]:hidden"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5 whitespace-nowrap">
              {showHealthWarning &&
                withStatusTooltip(
                  healthIssue?.reason ?? 'Worktree issue',
                  <Button
                    variant="ghost"
                    size="2xs"
                    iconOnly
                    ink="warning"
                    touchArea="contained"
                    className="-m-1"
                    onClick={onWarningClick}
                    aria-label="Worktree issue - click for details"
                  >
                    <WarningIcon size="xs" />
                  </Button>,
                )}

              {terminalStatus && classicLeadingFallback !== 'terminal' && (
                <RowStatusBadge
                  label={terminalStatusAriaLabel(terminalStatus)}
                  className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA} ${terminalStatusColorClass(terminalStatus)}`}
                  testId={withTestIdSuffix(
                    'worktree-row-terminal-badge',
                    testIdSuffix,
                  )}
                  data={{ 'data-terminal-status': terminalStatus }}
                  {...terminalBadge}
                >
                  <TerminalIcon size={12} />
                </RowStatusBadge>
              )}

              {scriptStatus && classicLeadingFallback !== 'script' && (
                <RowStatusBadge
                  label={scriptStatusAriaLabel()}
                  className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA} ${OPERATIONAL_STATUS_COLORS.active.foreground}`}
                  testId={withTestIdSuffix(
                    'worktree-row-script-badge',
                    testIdSuffix,
                  )}
                  {...scriptBadge}
                >
                  <RocketLaunchIcon size={12} />
                </RowStatusBadge>
              )}

              {hookStatus && classicLeadingFallback !== 'hook' && (
                <RowStatusBadge
                  label={hookStatusAriaLabel()}
                  className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA} ${OPERATIONAL_STATUS_COLORS.active.foreground}`}
                  testId={withTestIdSuffix(
                    'worktree-row-hook-badge',
                    testIdSuffix,
                  )}
                  {...hookBadge}
                >
                  <HookIcon size={12} />
                </RowStatusBadge>
              )}

              {splitStatus &&
                classicLeadingFallback !== 'split' &&
                !focusedStatus && (
                  <RowStatusBadge
                    label={splitStatusAriaLabel(splitStatus)}
                    className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA} ${splitStatusColorClass(splitStatus)}`}
                    testId={withTestIdSuffix(
                      'worktree-row-split-badge',
                      testIdSuffix,
                    )}
                    data={{ 'data-split-status': splitStatus }}
                    tooltip={
                      <SplitStatusTooltip
                        status={splitStatus}
                        message={splitStatusMessage}
                        textScale={textScale}
                      />
                    }
                  >
                    <SplitPrIcon size={12} />
                  </RowStatusBadge>
                )}

              {graphBuildStatus === 'building' &&
                classicLeadingFallback !== 'graph' && (
                  <RowStatusBadge
                    label="Updating project graph…"
                    className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA}`}
                    testId={withTestIdSuffix(
                      'worktree-row-graph-badge',
                      testIdSuffix,
                    )}
                    tooltip={GRAPH_TOOLTIP}
                  >
                    <GraphIcon size={12} />
                  </RowStatusBadge>
                )}

              {!focusedStatus && runStatusSlot}
              {hasIdleWatcherChats && classicLeadingFallback !== 'watchers' && (
                <RowStatusBadge
                  label="Chats with watchers"
                  className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA}`}
                  testId={withTestIdSuffix(
                    'worktree-row-watchers',
                    testIdSuffix,
                  )}
                  {...watcherBadge}
                >
                  <AppAdvisorWatcherIcon size="sm" />
                </RowStatusBadge>
              )}
              {hasScheduledMessages &&
                classicLeadingFallback !== 'scheduled' && (
                  <RowStatusBadge
                    label="Scheduled messages"
                    className={`shrink-0 rounded-sm ${SUBTITLE_BADGE_HIT_AREA}`}
                    testId={withTestIdSuffix(
                      'worktree-row-scheduled-messages',
                      testIdSuffix,
                    )}
                    {...scheduledBadge}
                  >
                    <TimeFliesIcon size={12} />
                  </RowStatusBadge>
                )}
              {isDiscovering &&
                withStatusTooltip(
                  'Discovering environment…',
                  <span
                    className="inline-flex h-3 w-3 shrink-0 items-center justify-center"
                    role="img"
                    aria-label="Discovering environment"
                  >
                    <LoadingSpinner tone="accent" />
                  </span>,
                )}
              <span className="block min-w-0 flex-1 truncate-fade focus-rings-inset">
                {creationFailure ? (
                  <span className="inline-flex min-w-0 max-w-full items-center gap-2">
                    <Tooltip
                      replayBlock
                      label={creationFailure.reason}
                      clamp={false}
                      disabled={!creationFailure.reason}
                      className="min-w-0 max-w-full"
                      allowShrink
                    >
                      <span
                        tabIndex={0}
                        role="status"
                        className="focus-ring min-w-0 truncate-fade rounded-sm fg-secondary"
                        data-testid={withTestIdSuffix(
                          'worktree-row-creation-failure',
                          testIdSuffix,
                        )}
                      >
                        {creationFailure.reason}
                      </span>
                    </Tooltip>
                    {creationFailure.onRetry && (
                      <Button
                        variant="link"
                        className="shrink-0"
                        data-testid={withTestIdSuffix(
                          'worktree-row-creation-retry',
                          testIdSuffix,
                        )}
                        onClick={(event): void => {
                          event.stopPropagation();
                          creationFailure.onRetry?.();
                        }}
                      >
                        Try again
                      </Button>
                    )}
                    {creationFailure.onDiscard && (
                      <Button
                        variant="link"
                        className="shrink-0"
                        data-testid={withTestIdSuffix(
                          'worktree-row-creation-discard',
                          testIdSuffix,
                        )}
                        onClick={(event): void => {
                          event.stopPropagation();
                          creationFailure.onDiscard?.();
                        }}
                      >
                        Discard
                      </Button>
                    )}
                  </span>
                ) : focusedSubtitleStatus ? (
                  <span
                    className={
                      focusedSubtitleStatus.shimmer
                        ? 'canopy-text-shimmer'
                        : undefined
                    }
                    data-testid={withTestIdSuffix(
                      'worktree-row-subtitle-status',
                      testIdSuffix,
                    )}
                  >
                    {focusedSubtitleStatus.text}
                  </span>
                ) : (
                  <>
                    {!focusedStatus && inlineDepthBadge}
                    {!focusedStatus &&
                      inlineDepthBadge !== null &&
                      worktreeIdentity !== null &&
                      worktreeIdentity !== undefined && (
                        <span className="px-1" aria-hidden="true">
                          ·
                        </span>
                      )}
                    {!focusedStatus && nestedChildDepth !== undefined && (
                      <>
                        {nestedChildIndicator}
                        <span className="px-1" aria-hidden="true">
                          ·
                        </span>
                      </>
                    )}
                    {worktreeIdentity !== null &&
                      worktreeIdentity !== undefined && (
                        <span
                          className={`${REPLAY_MASK_CLASS}${
                            focusedStatus && scriptStatusProp === 'running'
                              ? ' canopy-text-shimmer'
                              : ''
                          }`}
                        >
                          {worktreeIdentity}
                        </span>
                      )}
                    {focusedDiffMetadata}

                    {splitStatusMessage && (
                      <>
                        <span className="px-1" aria-hidden="true">
                          ·
                        </span>
                        <span>{splitStatusMessage}</span>
                      </>
                    )}

                    {isTearingDown && (
                      <>
                        <span className="px-1" aria-hidden="true">
                          ·
                        </span>
                        <span>
                          {isArchiving ? 'Archiving…' : 'Running teardown…'}
                        </span>
                      </>
                    )}
                    {!isTearingDown && isRunningSetup && (
                      <>
                        {((worktreeIdentity !== null &&
                          worktreeIdentity !== undefined) ||
                          splitStatusMessage ||
                          focusedDiffMetadata) && (
                          <span className="px-1" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{setupLabel}…</span>
                      </>
                    )}
                    {queuedRemovalLabel && (
                      <>
                        {((worktreeIdentity !== null &&
                          worktreeIdentity !== undefined) ||
                          splitStatusMessage) && (
                          <span className="px-1" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{queuedRemovalLabel}</span>
                      </>
                    )}
                    {!isRunningSetup && !isTearingDown && (
                      <>
                        {isDone && !focusedStatus && (
                          <>
                            <span className="px-1" aria-hidden="true">
                              ·
                            </span>
                            <span
                              className={
                                focusedStatus
                                  ? ''
                                  : STATUS_GLYPHS[
                                      lastKnownPrStatus?.state === 'merged'
                                        ? 'merged'
                                        : 'done'
                                    ].ink
                              }
                            >
                              {doneLabel}
                            </span>
                          </>
                        )}
                        {classicPrMetadata && !focusedStatus && (
                          <>
                            <span className="px-1" aria-hidden="true">
                              ·
                            </span>
                            <span className="inline-flex h-4 items-center gap-1 align-bottom">
                              {classicPrMetadata}
                              {prMergingSlot !== undefined &&
                                showPrBadge &&
                                prMergingSlot}
                            </span>
                          </>
                        )}
                        {!focusedStatus &&
                          !isDone &&
                          !showPrBadge &&
                          isCreatingPr && (
                            <>
                              <span className="px-1" aria-hidden="true">
                                ·
                              </span>
                              <span className="inline-flex items-center gap-2 fg-secondary">
                                <span>PR</span>
                                <span className="inline-flex shrink-0 items-center">
                                  {prCreatingSlot ?? <LoadingSpinner />}
                                </span>
                              </span>
                            </>
                          )}
                        {isDiscovering && (
                          <>
                            <span className="px-1" aria-hidden="true">
                              ·
                            </span>
                            <span className="fg-secondary">
                              Discovering environment…
                            </span>
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
              </span>
            </span>

            {!focusedStatus && trailingDiffMetadata}
          </div>
          {popoverSlots}
        </div>

        <WorktreeRowChipBesideBadge.Provider value={endBadges}>
          {actionChipSlot}
        </WorktreeRowChipBesideBadge.Provider>
        {endBadges !== 'none' && (
          <span className="absolute right-0.5 top-[calc(50%-0.5625rem)] flex -translate-y-1/2 items-center group-data-[worktree-single-line=true]:right-1 group-data-[worktree-single-line=true]:top-1/2 pointer-coarse:top-1/2">
            {creatorSlot != null && (
              <span
                className="inline-flex shrink-0"
                data-testid={withTestIdSuffix(
                  'worktree-row-creator',
                  testIdSuffix,
                )}
              >
                {creatorSlot}
              </span>
            )}
            {autoDelete && (
              <SidebarAutoDeleteBadge
                autoDelete={autoDelete}
                onActivate={onAutoDeleteActivate}
                readOnly={autoDeleteReadOnly}
              />
            )}
          </span>
        )}
        {multiSelected && <span className="sr-only">Selected</span>}
      </div>
    );
  }

  return (
    <div
      ref={ref}
      data-testid={dataTestId}
      data-worktree-id={dataWorktreeId}
      data-worktree-name={dataWorktreeName}
      data-project-id={dataProjectId}
      data-branch={dataBranch}
      data-multiselected={multiSelected || undefined}
      style={style}
      onClick={onClick}
      {...intentHandlers}
      onContextMenu={onContextMenu}
      onPointerDown={onDragPointerDown}
      className={`group group/sidebar-item relative ${showsDragCursor ? (rowIsDragging ? 'pointer-fine:cursor-grabbing' : 'cursor-default pointer-fine:hover:cursor-grab') : onDragPointerDown ? 'cursor-default touch-none select-none' : nonSortableInteraction ? 'cursor-default select-none' : onClick ? 'cursor-pointer' : 'cursor-default'} rounded-md transition-colors px-2 py-1.5 flex items-start gap-2 w-full min-w-0 ${touchTarget ? 'min-h-11' : ''} ${rowIsDragging ? 'opacity-60' : ''} ${isTearingDownVisual ? 'pointer-events-none' : ''} ${highlightClassName !== null ? highlightClassName : 'fg-primary/80 hover:bg-subtle has-[[data-row-menu-open]]:bg-subtle'}`}
    >
      <div
        className={`flex shrink-0 self-center -translate-y-2.25 items-center justify-center h-4 w-4 ${nested ? '-translate-x-3' : ''} ${
          isTearingDownVisual ? 'opacity-50' : ''
        }`}
        data-testid={withTestIdSuffix(
          'worktree-row-leading-slot',
          testIdSuffix,
        )}
      >
        {multiSelect?.selectMode ? (
          <ChoiceMark
            kind="checkbox"
            checked={multiSelected}
            disabled={multiSelect.selectable === false}
          />
        ) : (
          (leadingMetadataIndicator ?? dragHandleSlot)
        )}
      </div>

      <div
        className={`min-w-0 flex-1 ${isTearingDownVisual ? 'opacity-50' : ''} ${
          actionChipSlot !== undefined
            ? `${
                hasAlwaysVisibleActionChip
                  ? actionChipRestingPadding
                  : `${renderRightStatusIndicator ? 'pr-7 ' : ''}${actionChipHoverPadding}`
              } pointer-coarse:pr-12`
            : renderRightStatusIndicator
              ? 'pr-7'
              : ''
        }`}
      >
        <div className={`flex items-center gap-1 ${creatorTitleLineReserve}`}>
          <p
            title={nativeTitles ? branchName || undefined : undefined}
            data-testid="worktree-row-title"
            className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate-fade text-s leading-snug ${`${
              isDone
                ? 'font-medium'
                : hasUnread || awaitingApproval
                  ? 'font-semibold'
                  : 'font-normal'
            } ${
              selected
                ? 'fg-primary'
                : isDone
                  ? 'fg-primary/80 opacity-70'
                  : hasUnread || awaitingApproval
                    ? 'fg-primary'
                    : 'fg-primary/80'
            }`}`}
          >
            {branchLabel}
          </p>
          {creatorSlot != null && (
            <span
              className="inline-flex shrink-0"
              data-testid={withTestIdSuffix(
                'worktree-row-creator',
                testIdSuffix,
              )}
            >
              {creatorSlot}
            </span>
          )}
        </div>
        <div
          data-testid={withTestIdSuffix('worktree-row-subtitle', testIdSuffix)}
          className="relative mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-3xs font-normal leading-4 fg-tertiary"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              className="block min-w-0 truncate-fade focus-rings-inset"
              title={nativeTitles ? nativeSubtitleTitle : undefined}
            >
              {subtitleContent}
            </span>
            {subtitleMetadata && (
              <span className="pointer-events-auto inline-flex shrink-0 items-center gap-1">
                {subtitleContent && (
                  <span
                    className="fg-quaternary"
                    data-testid={withTestIdSuffix(
                      'worktree-row-subtitle-separator',
                      testIdSuffix,
                    )}
                    aria-hidden="true"
                  >
                    ·
                  </span>
                )}
                {subtitleMetadata}
              </span>
            )}
          </span>
          {trailingDiffMetadata}
          {popoverSlots}
        </div>
      </div>

      {renderRightStatusIndicator && (
        <span
          className={`pointer-events-auto absolute right-1 top-[calc(50%-0.5625rem)] inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center ${
            isRightStatusFocused
              ? 'z-10 opacity-100'
              : actionChipSlot !== undefined
                ? 'group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0 pointer-coarse:hidden'
                : ''
          }`}
          data-testid={withTestIdSuffix(
            'worktree-row-status-rail',
            testIdSuffix,
          )}
          data-status-rail-focused={isRightStatusFocused || undefined}
          onFocusCapture={() => setIsRightStatusFocused(true)}
          onBlurCapture={(event) => {
            const nextTarget = event.relatedTarget;
            if (
              !(nextTarget instanceof Node) ||
              !event.currentTarget.contains(nextTarget)
            ) {
              setIsRightStatusFocused(false);
            }
          }}
        >
          {rightStatusIndicator}
        </span>
      )}
      {actionChipSlot}
      {multiSelected && <span className="sr-only">Selected</span>}
    </div>
  );
}

const WorktreeRowBase = forwardRef<HTMLDivElement, WorktreeRowProps>(
  WorktreeRowImpl,
);

function WorktreeRowPreviewLine({
  icon,
  label,
  detail,
  testId,
  maskLabel = false,
  wrapLabel = false,
  iconColorClass = 'fg-tertiary',
}: {
  icon: ReactNode;
  label: string;
  detail?: string;
  testId: string;
  maskLabel?: boolean;
  wrapLabel?: boolean;
  iconColorClass?: string;
}): JSX.Element {
  return (
    <div className="flex min-w-0 items-start gap-2" data-testid={testId}>
      <HoverCardIconSlot>
        <span className={`inline-flex ${iconColorClass}`}>{icon}</span>
      </HoverCardIconSlot>
      <span className="flex min-w-0 flex-col">
        <span
          className={`${maskLabel ? `${REPLAY_MASK_CLASS} ` : ''}${wrapLabel ? 'break-words' : 'truncate-fade'} fg-secondary`}
        >
          {label}
        </span>
        {detail && (
          <span className="break-words text-2xs leading-4 fg-tertiary">
            {detail}
          </span>
        )}
      </span>
    </div>
  );
}

function WorktreeRowPreviewIndicators({
  row,
}: {
  row: WorktreeRowProps;
}): JSX.Element | null {
  const focused = row.statusModel === 'focused';
  const iconColors: Readonly<Record<string, string>> = {
    question: SIDEBAR_INDICATOR_COLORS.warning,
    approval: SIDEBAR_INDICATOR_COLORS.warning,
    decision: SIDEBAR_INDICATOR_COLORS.warning,
    plan: focused
      ? SIDEBAR_INDICATOR_COLORS.warning
      : SIDEBAR_INDICATOR_COLORS.blue,
    planning: statusDotTokens('planning').color,
    pipeline: row.pipelineStatus
      ? focused && row.pipelineStatus === 'unseen'
        ? SIDEBAR_INDICATOR_COLORS.blue
        : focused && row.pipelineStatus === 'unseen-failure'
          ? OPERATIONAL_STATUS_COLORS.failed.foreground
          : focused && row.pipelineStatus === 'running'
            ? 'fg-primary'
            : pipelineGlyphColorClass(row.pipelineStatus)
      : 'fg-tertiary',
    terminal: row.terminalStatus
      ? terminalStatusColorClass(row.terminalStatus)
      : 'fg-tertiary',
    split: row.splitStatus
      ? splitStatusColorClass(row.splitStatus)
      : 'fg-tertiary',
    watchers: SIDEBAR_INDICATOR_COLORS.blue,
    scheduled: SIDEBAR_INDICATOR_COLORS.blue,
    health: SIDEBAR_INDICATOR_COLORS.destructive,
    done: statusDotTokens('done').color,
  };
  const indicators: {
    id: string;
    label: string;
    icon: ReactNode;
    detail?: string;
  }[] = [];
  const add = (
    id: string,
    label: string,
    icon: ReactNode,
    detail?: string,
  ): void => {
    indicators.push({ id, label, icon, detail });
  };
  if (row.hasPendingQuestion)
    add('question', 'Question waiting', <QuestionMarkIcon size={14} />);
  if (row.hasPendingToolApproval)
    add('approval', 'Approval needed', <PlanMapIcon size="sm" />);
  if (row.hasWaitingDecision)
    add('decision', WAITING_DECISION_LABEL, <RaisedHandIcon size="sm" />);
  if (row.awaitingApproval)
    add('plan', 'Review plan', <PlanMapIcon size="sm" />);
  else if (row.uiStatus === 'planning' && row.pipelineStatus !== 'paused')
    add('planning', 'Planning', <PlanMapIcon size="sm" />);
  const setupPhase = presentedSetupPhase(row.setupPhase, row.healthIssue);
  if (setupPhase && setupPhase !== 'idle') {
    const labels: Record<Exclude<WorktreeSetupPhase, 'idle'>, string> = {
      'git-pending': 'Running setup',
      'running-setup': 'Running setup',
      'running-teardown': 'Running teardown',
      'running-archive': 'Archiving',
      creating: 'Creating task',
    };
    add('setup', labels[setupPhase], <TimeFliesIcon size={14} />);
  } else if (row.hasMismatch || row.healthIssue) {
    add(
      'health',
      row.healthIssue?.reason ?? 'Worktree issue',
      <WarningIcon size={14} />,
    );
  }
  if (row.pipelineStatus)
    add(
      'pipeline',
      pipelineStatusAriaLabel(row.pipelineStatus),
      <PipelineIcon size={14} />,
    );
  if (row.terminalStatus)
    add(
      'terminal',
      terminalStatusAriaLabel(row.terminalStatus),
      <TerminalIcon size={14} />,
    );
  if (row.scriptStatus)
    add('scripts', scriptStatusAriaLabel(), <RocketLaunchIcon size={14} />);
  if (row.hookStatus)
    add('hooks', hookStatusAriaLabel(), <HookIcon size={14} />);
  if (row.graphBuildStatus)
    add('graph', 'Updating project graph', <GraphIcon size={14} />);
  if (row.splitStatus)
    add(
      'split',
      splitStatusAriaLabel(row.splitStatus),
      <SplitPrIcon size={14} />,
      row.splitStatusMessage,
    );
  if (row.hasIdleWatcherChats)
    add('watchers', 'Watchers active', <AppAdvisorWatcherIcon size="sm" />);
  if (row.hasScheduledMessages)
    add('scheduled', 'Scheduled messages', <TimeFliesIcon size={14} />);
  if (row.isDiscovering)
    add('discovery', 'Discovering environment', <TimeFliesIcon size={14} />);
  if (row.isCreatingPr && !row.lastKnownPrStatus)
    add(
      'creating-pr',
      'Creating pull request',
      <GitPullRequestIcon size={14} />,
    );
  if (row.prMergingSlot != null && !row.lastKnownPrStatus)
    add('merging-pr', 'Merging pull request', <GitMergeIcon size={14} />);
  if (
    !row.lastKnownPrStatus &&
    (row.runtimeState === 'done' || row.uiStatus === 'done')
  )
    add('done', row.doneLabel ?? 'Done', <DoneCheckIcon size="sm" />);
  if (row.runtimeState === 'archived')
    add('archived', 'Archived', <FolderIcon size={14} />);
  if (row.pinnedToTop) add('pinned', 'Pinned', <PinFilledIcon size={14} />);
  if (row.sharedWithTeammates)
    add('shared', 'Shared with teammates', <ShareIcon size={14} />);
  const depth = row.depthBadge?.depth ?? row.nestedChildDepth;
  if (depth !== undefined)
    add('depth', `Stack depth ${depth}`, <GitForkIcon size={14} />);
  if (indicators.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-2.5"
      data-testid="worktree-row-preview-indicators"
    >
      <div
        aria-hidden="true"
        className="h-[var(--border-hairline)] shrink-0 bg-line-quaternary"
      />
      {indicators.map(({ id, label, icon, detail }) => (
        <WorktreeRowPreviewLine
          key={id}
          icon={icon}
          label={label}
          detail={detail}
          testId={`worktree-row-preview-status-${id}`}
          iconColorClass={iconColors[id]}
          wrapLabel
        />
      ))}
    </div>
  );
}

function WorktreeRowPreviewCard({
  title,
  branchName,
  worktreeId,
  baseBranch,
  projectName,
  projectIcon,
  lastActivityAt,
  pr,
  diffStats,
  row,
}: {
  row: WorktreeRowProps;
  title: string;
  branchName?: string;
  worktreeId?: string;
  baseBranch?: string;
  projectName?: string;
  projectIcon?: ReactNode;
  lastActivityAt?: string | number;
  pr?: WorktreeRowPrStatus;
  diffStats?: WorktreeRowDiffStats;
}): JSX.Element {
  const now = useMinuteClock();
  const insertions = diffStats?.insertions ?? 0;
  const deletions = diffStats?.deletions ?? 0;
  const hasChanges = insertions > 0 || deletions > 0;
  const prGlyphStatus = pr
    ? { ...pr, checkStatus: pr.ciStatus ?? pr.checkStatus }
    : undefined;
  const PrIcon = prGlyphStatus
    ? PR_STATUS_ICONS[prStatusIconKind(prGlyphStatus)]
    : null;
  const prText =
    pr?.title?.trim() || pr?.label || (pr ? 'Pull request' : undefined);
  const prChecksRunning =
    pr?.state === 'open' &&
    !pr.hasConflicts &&
    !isPrStatusInMergeQueue(pr) &&
    (pr.ciStatus ?? pr.checkStatus) === 'pending';
  const prChecksPassing = prHasSuccessIndicator(pr);
  const prDone =
    pr?.state === 'open' &&
    !pr.hasConflicts &&
    !isPrStatusInMergeQueue(pr) &&
    (row.runtimeState === 'done' || row.uiStatus === 'done');
  const branchIdFallback =
    row.worktreeIdSlot !== null &&
    typeof worktreeId === 'string' &&
    worktreeId.trim().length > 0 &&
    !isWorktreeUuid(worktreeId)
      ? worktreeId
      : undefined;
  const branch = branchName?.trim() ? branchName : branchIdFallback;
  const base = baseBranch?.trim();
  return (
    <div className="flex select-text flex-col gap-2.5 text-xs">
      <div className="flex items-start gap-3">
        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <span
            className={`${REPLAY_MASK_CLASS} max-w-full break-words font-medium fg-primary`}
          >
            {title}
          </span>
          {hasChanges && (
            <GroupedDiffStats
              insertions={insertions}
              deletions={deletions}
              testId="worktree-row-preview-diff"
            />
          )}
        </span>
        {lastActivityAt !== undefined && (
          <span className="inline-flex h-4.5 shrink-0 items-center tabular-nums fg-tertiary">
            {formatCompactAge(lastActivityAt, now)}
          </span>
        )}
      </div>
      {(projectName || branch || (pr && PrIcon && prText)) && (
        <div
          aria-hidden="true"
          className="-my-0.5 h-[var(--border-hairline)] shrink-0 bg-line-quaternary"
          data-testid="worktree-row-preview-divider"
        />
      )}
      {projectName && (
        <WorktreeRowPreviewLine
          icon={projectIcon ?? <FolderIcon size={14} />}
          label={projectName}
          testId="worktree-row-preview-project"
          maskLabel
        />
      )}
      {branch && (
        <WorktreeRowPreviewLine
          icon={<BranchIcon size={14} />}
          label={branch}
          testId="worktree-row-preview-branch"
          maskLabel
        />
      )}
      {base && base !== branch && (
        <WorktreeRowPreviewLine
          icon={<GitForkIcon size={14} />}
          label={`from ${base}`}
          testId="worktree-row-preview-base"
        />
      )}
      {pr && prGlyphStatus && PrIcon && prText && (
        <WorktreeRowPreviewLine
          icon={
            <span
              className={`relative inline-flex ${prChecksPassing ? 'fg-success' : prStatusColorClass(prGlyphStatus, 'fg-tertiary')}`}
              data-testid={
                prChecksPassing
                  ? 'worktree-row-preview-pr-checks-passing'
                  : undefined
              }
            >
              {prChecksPassing ? (
                <CircleCheckIcon size={14} />
              ) : (
                <PrIcon size={14} />
              )}
              {prChecksRunning && (
                <span className="absolute -right-0.5 -bottom-0.5 inline-flex rounded-full bg-quaternary p-px">
                  <CometSpinner
                    sizePx={8}
                    tone="primary"
                    dataTestId="worktree-row-preview-pr-checks-running"
                  />
                </span>
              )}
              {prDone && !prChecksRunning && !prChecksPassing && (
                <span
                  className={`absolute -right-0.5 -bottom-0.5 inline-flex rounded-full bg-quaternary p-px ${STATUS_GLYPHS.done.ink}`}
                  data-testid="worktree-row-preview-pr-done"
                >
                  <DoneCheckIcon size="sm" />
                </span>
              )}
            </span>
          }
          label={prText}
          detail={previewPrDetail(pr, row)}
          testId="worktree-row-preview-pr"
        />
      )}
      {pr?.state === 'open' &&
        ['pending', 'passing', 'failing'].includes(
          pr.ciStatus ?? pr.checkStatus ?? '',
        ) && (
          <span className="sr-only">
            Checks {ciStatusLabel(pr.ciStatus ?? pr.checkStatus).toLowerCase()}
          </span>
        )}
      <WorktreeRowPreviewIndicators row={row} />
    </div>
  );
}

function WorktreeRowWithPreview(
  props: WorktreeRowProps,
  ref: ForwardedRef<HTMLDivElement>,
): JSX.Element {
  const [pressed, setPressed] = useState(false);
  const [menuActive, setMenuActive] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const { hoverPreview } = props;
  const hasPreview = hoverPreview !== undefined;
  useLayoutEffect(() => {
    const node = wrapperRef.current;
    setMenuActive(node?.querySelector('[data-row-menu-active]') != null);
  });
  useLayoutEffect(() => {
    const node = wrapperRef.current;
    if (!hasPreview || !node) return undefined;
    const observer = new MutationObserver((): void =>
      setMenuActive(node.querySelector('[data-row-menu-active]') !== null),
    );
    observer.observe(node, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-row-menu-active'],
    });
    return (): void => observer.disconnect();
  }, [hasPreview]);
  const [frameFocused, setFrameFocused] = useState(false);
  useEffect(() => {
    const frame = wrapperRef.current?.closest<HTMLElement>(
      '[data-sidebar-row-frame]',
    );
    if (!hasPreview || !frame) return undefined;
    trackInputModality(frame.ownerDocument);
    const view = frame.ownerDocument.defaultView ?? window;
    let timer: number | undefined;
    const handleFocus = (): void => {
      if (!wasFocusVisible(frame)) return;
      timer = view.setTimeout(
        (): void => setFrameFocused(true),
        ITEM_PREVIEW_OPEN_DELAY_MS,
      );
    };
    const handleBlur = (): void => {
      view.clearTimeout(timer);
      setFrameFocused(false);
    };
    frame.addEventListener('focus', handleFocus);
    frame.addEventListener('blur', handleBlur);
    return (): void => {
      view.clearTimeout(timer);
      frame.removeEventListener('focus', handleFocus);
      frame.removeEventListener('blur', handleBlur);
    };
  }, [hasPreview]);
  if (!hoverPreview) return <WorktreeRowBase {...props} ref={ref} />;
  const badgePopoverOpen = [
    props.pipelinePopoverSlot,
    props.terminalPopoverSlot,
    props.scriptPopoverSlot,
    props.hookPopoverSlot,
    props.approvalPopoverSlot,
    props.unreadPopoverSlot,
    props.toolApprovalPopoverSlot,
    props.watcherPopoverSlot,
    props.scheduledMessagesPopoverSlot,
  ].some((slot) => slot != null);
  return (
    <HoverCard
      content={
        <WorktreeRowPreviewCard
          row={props}
          title={props.branchLabel}
          branchName={props.branchName}
          worktreeId={props.worktreeId}
          baseBranch={hoverPreview.baseBranch}
          projectName={hoverPreview.projectName}
          projectIcon={hoverPreview.projectIcon}
          lastActivityAt={props.lastActivityAt}
          pr={props.lastKnownPrStatus}
          diffStats={props.diffStats}
        />
      }
      dataTestId="worktree-row-preview"
      openDelay={ITEM_PREVIEW_OPEN_DELAY_MS}
      open={frameFocused ? true : undefined}
      onOpenChange={(open): void => {
        if (!open) setFrameFocused(false);
      }}
      dismissOnEscape
      suppressed={pressed || menuActive || badgePopoverOpen}
      preferRightPlacement
      rightPlacementAlign="start"
      interactive
      containEvents
      openOnTriggerKey={false}
      {...PREVIEW_CARD_SURFACE}
      surfaceClassName="max-h-[calc(100vh-2rem)] overflow-y-auto"
      triggerWrapperClassName="w-full min-w-0 align-top"
    >
      <div
        ref={wrapperRef}
        className="w-full min-w-0"
        onMouseLeave={(): void => setPressed(false)}
        onPointerDownCapture={(): void => setPressed(true)}
        onContextMenuCapture={(): void => setPressed(true)}
      >
        <WorktreeRowBase {...props} ref={ref} />
      </div>
    </HoverCard>
  );
}

export const WorktreeRow = memo(
  forwardRef<HTMLDivElement, WorktreeRowProps>(WorktreeRowWithPreview),
);
WorktreeRow.displayName = 'WorktreeRow';
