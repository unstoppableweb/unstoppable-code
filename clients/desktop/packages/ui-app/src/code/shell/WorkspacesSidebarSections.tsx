'use client';

import {
  isPairedComputerId,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import {
  requestArchiveRecoveryReview,
  useArchiveRecoveryWorkspaceIds,
} from '@canopy/app-state';
import { SidebarGroupStrip } from '@canopy/ui-shared/components';
import { useSidebarAutoDelete } from './SidebarAutoDelete';
import {
  CodeSidebarItemGroups,
  codeSidebarItemGroupRowMenu,
  type CodeSidebarItemGroupCommands,
  type CodeSidebarItemGroupEditorHandle,
} from './sidebar/CodeSidebarItemGroups';
import {
  applySidebarItemGroupLocalCollapse,
  buildSidebarItemGroupBlocks,
  currentSidebarItemGroupLocalCollapse,
  type SidebarItemGroupBlock,
  type SidebarItemGroupLocalCollapse,
} from './sidebar/sidebar-item-groups-model';
import {
  SidebarDropLine,
  SidebarNestingRail,
  MenuItem,
  MenuItemIcon,
  Dot,
  SidebarItemGroupHeader,
  sidebarItemGroupColor,
  type WorktreeMenuItem,
} from '@canopy/ui-shared/components';
import {
  ProjectAvatarBadge,
  ProjectListPagination,
} from '@canopy/ui-shared/components';
import { useProjectListPagination } from './sidebar/useProjectListPagination';
import {
  createStableRowElements,
  StableRowElementsContext,
} from './sidebar/stable-row-elements';
import {
  SidebarRowsList,
  type SidebarRowListPosition,
} from './sidebar/WindowedSidebarRows';
import {
  PendingProjectRows,
  type SidebarPendingProject,
} from './PendingProjectRow';
import {
  UnavailableProjectRows,
  type SidebarUnavailableProject,
} from './UnavailableProjectRow';
import {
  canDragSidebarRow,
  toRecencyMs,
  type SidebarSortMode,
} from './sidebar/sidebar-ordering';

import {
  Fragment,
  useContext,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type JSX,
  type ReactNode,
} from 'react';
import {
  WorkspaceDropIndicatorContext,
  WorkspaceSortableStateContext,
} from './sortable-state-context';
import { useSidebarDragFrame } from './sidebar-drag';
import type {
  CanopyCapabilities,
  WorktreeCreateOptions,
  WorktreeCreateResult,
  WorktreeRemovalCapability,
} from '@canopy/app-core';
import {
  AgentStateGlyph,
  HiddenItemsRow,
  LoadingSpinner,
  openWorktreeActionsMenuAt,
  PIPELINE_POPOVER_HIDE_DELAY_MS,
  WorkspaceSectionHeader,
  type WorkspaceSectionHeaderContextAction,
  workspaceChildUnitLabel,
  SIDEBAR_ROW_TEXT_INSET_CLASSNAME,
  WorktreeRow,
  type WorktreeRowProps,
  type WorktreeRowPrStatus,
  type WorktreeRowDepthBadge,
  type WorktreeSetupPhase,
} from '@canopy/ui-shared/components';
import { ArchiveIcon, ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { WORKTREE_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  collectBranchGroupingDescendantIds as collectDescendants,
  computeBranchGroups,
  type BranchGroupingNode,
  type BranchGroupingState,
} from '@canopy/protocol';
import {
  scheduleStickyCollapseScrollAdjust,
  SidebarList,
  SidebarRowFrame,
  SidebarSection,
  WorkspaceStickyPins,
} from './sidebar';
import {
  type PendingWorktreeCreate,
  type WorkspaceSectionsSnapshot,
  type WorktreeRuntimeProjection,
  claimPendingWorktree,
  isPendingCreateRow,
  mergePendingCreateRows,
  partitionWorkspaces,
  partitionWorktrees,
  pendingCreateBackstop,
  pendingCreateDeadline,
  pendingCreateRowId,
  pendingCreateTarget,
  projectWorktreeRuntime,
  rollUpPendingQuestionWorktreeKeys,
  withPendingGroupMember,
  workspaceWorktreeIds,
  workspaceWorktreeNames,
  worktreeRowKey,
  type SidebarProjectOrdering,
} from './workspace-sections-model';
import {
  deriveWorkspaceBackend,
  deriveWorktreeUiStatus,
  sidebarRowLabel,
  workspaceLayout,
} from './worktree-status';
import type { SnapshotWorkspace, SnapshotWorktree } from './worktree-status';
import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import { workspaceColor, workspaceKind } from './sidebar-model';
import { isMacPlatform } from '../../find/shortcut-target';
import {
  resolveSelectionClick,
  focusSelectionRow,
  resolveSelectionKey,
  shiftMouseDownSuppressesTextSelection,
} from '@canopy/ui-shared/lib/sidebar-row-selection-gestures';
import {
  worktreeSelectionRowsFor,
  type WorktreeMultiSelectBinding,
} from './sidebar/use-sidebar-worktree-bulk';
import type { WorkEntryMultiSelectBinding } from './sidebar/use-sidebar-work-entry-bulk';
import { sidebarSectionAtRest } from './sidebar/sidebar-section-rest';
import {
  SIDEBAR_SELECTION_ROW_ATTR,
  type SidebarSelectionRow,
} from './sidebar/sidebar-row-selection';

export interface SidebarAdditionalProject {
  readonly localId: string;
  readonly node: ReactNode;
}

export type WorkspacesSidebarSelection =
  | { readonly kind: 'workspace'; readonly workspaceLocalId: string }
  | {
      readonly kind: 'worktree';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
    }
  | null;

export interface WorkspaceSectionSlotContext {
  readonly workspace: SnapshotWorkspace;
  readonly selected: boolean;
  readonly hidden: boolean;
  readonly sortable: boolean;
  readonly collapsed: boolean;
  readonly testIdSuffix?: string;
}

export interface CoworkWorkspaceSlotContext extends WorkspaceSectionSlotContext {
  readonly index: number;
  readonly hasFollowingWorkspace: boolean;
  readonly onSelect?: () => void;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly workEntryMultiSelect?: WorkEntryMultiSelectBinding;
}

export interface WorktreeRowSlotContext {
  readonly itemGroupMenuItems?: WorktreeMenuItem[];
  readonly workspace: SnapshotWorkspace;
  readonly worktree: SnapshotWorktree;
  readonly selected: boolean;
  readonly hidden: boolean;
  readonly sortable: boolean;
  readonly worktreeRemoval: WorktreeRemovalCapability | undefined;
  readonly groupingState?: BranchGroupingState;
  readonly groupingContainerId?: string;
  readonly structuralDescendantIds?: readonly string[];
  readonly pinnedSurface?: 'pin-top' | 'pin-bottom' | 'sticky-slot';
}

const WORKTREE_ROW_OVERRIDE_KEYS = [
  'uiStatus',
  'setupPhase',
  'creationFailure',
  'statusModel',
  'lastActivityAt',
  'runtimeState',
  'isStreaming',
  'backgroundTasks',
  'awaitingApproval',
  'hasPendingQuestion',
  'hasPendingToolApproval',
  'hasWaitingDecision',
  'hasUnread',
  'hasIdleWatcherChats',
  'hasScheduledMessages',
  'splitStatus',
  'splitStatusMessage',
  'pipelineStatus',
  'scriptStatus',
  'hookStatus',
  'graphBuildStatus',
  'lastKnownPrStatus',
  'doneLabel',
  'isCreatingPr',
  'prCreatingSlot',
  'prMergingSlot',
  'diffStats',
  'branchLabel',
  'branchName',
  'hasMismatch',
  'trailingIconSlot',
  'unavailable',
  'approvalPopoverSlot',
  'unreadPopoverSlot',
  'toolApprovalPopoverSlot',
  'watcherPopoverSlot',
  'scheduledMessagesPopoverSlot',
  'scriptPopoverSlot',
  'hookPopoverSlot',
  'onApprovalIconMouseEnter',
  'onApprovalIconMouseLeave',
  'onApprovalIconFocus',
  'onApprovalIconBlur',
  'onApprovalIconKeyDown',
  'onToolApprovalIconMouseEnter',
  'onToolApprovalIconMouseLeave',
  'onToolApprovalIconFocus',
  'onToolApprovalIconBlur',
  'onToolApprovalIconKeyDown',
  'onUnreadIconMouseEnter',
  'onUnreadIconMouseLeave',
  'onUnreadIconFocus',
  'onUnreadIconBlur',
  'onUnreadIconKeyDown',
  'onWatcherIconMouseEnter',
  'onWatcherIconMouseLeave',
  'onWatcherIconFocus',
  'onWatcherIconBlur',
  'onWatcherIconKeyDown',
  'onScheduledMessagesIconMouseEnter',
  'onScheduledMessagesIconMouseLeave',
  'onScheduledMessagesIconFocus',
  'onScheduledMessagesIconBlur',
  'onScheduledMessagesIconKeyDown',
  'onScriptIconMouseEnter',
  'onScriptIconMouseLeave',
  'onScriptIconFocus',
  'onScriptIconBlur',
  'onScriptIconKeyDown',
  'onHookIconMouseEnter',
  'onHookIconMouseLeave',
  'onHookIconFocus',
  'onHookIconBlur',
  'onHookIconKeyDown',
  'creatorSlot',
  'held',
] as const;

export type WorktreeRowOverrideKey =
  (typeof WORKTREE_ROW_OVERRIDE_KEYS)[number];

export type WorktreeRowOverrides = Partial<
  Pick<WorktreeRowProps, WorktreeRowOverrideKey>
>;

function copyWorktreeRowOverrideKey<K extends WorktreeRowOverrideKey>(
  target: WorktreeRowOverrides,
  source: WorktreeRowOverrides,
  key: K,
): void {
  if (key in source) {
    target[key] = source[key];
  }
}

export function pickWorktreeRowOverrides(
  overrides: WorktreeRowOverrides,
): WorktreeRowOverrides {
  const picked: WorktreeRowOverrides = {};
  for (const key of WORKTREE_ROW_OVERRIDE_KEYS) {
    copyWorktreeRowOverrideKey(picked, overrides, key);
  }
  return picked;
}

function maskMutedWorktreeRowOverrides(
  overrides: WorktreeRowOverrides,
  rowProps: ComponentProps<typeof WorktreeRow>,
  spaceMuted: boolean,
): WorktreeRowOverrides {
  if (!spaceMuted) return overrides;
  const pipelineStatus =
    overrides.pipelineStatus === 'unseen'
      ? undefined
      : overrides.pipelineStatus;
  return {
    ...overrides,
    ...('hasUnread' in overrides ? { hasUnread: undefined } : {}),
    ...('pipelineStatus' in overrides ? { pipelineStatus } : {}),
    ...(overrides.uiStatus === 'unread'
      ? {
          uiStatus: deriveWorktreeUiStatus({
            isStreaming: overrides.isStreaming ?? rowProps.isStreaming,
            isRunningRun: rowProps.isRunningRun,
            awaitingApproval:
              overrides.awaitingApproval ?? rowProps.awaitingApproval,
            pipelineStatus:
              'pipelineStatus' in overrides
                ? pipelineStatus
                : rowProps.pipelineStatus,
          }),
        }
      : {}),
  };
}

export type UseWorktreeRowOverrides = (
  context: WorktreeRowSlotContext,
) => WorktreeRowOverrides | undefined;

function pairedItemGroupBlocks(
  rows: readonly SnapshotWorktree[],
  groups: readonly SidebarItemGroup[],
  selectedId: string | undefined,
): SidebarItemGroupBlock[] {
  const computerOf = (id: string): string =>
    parseAuthorityQualifiedId(id)?.authorityId ?? '';
  const computers: string[] = [];
  for (const id of [
    ...rows.map((row) => row.localId),
    ...groups.map((group) => group.id),
  ]) {
    const computer = computerOf(id);
    if (!computers.includes(computer)) computers.push(computer);
  }
  return computers.flatMap((computer) =>
    buildSidebarItemGroupBlocks(
      rows
        .filter((row) => computerOf(row.localId) === computer)
        .map((row) => ({
          rootId: row.localId,
          itemIds: [row.localId],
          pinned: row.pinned === true,
        })),
      groups.filter((group) => computerOf(group.id) === computer),
      'manual',
      selectedId,
    ),
  );
}

const NO_LOCAL_COLLAPSE: SidebarItemGroupLocalCollapse = new Map();

const pairedCollapseKey = (
  workspaceLocalId: string,
  computer: string,
): string => `${workspaceLocalId}\n${computer}`;

function pairedCollapseOf(
  held: ReadonlyMap<string, SidebarItemGroupLocalCollapse>,
  workspaceLocalId: string,
  computer: string,
  commands: CodeSidebarItemGroupCommands | undefined,
): SidebarItemGroupLocalCollapse {
  return commands?.update === undefined
    ? (held.get(pairedCollapseKey(workspaceLocalId, computer)) ??
        NO_LOCAL_COLLAPSE)
    : NO_LOCAL_COLLAPSE;
}

function pairedShownBlocks(
  blocks: readonly SidebarItemGroupBlock[],
  collapseOf: (computer: string) => SidebarItemGroupLocalCollapse,
  selectedId: string | undefined,
): SidebarItemGroupBlock[] {
  const byComputer = new Map<string, SidebarItemGroupBlock[]>();
  for (const block of blocks) {
    const computer = parseAuthorityQualifiedId(block.id)?.authorityId ?? '';
    const list = byComputer.get(computer);
    if (list) list.push(block);
    else byComputer.set(computer, [block]);
  }
  return Array.from(byComputer, ([computer, list]) =>
    applySidebarItemGroupLocalCollapse(
      list,
      currentSidebarItemGroupLocalCollapse(collapseOf(computer), list),
      selectedId,
    ),
  ).flat();
}

const splitPairedCollapseKey = (
  key: string,
): { workspaceLocalId: string; computer: string } => {
  const split = key.lastIndexOf('\n');
  return {
    workspaceLocalId: key.slice(0, split),
    computer: key.slice(split + 1),
  };
};

function heldPairedCollapseApplies(
  held: { readonly base: SidebarItemGroup },
  group: SidebarItemGroup | undefined,
  editable: boolean,
): boolean {
  return !editable && group === held.base;
}

function allowedPairedCollapse(
  held: ReadonlyMap<string, SidebarItemGroupLocalCollapse>,
  workspaces: readonly SnapshotWorkspace[],
  editable: ReadonlySet<string>,
): ReadonlyMap<string, SidebarItemGroupLocalCollapse> {
  let changed = false;
  const next = new Map<string, SidebarItemGroupLocalCollapse>();
  for (const [key, collapse] of held) {
    const groups =
      workspaces.find(
        (workspace) =>
          workspace.localId === splitPairedCollapseKey(key).workspaceLocalId,
      )?.itemGroups ?? [];
    const kept = [...collapse].filter(([id, value]) =>
      heldPairedCollapseApplies(
        value,
        groups.find((group) => group.id === id),
        editable.has(key),
      ),
    );
    if (kept.length !== collapse.size) changed = true;
    if (kept.length > 0) next.set(key, new Map(kept));
  }
  return changed ? next : held;
}

function pairedRowsHiddenByGroups(
  workspace: SnapshotWorkspace,
  pinned: ReadonlySet<string>,
  held: ReadonlyMap<string, SidebarItemGroupLocalCollapse>,
  editable: ReadonlySet<string>,
  selectedId: string | undefined,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  const claimed = new Set<string>();
  for (const group of workspace.itemGroups ?? []) {
    if (!isPairedComputerId(group.id)) continue;
    const computer = parseAuthorityQualifiedId(group.id)?.authorityId ?? '';
    const key = pairedCollapseKey(workspace.localId, computer);
    const local = held.get(key)?.get(group.id);
    const collapsed =
      local !== undefined &&
      heldPairedCollapseApplies(local, group, editable.has(key))
        ? local.collapsed
        : group.collapsed;
    for (const id of group.memberIds) {
      if (
        claimed.has(id) ||
        parseAuthorityQualifiedId(id)?.authorityId !== computer
      )
        continue;
      claimed.add(id);
      if (collapsed && id !== selectedId && !pinned.has(id)) hidden.add(id);
    }
  }
  return hidden;
}

interface PairedGroupMemberStatus {
  readonly active: boolean;
  readonly unread: boolean;
  readonly backgroundTasks: number;
}

function PairedGroupMemberProbe({
  context,
  useRowOverrides,
  onStatus,
}: {
  readonly context: WorktreeRowSlotContext;
  readonly useRowOverrides: UseWorktreeRowOverrides;
  readonly onStatus: (id: string, status: PairedGroupMemberStatus) => void;
}): null {
  const overrides = useRowOverrides(context);
  const active =
    overrides?.isStreaming === true || overrides?.pipelineStatus === 'running';
  const unread = overrides?.hasUnread === true;
  const backgroundTasks = overrides?.backgroundTasks ?? 0;
  const id = context.worktree.localId;
  useLayoutEffect(() => {
    onStatus(id, { active, unread, backgroundTasks });
  }, [id, active, unread, backgroundTasks, onStatus]);
  return null;
}

interface PairedGroupSummary {
  readonly active: boolean;
  readonly unread: boolean;
  readonly backgroundTasks: number;
}

const NO_PAIRED_GROUP_STATUS: PairedGroupSummary = {
  active: false,
  unread: false,
  backgroundTasks: 0,
};

function PairedGroupProbes({
  contexts,
  useRowOverrides,
  channel,
  blockId,
}: {
  readonly contexts: readonly WorktreeRowSlotContext[];
  readonly useRowOverrides: UseWorktreeRowOverrides;
  readonly channel?: PairedStatusChannel;
  readonly blockId?: string;
}): JSX.Element {
  const [statuses, setStatuses] = useState<
    ReadonlyMap<string, PairedGroupMemberStatus>
  >(() => new Map());
  const onStatus = useCallback(
    (id: string, status: PairedGroupMemberStatus): void => {
      setStatuses((current) => {
        const previous = current.get(id);
        if (
          previous?.active === status.active &&
          previous.unread === status.unread &&
          previous.backgroundTasks === status.backgroundTasks
        )
          return current;
        return new Map(current).set(id, status);
      });
    },
    [],
  );
  const ids = new Set(contexts.map((context) => context.worktree.localId));
  const members = [...statuses].filter(([id]) => ids.has(id));
  const active = members.some(([, status]) => status.active);
  const unread = members.some(([, status]) => status.unread);
  const backgroundTasks = members.reduce(
    (total, [, status]) => total + status.backgroundTasks,
    0,
  );
  useLayoutEffect(() => {
    if (channel && blockId !== undefined)
      channel.set(blockId, { active, unread, backgroundTasks });
  }, [channel, blockId, active, unread, backgroundTasks]);
  useLayoutEffect(
    () => (): void => {
      if (channel && blockId !== undefined) channel.clear(blockId);
    },
    [channel, blockId],
  );
  return (
    <>
      {contexts.map((context) => (
        <PairedGroupMemberProbe
          key={context.worktree.localId}
          context={context}
          useRowOverrides={useRowOverrides}
          onStatus={onStatus}
        />
      ))}
      {channel === undefined && (
        <PairedGroupIndicator summary={{ active, unread, backgroundTasks }} />
      )}
    </>
  );
}

function PairedGroupIndicator({
  summary,
}: {
  readonly summary: PairedGroupSummary;
}): JSX.Element | null {
  return summary.active ? (
    <span aria-label="Active work in group">
      <LoadingSpinner sizePx={14} decorative />
    </span>
  ) : summary.unread ? (
    <Dot tone="unread" label="Unread work in group" />
  ) : summary.backgroundTasks > 0 ? (
    <AgentStateGlyph
      state="background"
      backgroundTasks={summary.backgroundTasks}
    />
  ) : null;
}

function PairedGroupStatus({
  contexts,
  useRowOverrides,
}: {
  readonly contexts: readonly WorktreeRowSlotContext[];
  readonly useRowOverrides: UseWorktreeRowOverrides;
}): JSX.Element {
  return (
    <PairedGroupProbes contexts={contexts} useRowOverrides={useRowOverrides} />
  );
}

interface PairedStatusChannel {
  readonly get: () =>
    | { readonly blockId: string; readonly summary: PairedGroupSummary }
    | undefined;
  readonly set: (blockId: string, summary: PairedGroupSummary) => void;
  readonly clear: (blockId: string) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createPairedStatusChannel(): PairedStatusChannel {
  let value:
    | { readonly blockId: string; readonly summary: PairedGroupSummary }
    | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (blockId, summary): void => {
      if (
        value?.blockId === blockId &&
        value.summary.active === summary.active &&
        value.summary.unread === summary.unread &&
        value.summary.backgroundTasks === summary.backgroundTasks
      )
        return;
      value = { blockId, summary };
      for (const listener of listeners) listener();
    },
    clear: (blockId): void => {
      if (value?.blockId !== blockId) return;
      value = undefined;
      for (const listener of listeners) listener();
    },
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

function SharedPairedGroupIndicator({
  channel,
  blockId,
}: {
  readonly channel: PairedStatusChannel;
  readonly blockId: string;
}): JSX.Element | null {
  const value = useSyncExternalStore(
    channel.subscribe,
    channel.get,
    channel.get,
  );
  return (
    <PairedGroupIndicator
      summary={
        value?.blockId === blockId ? value.summary : NO_PAIRED_GROUP_STATUS
      }
    />
  );
}

function useNoWorktreeRowOverrides(): WorktreeRowOverrides | undefined {
  return undefined;
}

export interface WorktreeActionsSlot {
  readonly node: ReactNode;
  readonly buttonCount: number;
  readonly archiveAfterPin?: boolean;
}

export interface WorkspaceDndWrapperContext {
  readonly workspace: SnapshotWorkspace;
  readonly hidden: boolean;
  readonly sortable: boolean;
}

export interface WorktreeDndWrapperContext {
  readonly workspace: SnapshotWorkspace;
  readonly worktrees: readonly SnapshotWorktree[];
  readonly sortable: boolean;
  readonly sortableWorktreeIds: readonly string[];
  readonly containerByWorktreeId?: ReadonlyMap<string, string>;
  readonly renderDragPreview?: (worktreeLocalId: string) => ReactNode;
}

export interface WorkspaceBranchGrouping {
  readonly defaultBranches: ReadonlySet<string>;
  readonly groupingEnabled: boolean;
  readonly baseBranchByWorktreeId: ReadonlyMap<
    string,
    string | null | undefined
  >;
  readonly overrideByWorktreeId?: ReadonlyMap<
    string,
    'group' | 'ungroup' | null | undefined
  >;
  readonly retainedParentByWorktreeId?: ReadonlyMap<
    string,
    string | null | undefined
  >;
}

const SELECTION_FOCUS_FRAMES = 3;

const REVEAL_STILL_FRAMES = 3;
const REVEAL_SETTLE_FRAMES = 30;

function placeInScroller(
  element: HTMLElement,
): { readonly place: number; readonly scrollTop: number } | null {
  const scroller = scrollerOf(element);
  if (scroller === null) return null;
  return {
    place:
      element.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop,
    scrollTop: scroller.scrollTop,
  };
}
function inScrollerView(element: HTMLElement): boolean {
  const scroller = scrollerOf(element);
  if (scroller === null) return true;
  const view = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
}
function scrollerOf(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  let scroller = element.parentElement;
  while (
    scroller !== null &&
    !/auto|scroll/.test(view?.getComputedStyle(scroller).overflowY ?? '')
  )
    scroller = scroller.parentElement;
  return scroller;
}

export interface WorkspaceDialogTriggerContext {
  readonly workspace: SnapshotWorkspace;
  readonly canOpenSettings: boolean;
}

export interface WorkspaceHeaderEmphasis {
  readonly forceShowControls?: boolean;
  readonly addAnchor?: string;
  readonly addLocked?: boolean;
}

export interface WorkspaceContextMenuSlotContext {
  readonly workspace: SnapshotWorkspace;
  readonly close: () => void;
}

export type WorktreeDialogTriggerContext = WorktreeRowSlotContext;

export interface WorktreePopoverSlotContext extends WorktreeRowSlotContext {
  readonly anchorRect: DOMRect | null;
  readonly onPopoverMouseEnter: () => void;
  readonly onPopoverMouseLeave: () => void;
}

export interface WorktreePipelinePopoverSlotContext extends WorktreePopoverSlotContext {
  readonly pipelineStatus: WorktreeRowProps['pipelineStatus'];
  readonly popoverListId: string;
  readonly onPopoverFocus: () => void;
  readonly onPopoverBlur: () => void;
  readonly onPopoverDismiss: () => void;
  readonly onPopoverListReady: (list: HTMLElement) => void;
}

interface PopoverWorktreeRowProps {
  readonly rowContext: WorktreeRowSlotContext;
  readonly rowProps: ComponentProps<typeof WorktreeRow>;
  readonly useRowOverrides?: UseWorktreeRowOverrides;
  readonly spaceMuted?: boolean;
  readonly renderPipelinePopover?: (
    context: WorktreePipelinePopoverSlotContext,
  ) => ReactNode;
  readonly onPipelineBadgeClick?: () => void;
  readonly renderTerminalPopover?: (
    context: WorktreePopoverSlotContext,
  ) => ReactNode;
}

const PopoverWorktreeRow = memo(function PopoverWorktreeRow({
  rowContext,
  rowProps,
  useRowOverrides = useNoWorktreeRowOverrides,
  spaceMuted = false,
  renderPipelinePopover,
  onPipelineBadgeClick,
  renderTerminalPopover,
}: PopoverWorktreeRowProps): JSX.Element {
  const autoDelete = useSidebarAutoDelete({
    workspaceId: rowContext.workspace.localId,
    targetId: rowContext.worktree.localId,
    name: sidebarRowLabel(rowContext.workspace, rowContext.worktree),
  });

  const overrides = useRowOverrides(rowContext);
  const pickedOverrides = useMemo(
    (): WorktreeRowOverrides =>
      overrides ? pickWorktreeRowOverrides(overrides) : {},
    [overrides],
  );
  const safeOverrides = maskMutedWorktreeRowOverrides(
    pickedOverrides,
    rowProps,
    spaceMuted,
  );
  const [pipelineAnchorRect, setPipelineAnchorRect] = useState<DOMRect | null>(
    null,
  );
  const [terminalAnchorRect, setTerminalAnchorRect] = useState<DOMRect | null>(
    null,
  );
  const rowElements = useContext(StableRowElementsContext);
  const [, renderWithList] = useReducer((count: number) => count + 1, 0);
  const popoverOpen =
    pipelineAnchorRect !== null || terminalAnchorRect !== null;
  useEffect(
    () => (popoverOpen ? rowElements?.afterRender(renderWithList) : undefined),
    [popoverOpen, rowElements],
  );
  const pipelineEnabled = renderPipelinePopover !== undefined;
  const terminalEnabled = renderTerminalPopover !== undefined;
  const pipelinePopoverListId = useId();

  const pipelineHideTimerRef = useRef<number | null>(null);
  const pipelineFocusWithinRef = useRef(false);
  const pipelineBadgeRef = useRef<HTMLElement | null>(null);
  const suppressNextPipelineFocusRef = useRef(false);
  const pipelinePendingListFocusRef = useRef(false);
  const cancelPipelineHide = useCallback((): void => {
    if (pipelineHideTimerRef.current !== null) {
      window.clearTimeout(pipelineHideTimerRef.current);
      pipelineHideTimerRef.current = null;
    }
  }, []);
  const hidePipelineNow = useCallback((): void => {
    pipelinePendingListFocusRef.current = false;
    cancelPipelineHide();
    setPipelineAnchorRect(null);
  }, [cancelPipelineHide]);
  const schedulePipelineHide = useCallback((): void => {
    cancelPipelineHide();
    pipelineHideTimerRef.current = window.setTimeout((): void => {
      pipelineHideTimerRef.current = null;
      if (pipelineFocusWithinRef.current) return;
      pipelinePendingListFocusRef.current = false;
      setPipelineAnchorRect(null);
    }, PIPELINE_POPOVER_HIDE_DELAY_MS);
  }, [cancelPipelineHide]);
  const showPipelineAnchor = useCallback(
    (element: HTMLElement): void => {
      pipelineBadgeRef.current = element;
      cancelPipelineHide();
      setPipelineAnchorRect(element.getBoundingClientRect());
    },
    [cancelPipelineHide],
  );
  useEffect((): (() => void) => cancelPipelineHide, [cancelPipelineHide]);

  return (
    <WorktreeRow
      {...autoDelete}
      {...rowProps}
      {...safeOverrides}
      onPipelineIconMouseEnter={
        pipelineEnabled
          ? (event): void => showPipelineAnchor(event.currentTarget)
          : undefined
      }
      onPipelineIconMouseLeave={
        pipelineEnabled ? schedulePipelineHide : undefined
      }
      onPipelineIconFocus={
        pipelineEnabled
          ? (event): void => {
              if (suppressNextPipelineFocusRef.current) {
                suppressNextPipelineFocusRef.current = false;
                return;
              }
              pipelineFocusWithinRef.current = true;
              showPipelineAnchor(event.currentTarget);
            }
          : undefined
      }
      onPipelineIconBlur={
        pipelineEnabled
          ? (): void => {
              pipelineFocusWithinRef.current = false;
              schedulePipelineHide();
            }
          : undefined
      }
      onPipelineIconClick={
        pipelineEnabled
          ? (event): void => {
              if (event.detail !== 0) {
                hidePipelineNow();
                onPipelineBadgeClick?.();
                return;
              }
              event.stopPropagation();
              if (pipelineAnchorRect) {
                pipelineFocusWithinRef.current = false;
                hidePipelineNow();
              } else {
                pipelineFocusWithinRef.current = true;
                showPipelineAnchor(event.currentTarget);
              }
            }
          : undefined
      }
      onPipelineIconKeyDown={
        pipelineEnabled
          ? (event): void => {
              if (event.key === 'ArrowDown') {
                const list = document.getElementById(pipelinePopoverListId);
                if (list instanceof HTMLElement && list.tabIndex >= 0) {
                  event.preventDefault();
                  list.focus();
                } else {
                  event.preventDefault();
                  pipelinePendingListFocusRef.current = true;
                  showPipelineAnchor(event.currentTarget);
                }
                return;
              }
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                if (pipelineAnchorRect) {
                  pipelineFocusWithinRef.current = false;
                  hidePipelineNow();
                } else {
                  pipelineFocusWithinRef.current = true;
                  showPipelineAnchor(event.currentTarget);
                }
                return;
              }
              if (event.key === 'Escape') {
                pipelineFocusWithinRef.current = false;
                hidePipelineNow();
                event.currentTarget.blur();
              }
            }
          : undefined
      }
      onTerminalIconMouseEnter={
        terminalEnabled
          ? (event): void =>
              setTerminalAnchorRect(event.currentTarget.getBoundingClientRect())
          : undefined
      }
      onTerminalIconMouseLeave={
        terminalEnabled ? (): void => setTerminalAnchorRect(null) : undefined
      }
      onTerminalIconFocus={
        terminalEnabled
          ? (event): void =>
              setTerminalAnchorRect(event.currentTarget.getBoundingClientRect())
          : undefined
      }
      onTerminalIconBlur={
        terminalEnabled ? (): void => setTerminalAnchorRect(null) : undefined
      }
      onTerminalIconKeyDown={
        terminalEnabled
          ? (event): void => {
              if (event.key !== 'Escape') return;
              setTerminalAnchorRect(null);
              event.currentTarget.blur();
            }
          : undefined
      }
      pipelinePopoverSlot={renderPipelinePopover?.({
        ...rowContext,
        pipelineStatus:
          overrides !== undefined && 'pipelineStatus' in overrides
            ? overrides.pipelineStatus
            : rowProps.pipelineStatus,
        anchorRect: pipelineAnchorRect,
        popoverListId: pipelinePopoverListId,
        onPopoverMouseEnter: cancelPipelineHide,
        onPopoverMouseLeave: schedulePipelineHide,
        onPopoverFocus: (): void => {
          pipelineFocusWithinRef.current = true;
          cancelPipelineHide();
        },
        onPopoverBlur: (): void => {
          pipelineFocusWithinRef.current = false;
          schedulePipelineHide();
        },
        onPopoverDismiss: (): void => {
          pipelineFocusWithinRef.current = false;
          hidePipelineNow();
          const badge = pipelineBadgeRef.current;
          if (badge) {
            suppressNextPipelineFocusRef.current = true;
            badge.focus();
          }
        },
        onPopoverListReady: (list): void => {
          if (!pipelinePendingListFocusRef.current) return;
          pipelinePendingListFocusRef.current = false;
          list.focus();
        },
      })}
      pipelinePopoverListId={pipelinePopoverListId}
      terminalPopoverSlot={renderTerminalPopover?.({
        ...rowContext,
        anchorRect: terminalAnchorRect,
        onPopoverMouseEnter: (): void => undefined,
        onPopoverMouseLeave: (): void => setTerminalAnchorRect(null),
      })}
    />
  );
});

function WorktreeRowDragPreview({
  rowContext,
  rowProps,
  useRowOverrides = useNoWorktreeRowOverrides,
  spaceMuted = false,
}: {
  readonly rowContext: WorktreeRowSlotContext;
  readonly rowProps: ComponentProps<typeof WorktreeRow>;
  readonly useRowOverrides?: UseWorktreeRowOverrides;
  readonly spaceMuted?: boolean;
}): JSX.Element {
  const overrides = useRowOverrides(rowContext);
  const safeOverrides = overrides
    ? maskMutedWorktreeRowOverrides(
        pickWorktreeRowOverrides(overrides),
        rowProps,
        spaceMuted,
      )
    : {};
  return <WorktreeRow {...rowProps} {...safeOverrides} />;
}

export interface WorkspacesSidebarSectionsTestIds {
  readonly root?: string;
  readonly workspace?: string | ((workspaceLocalId: string) => string);
  readonly workspaceHeader?: (workspaceLocalId: string) => string;
  readonly workspaceToggle?: (
    workspaceLocalId: string,
    workspaceType: string,
  ) => string;
  readonly workspaceSortableHeader?: (workspaceLocalId: string) => string;
  readonly workspaceOptionsButton?: string;
  readonly workspaceContextMenu?: string;
  readonly workspaceEmpty?: (workspaceLocalId: string) => string;
  readonly worktreeRow?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => string;
  readonly hiddenWorktreesToggle?: (workspaceLocalId: string) => string;
  readonly hiddenWorktreesSection?: string;
}

export interface WorkspacesSidebarSectionsProps {
  readonly state: WorkspaceSectionsSnapshot;
  readonly capabilities: CanopyCapabilities;
  readonly capabilitiesFor?: (localId: string) => CanopyCapabilities;
  readonly selected: WorkspacesSidebarSelection;
  readonly onSelectWorkspace?: (workspaceLocalId: string) => void;
  readonly workspaceNameTogglesCollapse?: boolean;
  readonly onSelectWorktree: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly worktreeMultiSelect?: WorktreeMultiSelectBinding;
  readonly workEntryMultiSelectFor?: (
    workspaceLocalId: string,
  ) => WorkEntryMultiSelectBinding | undefined;
  readonly onWorktreeIntent?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    phase: 'start' | 'end',
    source: 'pointer' | 'focus',
  ) => void;
  readonly touchTargets?: boolean;
  readonly className?: string;
  readonly rowPresentation?: 'detailed' | 'quiet';
  readonly worktreeDiffStatsStyle?: 'short' | 'complete';
  readonly renderWorkspaceDragHandle?: (
    context: WorkspaceSectionSlotContext,
  ) => ReactNode;
  readonly renderWorktreeDragHandle?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly wrapWorkspaceSection?: (
    context: WorkspaceDndWrapperContext,
    section: ReactNode,
  ) => ReactNode;
  readonly wrapWorktreeList?: (
    context: WorktreeDndWrapperContext,
    list: ReactNode,
  ) => ReactNode;
  readonly wrapWorktreeRow?: (
    context: WorktreeRowSlotContext,
    row: ReactNode,
  ) => ReactNode;
  readonly renderWorktreeActions?: (
    context: WorktreeRowSlotContext,
  ) => WorktreeActionsSlot | null | undefined;
  readonly renderWorktreeStatus?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly renderWorktreeIdSlot?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly renderWorkspaceDialogs?: (
    context: WorkspaceDialogTriggerContext,
  ) => ReactNode;
  readonly renderWorkspaceContextMenuItems?: (
    context: WorkspaceContextMenuSlotContext,
  ) => ReactNode;
  readonly isWorkspaceContextMenuAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  readonly getWorkspaceHeaderEmphasis?: (
    workspaceLocalId: string,
  ) => WorkspaceHeaderEmphasis | undefined;
  readonly isWorkspacePinned?: (workspaceLocalId: string) => boolean;
  readonly getWorktreeSetupPhase?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => WorktreeSetupPhase | undefined;
  readonly isWorktreeRemovalInProgress?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly getWorktreeQueuedRemoval?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => 'archive' | 'delete' | undefined;
  readonly isWorktreeSpaceMuted?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly isWorktreeListed?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly renderCoworkWorkspace?: (
    context: CoworkWorkspaceSlotContext,
  ) => ReactNode;
  readonly renderArchivedSection?: (
    workspaceLocalId: string,
    context: { readonly hiddenWorktreeCount: number },
  ) => ReactNode;
  readonly hiddenWorktreesPlacement?: (
    workspaceLocalId: string,
  ) => 'inline' | 'more';
  readonly hiddenWorktreeActions?: (
    workspaceLocalId: string,
    worktreeLocalIds: readonly string[],
  ) => readonly WorkspaceSectionHeaderContextAction[];
  readonly archivedCount?: (workspaceLocalId: string) => number | undefined;
  readonly projectOrdering?: SidebarProjectOrdering;
  readonly renderWorktreeDialogs?: (
    context: WorktreeDialogTriggerContext,
  ) => ReactNode;
  readonly renderPipelinePopover?: (
    context: WorktreePipelinePopoverSlotContext,
  ) => ReactNode;
  readonly onPipelineBadgeClick?: () => void;
  readonly renderTerminalPopover?: (
    context: WorktreePopoverSlotContext,
  ) => ReactNode;
  readonly useWorktreeRowOverrides?: UseWorktreeRowOverrides;
  readonly derivePrStatus?: (
    context: WorktreeRowSlotContext,
  ) => WorktreeRowPrStatus | undefined;
  readonly deriveDoneLabel?: (
    context: WorktreeRowSlotContext,
  ) => string | undefined;
  readonly deriveWorktreeRowLabel?: (
    context: WorktreeRowSlotContext,
  ) => string | undefined;
  readonly onOpenWorkspaceSettings?: (workspaceLocalId: string) => void;
  readonly onShareWorkspaceTemplate?: (workspaceLocalId: string) => void;
  readonly onRemoveWorkspace?: (workspaceLocalId: string) => void;
  readonly onWorkspaceCollapsedChange?: (
    workspaceLocalId: string,
    collapsed: boolean,
  ) => void;
  readonly visibleWorkspaceIds?: ReadonlySet<string>;
  readonly paginateProjects?: boolean;
  readonly projectPaginationKey?: string;
  readonly headerless?: boolean;
  readonly hideWorkspaceCounts?: boolean;
  readonly hideWorkspaceOptionsForFinePointer?: boolean;
  readonly worktreeHoverPreview?: boolean;
  readonly worktreeRowGap?: 'hairline';
  readonly retainedWorkspaceIds?: readonly (string | null | undefined)[];
  readonly context?: WorkspaceContext;
  readonly linkedPersonalWorkspaceIds?: readonly string[];
  readonly renderContextEmptyState?: () => ReactNode;
  readonly emptyListMark?: ReactNode;
  readonly additionalRows?: ReactNode;
  readonly pendingProjects?: readonly SidebarPendingProject[];
  readonly unavailableProjects?: readonly SidebarUnavailableProject[];
  readonly additionalProjects?: readonly SidebarAdditionalProject[];
  readonly onWorktreeRowElement?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    element: HTMLDivElement | null,
  ) => void;
  readonly pendingRevealTarget?: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null;
  readonly onCreationError?: (workspaceLocalId: string, error: unknown) => void;
  readonly onCreateWorktree: (
    workspaceLocalId: string,
    sidebarItemGroupId?: string,
    options?: WorktreeCreateOptions,
  ) => Promise<WorktreeCreateResult | undefined>;
  readonly creationEnabled?: boolean;
  readonly isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  readonly itemGroupCommandsFor?: (
    workspaceLocalId: string,
  ) => CodeSidebarItemGroupCommands | undefined;
  readonly pairedItemGroupCommandsFor?: (
    workspaceLocalId: string,
    computerId: string,
  ) => CodeSidebarItemGroupCommands | undefined;
  readonly onReorderGroupedChild?: (
    workspaceLocalId: string,
    activeId: string,
    overId: string,
  ) => void;
  readonly branchGroupingEnabled?: boolean;
  readonly getBranchGrouping?: (
    workspace: SnapshotWorkspace,
  ) => WorkspaceBranchGrouping | undefined;
  readonly testIds?: WorkspacesSidebarSectionsTestIds;
  readonly onRenderedWorktreeKeysChange?: (
    worktreeKeys: ReadonlySet<string>,
  ) => void;
}

function WorkspaceHeaderCopyFrame({
  children,
  className,
  dimsWhileDragging = true,
  ...attrs
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly dimsWhileDragging?: boolean;
  readonly 'data-testid'?: string;
  readonly 'data-sidebar-workspace-sortable-header'?: string;
}): JSX.Element {
  const sortable = useContext(WorkspaceSortableStateContext);
  const dragging = dimsWhileDragging && sortable?.isDragging === true;
  return (
    <div
      {...attrs}
      className={dragging ? `${className} opacity-60` : className}
      data-sidebar-workspace-source-dragging={dragging ? 'true' : undefined}
    >
      {children}
    </div>
  );
}

function WorkspaceDropIndicator({
  workspaceLocalId,
}: {
  readonly workspaceLocalId: string;
}): JSX.Element | null {
  const frames = useContext(WorkspaceDropIndicatorContext);
  const position = useSidebarDragFrame(frames, (frame) =>
    frame.overId === workspaceLocalId ? frame.position : null,
  );
  if (position === null) return null;
  return (
    <SidebarDropLine
      variant="workspace"
      position={position}
      data-drop-position={position}
      data-testid="workspace-drop-indicator"
    />
  );
}

const NO_PENDING_PROJECTS: readonly SidebarPendingProject[] = [];
const NO_UNAVAILABLE_PROJECTS: readonly SidebarUnavailableProject[] = [];
const NO_PENDING_CREATES: ReadonlyMap<string, PendingWorktreeCreate> =
  new Map();

export function WorkspacesSidebarSections({
  state,
  capabilities,
  capabilitiesFor,
  selected: hostSelected,
  onSelectWorkspace,
  workspaceNameTogglesCollapse,
  onSelectWorktree,
  worktreeMultiSelect,
  workEntryMultiSelectFor,
  onWorktreeIntent,
  touchTargets = false,
  className,
  rowPresentation = 'detailed',
  worktreeDiffStatsStyle = 'short',
  renderWorkspaceDragHandle,
  renderWorktreeDragHandle,
  wrapWorkspaceSection,
  wrapWorktreeList,
  wrapWorktreeRow,
  renderWorktreeActions,
  renderWorktreeStatus,
  renderWorktreeIdSlot,
  renderWorkspaceDialogs,
  renderWorkspaceContextMenuItems,
  isWorkspaceContextMenuAvailable,
  getWorkspaceHeaderEmphasis,
  isWorkspacePinned,
  getWorktreeSetupPhase,
  isWorktreeRemovalInProgress,
  getWorktreeQueuedRemoval,
  isWorktreeSpaceMuted,
  isWorktreeListed,
  renderCoworkWorkspace,
  archivedCount,
  projectOrdering,
  renderArchivedSection,
  hiddenWorktreesPlacement,
  hiddenWorktreeActions,
  renderWorktreeDialogs,
  renderPipelinePopover,
  onPipelineBadgeClick,
  renderTerminalPopover,
  useWorktreeRowOverrides,
  derivePrStatus,
  deriveDoneLabel,
  deriveWorktreeRowLabel,
  onOpenWorkspaceSettings,
  onShareWorkspaceTemplate,
  onRemoveWorkspace,
  onWorkspaceCollapsedChange,
  visibleWorkspaceIds,
  paginateProjects = false,
  projectPaginationKey,
  headerless = false,
  hideWorkspaceCounts = false,
  hideWorkspaceOptionsForFinePointer = false,
  worktreeHoverPreview = false,
  worktreeRowGap = 'hairline',
  retainedWorkspaceIds = [],
  context,
  linkedPersonalWorkspaceIds,
  renderContextEmptyState,
  emptyListMark,
  additionalRows,
  pendingProjects = NO_PENDING_PROJECTS,
  unavailableProjects = NO_UNAVAILABLE_PROJECTS,
  additionalProjects,
  onWorktreeRowElement,
  pendingRevealTarget,
  onCreationError,
  onCreateWorktree,
  creationEnabled = false,
  isWorkspaceCommandDisabled,
  itemGroupCommandsFor,
  pairedItemGroupCommandsFor,
  onReorderGroupedChild,
  branchGroupingEnabled = false,
  getBranchGrouping,
  testIds,
  onRenderedWorktreeKeysChange,
}: WorkspacesSidebarSectionsProps): JSX.Element | null {
  const recoveryWorkspaceIds = useArchiveRecoveryWorkspaceIds();
  const pendingQuestionWorktreeKeys = useMemo(
    () => rollUpPendingQuestionWorktreeKeys(state.chatSummaries),
    [state.chatSummaries],
  );
  const itemGroupEditorsRef = useRef(
    new Map<string, CodeSidebarItemGroupEditorHandle>(),
  );
  const pairedGroupEditorsRef = useRef(
    new Map<string, CodeSidebarItemGroupEditorHandle>(),
  );
  const sectionRootsRef = useRef(new Map<string, HTMLElement>());
  const [collapsedOverrides, setCollapsedOverrides] = useState<
    Record<string, boolean>
  >({});
  const [pairedCollapse, setPairedCollapse] = useState<
    ReadonlyMap<string, SidebarItemGroupLocalCollapse>
  >(new Map());
  const editablePairedCollapseKey = [...pairedCollapse.keys()]
    .filter((key) => {
      const { workspaceLocalId, computer } = splitPairedCollapseKey(key);
      return (
        pairedItemGroupCommandsFor?.(workspaceLocalId, computer)?.update !==
        undefined
      );
    })
    .join('\0');
  const selectedGroupContentId = useId();
  const [selectedPairedStatus] = useState(createPairedStatusChannel);
  const [hiddenWorktreesExpanded, setHiddenWorktreesExpanded] = useState<
    Record<string, boolean>
  >({});
  const [selectionFocusKey, setSelectionFocusKey] = useState<string | null>(
    null,
  );
  const selectionFocusOriginRef = useRef<{
    element: HTMLElement;
    workspaceLocalId: string;
  } | null>(null);
  useLayoutEffect(() => {
    if (selectionFocusKey === null) return undefined;
    let frame = 0;
    const attempt = (framesLeft: number): void => {
      const origin = selectionFocusOriginRef.current;
      const section =
        origin === null
          ? null
          : document.querySelector(
              `[data-sidebar-workspace-id="${CSS.escape(origin.workspaceLocalId)}"]`,
            );
      const active = document.activeElement;
      if (
        active !== null &&
        active !== document.body &&
        active !== origin?.element &&
        section?.contains(active) !== true
      ) {
        setSelectionFocusKey(null);
        return;
      }
      const row = document.querySelector<HTMLElement>(
        `[${SIDEBAR_SELECTION_ROW_ATTR}="${CSS.escape(selectionFocusKey)}"]`,
      );
      if (row !== null) row.focus();
      if (row !== null || framesLeft === 0) {
        setSelectionFocusKey(null);
        return;
      }
      frame = requestAnimationFrame(() => {
        attempt(framesLeft - 1);
      });
    };
    attempt(SELECTION_FOCUS_FRAMES);
    return (): void => {
      cancelAnimationFrame(frame);
    };
  }, [selectionFocusKey]);
  const [pendingCreates, setPendingCreates] =
    useState<ReadonlyMap<string, PendingWorktreeCreate>>(NO_PENDING_CREATES);
  const [pendingCreateClock, setPendingCreateClock] = useState(0);
  const pendingCreateCounter = useRef(0);
  const selectionKey = hostSelected
    ? JSON.stringify([
        hostSelected.kind,
        hostSelected.workspaceLocalId,
        hostSelected.kind === 'worktree' ? hostSelected.worktreeLocalId : null,
      ])
    : null;
  const selectionRevision = useRef({ key: selectionKey, revision: 0 });
  const pendingAttempts = useRef(
    new Map<string, { selectionRevision: number }>(),
  );
  useLayoutEffect(() => {
    if (selectionRevision.current.key === selectionKey) return;
    selectionRevision.current = {
      key: selectionKey,
      revision: selectionRevision.current.revision + 1,
    };
  }, [selectionKey]);
  const mountedRef = useRef(true);
  const activeRevealTargetRef = useRef<string | null>(null);
  const revealedTargetRef = useRef<string | null>(null);
  const rowElementsRef = useRef(new Map<string, HTMLDivElement>());
  const [settlingReveal, setSettlingReveal] = useState<string | null>(null);
  const revealAttemptRef = useRef(0);
  const settlingAttemptRef = useRef<{ key: string; attempt: number } | null>(
    null,
  );
  const rowElementCallbacksRef = useRef(
    new Map<string, (element: HTMLDivElement | null) => void>(),
  );
  const onWorktreeRowElementRef = useRef(onWorktreeRowElement);
  const pendingRevealTargetRef = useRef(pendingRevealTarget);
  onWorktreeRowElementRef.current = onWorktreeRowElement;
  pendingRevealTargetRef.current = pendingRevealTarget;
  let pendingSelection: WorkspacesSidebarSelection = null;
  let pendingSelectionStartedAt = -Infinity;
  for (const [workspaceLocalId, entry] of pendingCreates) {
    if (
      entry.selectionKey !== selectionKey ||
      entry.attempt.selectionRevision !== selectionRevision.current.revision ||
      entry.startedAtMs < pendingSelectionStartedAt
    ) {
      continue;
    }
    pendingSelectionStartedAt = entry.startedAtMs;
    pendingSelection = {
      kind: 'worktree',
      workspaceLocalId,
      worktreeLocalId: pendingCreateRowId(entry),
    };
  }
  const selected = pendingSelection ?? hostSelected;
  const workspaces = state.workspaces;
  const worktrees = useMemo(
    () => mergePendingCreateRows(workspaces, state.worktrees, pendingCreates),
    [pendingCreates, state.worktrees, workspaces],
  );
  const isPendingRow = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): boolean =>
    isPendingCreateRow(pendingCreates, workspaceLocalId, worktreeLocalId);
  const sidebarHasMixedBackends = ((): boolean => {
    let seen: SnapshotWorktree['backend'] | undefined;
    for (const workspace of workspaces) {
      const backend = deriveWorkspaceBackend(workspace, worktrees);
      if (backend === null || backend === undefined) continue;
      if (seen === undefined) {
        seen = backend;
        continue;
      }
      if (seen !== backend) return true;
    }
    return false;
  })();
  const partitions = partitionWorkspaces(workspaces, worktrees, {
    includeFlat: renderCoworkWorkspace !== undefined,
    visibleWorkspaceIds,
    context,
    linkedPersonalWorkspaceIds,
    standaloneChats: state.standaloneChats,
    ordering: projectOrdering,
  });
  const projects: readonly (SnapshotWorkspace | SidebarAdditionalProject)[] =
    additionalProjects?.length
      ? [...partitions.visible, ...additionalProjects]
      : partitions.visible;
  const projectPage = useProjectListPagination(
    projects,
    (workspace) => workspace.localId,
    [
      selected?.workspaceLocalId,
      ...retainedWorkspaceIds,
      pendingRevealTarget?.workspaceLocalId,
    ],
    `${context?.kind === 'organization' ? context.organizationId : 'personal'}:all`,
    paginateProjects,
    projectPaginationKey,
  );
  const selectedWorktreeWorkspace =
    selected?.kind === 'worktree' ? selected.workspaceLocalId : undefined;
  const selectedWorktreeId =
    selected?.kind === 'worktree' ? selected.worktreeLocalId : undefined;
  const renderedWorktreeKeys = useMemo((): readonly string[] => {
    const editablePairedCollapse = new Set(
      editablePairedCollapseKey.split('\0'),
    );
    const keys: string[] = [];
    const worktreesByWorkspace = new Map<string, SnapshotWorktree[]>();
    for (const worktree of worktrees) {
      const list = worktreesByWorkspace.get(worktree.workspaceLocalId);
      if (list) list.push(worktree);
      else worktreesByWorkspace.set(worktree.workspaceLocalId, [worktree]);
    }
    const collectForWorkspace = (workspace: SnapshotWorkspace): void => {
      const collapsed =
        collapsedOverrides[workspace.localId] ?? workspace.collapsed === true;
      if (collapsed) return;
      const workspaceWorktrees = worktreesByWorkspace.get(workspace.localId);
      if (!workspaceWorktrees) return;
      const hiddenPlacement =
        hiddenWorktreesPlacement?.(workspace.localId) ?? 'inline';
      const hiddenExpanded =
        hiddenWorktreesExpanded[workspace.localId] === true;
      const pairedHidden = pairedRowsHiddenByGroups(
        workspace,
        new Set(
          workspaceWorktrees
            .filter((worktree) => worktree.pinned === true)
            .map((worktree) => worktree.localId),
        ),
        pairedCollapse,
        editablePairedCollapse,
        selectedWorktreeWorkspace === workspace.localId
          ? selectedWorktreeId
          : undefined,
      );
      for (const worktree of workspaceWorktrees) {
        if (worktree.hidden !== true) {
          if (!pairedHidden.has(worktree.localId))
            keys.push(worktreeRowKey(workspace.localId, worktree.localId));
        } else if (
          hiddenExpanded &&
          (hiddenPlacement === 'inline' || isPairedComputerId(worktree.localId))
        ) {
          keys.push(worktreeRowKey(workspace.localId, worktree.localId));
        }
      }
    };
    for (const item of projectPage.projects) {
      if ('node' in item) continue;
      collectForWorkspace(item);
    }
    return keys;
  }, [
    projectPage.projects,
    worktrees,
    collapsedOverrides,
    hiddenWorktreesExpanded,
    hiddenWorktreesPlacement,
    pairedCollapse,
    editablePairedCollapseKey,
    selectedWorktreeWorkspace,
    selectedWorktreeId,
  ]);
  const onRenderedWorktreeKeysChangeRef = useRef(onRenderedWorktreeKeysChange);
  onRenderedWorktreeKeysChangeRef.current = onRenderedWorktreeKeysChange;
  const lastRenderedWorktreeKeysRef = useRef<readonly string[] | null>(null);
  useEffect(() => {
    const callback = onRenderedWorktreeKeysChangeRef.current;
    if (!callback) return;
    const previous = lastRenderedWorktreeKeysRef.current;
    if (
      previous !== null &&
      previous.length === renderedWorktreeKeys.length &&
      previous.every((key, index) => key === renderedWorktreeKeys[index])
    ) {
      return;
    }
    lastRenderedWorktreeKeysRef.current = renderedWorktreeKeys;
    callback(new Set(renderedWorktreeKeys));
  }, [renderedWorktreeKeys]);
  const capsOf = (localId: string): CanopyCapabilities =>
    capabilitiesFor?.(localId) ?? capabilities;
  const commandsDisabledFor = (localId: string): boolean =>
    isWorkspaceCommandDisabled?.(localId) === true;
  const revealIfTarget = useCallback(
    (key: string, element: HTMLDivElement): void => {
      const target = pendingRevealTargetRef.current;
      if (!target) return;
      const targetKey = `${target.workspaceLocalId}:${target.worktreeLocalId}`;
      if (key !== targetKey) return;
      if (activeRevealTargetRef.current !== targetKey) {
        activeRevealTargetRef.current = targetKey;
        revealedTargetRef.current = null;
      }
      if (revealedTargetRef.current === key) return;
      const reveal = (row: HTMLDivElement): void => {
        (row.querySelector('[data-worktree-id]') ?? row).scrollIntoView({
          behavior: 'instant',
          block: 'nearest',
        });
      };
      reveal(element);
      revealedTargetRef.current = key;
      setSettlingReveal(key);
      const attempt = ++revealAttemptRef.current;
      settlingAttemptRef.current = { key, attempt };
      let last = placeInScroller(element)?.place;
      let still = 0;
      const view = element.ownerDocument.defaultView;
      const release = (): void => {
        if (settlingAttemptRef.current?.attempt !== attempt) return;
        settlingAttemptRef.current = null;
        setSettlingReveal(null);
      };
      const settle = (framesLeft: number): void => {
        view?.requestAnimationFrame(() => {
          if (attempt !== revealAttemptRef.current) return;
          const row = rowElementsRef.current.get(key);
          const now = row?.isConnected === true ? placeInScroller(row) : null;
          if (row === undefined || now === null) {
            release();
            return;
          }
          if (
            last === undefined ||
            Math.abs(now.place - last) > 1 ||
            !inScrollerView(row)
          ) {
            reveal(row);
            last = now.place;
            still = 0;
          } else still += 1;
          if (still < REVEAL_STILL_FRAMES && framesLeft > 0)
            settle(framesLeft - 1);
          else release();
        });
      };
      settle(REVEAL_SETTLE_FRAMES);
    },
    [],
  );
  const getRowElementRef = useCallback(
    (
      workspaceLocalId: string,
      worktreeLocalId: string,
    ): ((element: HTMLDivElement | null) => void) => {
      const key = `${workspaceLocalId}:${worktreeLocalId}`;
      const existing = rowElementCallbacksRef.current.get(key);
      if (existing) return existing;
      const callback = (element: HTMLDivElement | null): void => {
        if (element) {
          rowElementsRef.current.set(key, element);
          revealIfTarget(key, element);
        } else {
          rowElementsRef.current.delete(key);
        }
        onWorktreeRowElementRef.current?.(
          workspaceLocalId,
          worktreeLocalId,
          element,
        );
      };
      rowElementCallbacksRef.current.set(key, callback);
      return callback;
    },
    [revealIfTarget],
  );
  const [rowElements] = useState(createStableRowElements);
  useEffect(() => {
    rowElements.sweep();
  });

  useLayoutEffect(() => {
    if (pendingCreates.size === 0) return;
    const now = Date.now();
    const finished = new Map<string, PendingWorktreeCreate>();
    pendingCreates.forEach((entry, workspaceLocalId) => {
      if (
        !state.workspaces.some(
          (workspace) => workspace.localId === workspaceLocalId,
        ) ||
        isWorkspaceCommandDisabled?.(workspaceLocalId) === true
      ) {
        finished.set(workspaceLocalId, entry);
        return;
      }
      const target = pendingCreateTarget(
        entry,
        workspaceLocalId,
        state.worktrees,
      );
      if (target.kind === 'ambiguous') {
        finished.set(workspaceLocalId, entry);
        return;
      }
      const inSnapshot =
        target.kind === 'target' &&
        state.worktrees.some(
          (worktree) =>
            worktree.workspaceLocalId === workspaceLocalId &&
            worktree.localId === target.worktreeId,
        );
      const hostAnswered =
        entry.resolvedId !== undefined || entry.snapshotResolves === true;
      if (
        inSnapshot &&
        hostAnswered &&
        isWorktreeListed?.(workspaceLocalId, target.worktreeId) !== false
      ) {
        finished.set(workspaceLocalId, entry);
        if (
          entry.attempt.selectionRevision ===
            selectionRevision.current.revision &&
          pendingAttempts.current.get(workspaceLocalId) === entry.attempt
        ) {
          onSelectWorktree(workspaceLocalId, target.worktreeId);
        }
        return;
      }
      if (
        ((!inSnapshot || entry.completedAtMs !== undefined) &&
          now >= pendingCreateDeadline(entry)) ||
        now >= pendingCreateBackstop(entry)
      ) {
        finished.set(workspaceLocalId, entry);
      }
    });
    if (finished.size === 0) return;
    setPendingCreates((previous) => {
      let next: Map<string, PendingWorktreeCreate> | undefined;
      finished.forEach((entry, workspaceLocalId) => {
        if (previous.get(workspaceLocalId) !== entry) return;
        next ??= new Map(previous);
        next.delete(workspaceLocalId);
      });
      return next ?? previous;
    });
  }, [
    isWorkspaceCommandDisabled,
    isWorktreeListed,
    onSelectWorktree,
    pendingCreateClock,
    pendingCreates,
    state.workspaces,
    state.worktrees,
  ]);
  useEffect(() => {
    if (pendingCreates.size === 0) return;
    const now = Date.now();
    let next = Infinity;
    pendingCreates.forEach((entry) => {
      for (const deadline of [
        pendingCreateDeadline(entry),
        pendingCreateBackstop(entry),
      ]) {
        if (deadline > now) next = Math.min(next, deadline);
      }
    });
    if (next === Infinity) return;
    const timeout = setTimeout(
      () => setPendingCreateClock((clock) => clock + 1),
      next - now,
    );
    return (): void => clearTimeout(timeout);
  }, [pendingCreateClock, pendingCreates]);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!pendingRevealTarget) {
      activeRevealTargetRef.current = null;
      revealedTargetRef.current = null;
      return;
    }
    const key = `${pendingRevealTarget.workspaceLocalId}:${pendingRevealTarget.worktreeLocalId}`;
    const settling = settlingAttemptRef.current;
    if (
      settling !== null &&
      settling.key !== key &&
      settling.attempt === revealAttemptRef.current
    ) {
      revealAttemptRef.current += 1;
      settlingAttemptRef.current = null;
      setSettlingReveal(null);
    }
    if (activeRevealTargetRef.current !== key) {
      activeRevealTargetRef.current = key;
      revealedTargetRef.current = null;
    }
    const element = rowElementsRef.current.get(key);
    if (element) revealIfTarget(key, element);
  }, [pendingRevealTarget, revealIfTarget, state.worktrees]);

  const selectionRowsDraft = new Map<string, SidebarSelectionRow[]>();
  useEffect(() => {
    setPairedCollapse((held) =>
      allowedPairedCollapse(
        held,
        state.workspaces,
        new Set(editablePairedCollapseKey.split('\0')),
      ),
    );
  }, [pairedCollapse, state.workspaces, editablePairedCollapseKey]);
  const reportSelectionRows = worktreeMultiSelect?.onRowsChange;
  useEffect(() => {
    reportSelectionRows?.(selectionRowsDraft);
  });
  useEffect(
    () => (): void => reportSelectionRows?.(new Map()),
    [reportSelectionRows],
  );
  if (
    projects.length === 0 &&
    partitions.hidden.length === 0 &&
    additionalRows === undefined &&
    pendingProjects.length === 0 &&
    unavailableProjects.length === 0
  ) {
    return (
      <>
        {emptyListMark}
        {renderContextEmptyState?.()}
      </>
    );
  }

  const createWorktree = (workspaceLocalId: string, groupId?: string): void => {
    if (pendingCreates.has(workspaceLocalId)) return;
    const revision = selectionRevision.current.revision;
    const attempt = { selectionRevision: revision };
    pendingAttempts.current.set(workspaceLocalId, attempt);
    const baseline =
      workspaceWorktreeIds(state.worktrees).get(workspaceLocalId) ??
      new Set<string>();
    const workspace = workspaces.find(
      (candidate) => candidate.localId === workspaceLocalId,
    );
    const claim =
      workspace === undefined
        ? undefined
        : claimPendingWorktree(
            workspace,
            workspaceWorktreeNames(workspaceLocalId, state.worktrees),
          );
    pendingCreateCounter.current += 1;
    const startedAtMs = Date.now();
    const entry: PendingWorktreeCreate = {
      key:
        claim?.worktreeId ?? `pending-create:${pendingCreateCounter.current}`,
      claimed: claim !== undefined,
      ...(claim === undefined ? {} : { claimedName: claim.worktreeName }),
      baseline,
      ...(groupId ? { groupId } : {}),
      createdAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      selectionKey,
      attempt,
    };
    setPendingCreates((previous) => {
      const next = new Map(previous);
      next.set(workspaceLocalId, entry);
      return next;
    });
    const clearPendingAttempt = (): void => {
      if (pendingAttempts.current.get(workspaceLocalId) !== attempt) return;
      pendingAttempts.current.delete(workspaceLocalId);
      setPendingCreates((previous) => {
        if (previous.get(workspaceLocalId)?.attempt !== attempt)
          return previous;
        const next = new Map(previous);
        next.delete(workspaceLocalId);
        return next;
      });
    };
    void onCreateWorktree(workspaceLocalId, groupId, claim)
      .then((result) => {
        if (!mountedRef.current) return;
        if (result === undefined) {
          clearPendingAttempt();
          return;
        }
        if (result.status !== 'completed') {
          setPendingCreates((previous) => {
            const current = previous.get(workspaceLocalId);
            if (current?.attempt !== attempt) return previous;
            const next = new Map(previous);
            next.set(workspaceLocalId, { ...current, snapshotResolves: true });
            return next;
          });
          return;
        }
        if (pendingAttempts.current.get(workspaceLocalId) !== attempt) return;
        const completedAtMs = Date.now();
        setPendingCreates((previous) => {
          const current = previous.get(workspaceLocalId);
          if (current?.attempt !== attempt) return previous;
          const next = new Map(previous);
          next.set(workspaceLocalId, {
            ...current,
            resolvedId: result.worktreeId,
            completedAtMs,
          });
          return next;
        });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        clearPendingAttempt();
        onCreationError?.(workspaceLocalId, error);
      });
  };

  const renderWorkspace = (
    workspace: SnapshotWorkspace,
    hidden: boolean,
    index: number,
    workspaceCount: number,
  ): ReactNode => {
    const workspaceCapabilities = capsOf(workspace.localId);
    const workspaceCommandsDisabled = commandsDisabledFor(workspace.localId);
    const canReorder =
      workspaceCapabilities.workspaceReordering === true &&
      !workspaceCommandsDisabled;
    const canCreateWorktree =
      creationEnabled &&
      workspaceCapabilities.worktreeCreation === true &&
      !workspaceCommandsDisabled;
    const canOpenSettings =
      (workspaceCapabilities.workspaceSettings === 'full' ||
        workspaceCapabilities.workspaceSettings === 'details') &&
      onOpenWorkspaceSettings !== undefined;
    if (workspaceLayout(workspace) === 'flat') {
      if (renderCoworkWorkspace === undefined) return null;
      const selectedWorkspace =
        selected?.kind === 'workspace' &&
        selected.workspaceLocalId === workspace.localId;
      const sortable = canReorder && !hidden;
      const context: CoworkWorkspaceSlotContext = {
        workspace,
        selected: selectedWorkspace,
        hidden,
        sortable,
        collapsed: workspace.collapsed === true,
        index,
        hasFollowingWorkspace: index < workspaceCount - 1,
        onSelect: onSelectWorkspace
          ? (): void => onSelectWorkspace(workspace.localId)
          : undefined,
        onCollapsedChange: onWorkspaceCollapsedChange
          ? (collapsed): void =>
              onWorkspaceCollapsedChange(workspace.localId, collapsed)
          : undefined,
        workEntryMultiSelect: workEntryMultiSelectFor?.(workspace.localId),
      };
      const section = (
        <div
          key={workspace.localId}
          className="relative"
          data-workspace-id={workspace.localId}
        >
          <WorkspaceDropIndicator workspaceLocalId={workspace.localId} />
          {renderCoworkWorkspace(context)}
        </div>
      );
      return sortable
        ? (wrapWorkspaceSection?.({ workspace, hidden, sortable }, section) ??
            section)
        : section;
    }
    const groupingInput =
      branchGroupingEnabled &&
      workspaceCapabilities.worktreeBranchGrouping === true &&
      !hidden
        ? getBranchGrouping?.(workspace)
        : undefined;
    const listedWorktrees = worktrees
      .filter(
        (worktree) =>
          worktree.workspaceLocalId !== workspace.localId ||
          isPendingRow(workspace.localId, worktree.localId) ||
          isWorktreeListed?.(workspace.localId, worktree.localId) !== false,
      )
      .map((worktree) => {
        if (
          worktree.workspaceLocalId !== workspace.localId ||
          groupingInput === undefined
        ) {
          return worktree;
        }
        const retained = groupingInput.retainedParentByWorktreeId?.has(
          worktree.localId,
        )
          ? (groupingInput.retainedParentByWorktreeId.get(worktree.localId) ??
            undefined)
          : worktree.branchGroupingParentWorktreeId;
        const parent =
          groupingInput.overrideByWorktreeId?.get(worktree.localId) ===
          'ungroup'
            ? undefined
            : retained;
        return parent === worktree.branchGroupingParentWorktreeId
          ? worktree
          : { ...worktree, branchGroupingParentWorktreeId: parent };
      });
    const workspaceBackend = deriveWorkspaceBackend(workspace, listedWorktrees);
    const itemSortMode: SidebarSortMode =
      workspace.itemSortMode ??
      (workspaceBackend === 'cloud' ? 'last-updated' : 'manual');
    const rows = partitionWorktrees(
      listedWorktrees,
      workspace.localId,
      itemSortMode,
    );
    const localVisibleRows = rows.visible.filter(
      (worktree) => !isPairedComputerId(worktree.localId),
    );
    const visibleRowById = new Map(
      rows.visible.map((worktree) => [worktree.localId, worktree]),
    );
    const pairedVisibleRows = rows.visible.filter((worktree) =>
      isPairedComputerId(worktree.localId),
    );
    const sectionAtRest = sidebarSectionAtRest({
      revealSettling: rows.visible.some(
        (row) => settlingReveal === `${workspace.localId}:${row.localId}`,
      ),
      focusPending: rows.visible.some(
        (row) =>
          worktreeRowKey(workspace.localId, row.localId) === selectionFocusKey,
      ),
    });
    const localHiddenRows = rows.hidden.filter(
      (worktree) => !isPairedComputerId(worktree.localId),
    );
    const localItemGroups = (workspace.itemGroups ?? []).filter(
      (group) => !isPairedComputerId(group.id),
    );
    const pairedItemGroups = (workspace.itemGroups ?? []).filter((group) =>
      isPairedComputerId(group.id),
    );
    const workspaceType = workspaceKind(workspace);
    const childUnitLabel = workspaceChildUnitLabel(workspaceType).toLowerCase();
    const childUnitLabelPlural = workspaceChildUnitLabel(
      workspaceType,
      'plural',
    ).toLowerCase();
    const toGroupingNode = (
      worktree: SnapshotWorktree,
    ): BranchGroupingNode & { worktree: SnapshotWorktree } => ({
      id: worktree.localId,
      branch: worktree.branch,
      baseBranch: groupingInput?.baseBranchByWorktreeId.get(worktree.localId),
      retainedParentId: groupingInput?.retainedParentByWorktreeId?.has(
        worktree.localId,
      )
        ? (groupingInput.retainedParentByWorktreeId.get(worktree.localId) ??
          undefined)
        : worktree.branchGroupingParentWorktreeId,
      groupingOverride: groupingInput?.overrideByWorktreeId?.get(
        worktree.localId,
      ),
      worktree,
    });
    const depthGrouping = groupingInput
      ? computeBranchGroups(
          [...localVisibleRows, ...localHiddenRows].map(toGroupingNode),
          groupingInput.defaultBranches,
          groupingInput.groupingEnabled,
        )
      : undefined;
    const pinnedById = new Map(
      [...localVisibleRows, ...localHiddenRows].map((worktree) => [
        worktree.localId,
        worktree.pinned === true,
      ]),
    );
    const detachedFromPaint = (worktree: SnapshotWorktree): boolean => {
      if (worktree.pinned === true) return true;
      const visited = new Set<string>([worktree.localId]);
      let parentId =
        depthGrouping?.stateById.get(worktree.localId)?.parentId ?? null;
      while (parentId !== null && !visited.has(parentId)) {
        if (pinnedById.get(parentId) === true) return true;
        visited.add(parentId);
        parentId = depthGrouping?.stateById.get(parentId)?.parentId ?? null;
      }
      return false;
    };
    const toPaintedGroupingNode = (
      worktree: SnapshotWorktree,
    ): BranchGroupingNode & { worktree: SnapshotWorktree } => {
      const node = toGroupingNode(worktree);
      return detachedFromPaint(worktree)
        ? { ...node, baseBranch: null, retainedParentId: null }
        : node;
    };
    const grouping = groupingInput
      ? computeBranchGroups(
          localVisibleRows.map(toPaintedGroupingNode),
          groupingInput.defaultBranches,
          groupingInput.groupingEnabled,
        )
      : undefined;
    const nameByWorktreeId = new Map(
      [...localVisibleRows, ...localHiddenRows].map((worktree) => [
        worktree.localId,
        {
          branchName: worktree.branch,
          animalName: worktree.displayName ?? worktree.localId,
        },
      ]),
    );
    const depthBadgeFor = (
      worktreeLocalId: string,
    ): WorktreeRowDepthBadge | undefined => {
      const state = depthGrouping?.stateById.get(worktreeLocalId);
      if (
        !state ||
        state.ancestryDepth < 1 ||
        state.topMostAncestorId === null
      ) {
        return undefined;
      }
      const topMost = nameByWorktreeId.get(state.topMostAncestorId);
      if (!topMost) return undefined;
      const directParent =
        state.parentId !== null && state.parentId !== state.topMostAncestorId
          ? nameByWorktreeId.get(state.parentId)
          : undefined;
      return { depth: state.ancestryDepth, topMost, directParent };
    };
    const rawItemGroupCommands =
      !hidden &&
      !workspaceCommandsDisabled &&
      workspaceCapabilities.itemGrouping === true
        ? itemGroupCommandsFor?.(workspace.localId)
        : undefined;
    const itemGroupCommands: CodeSidebarItemGroupCommands | undefined =
      rawItemGroupCommands === undefined
        ? undefined
        : {
            ...rawItemGroupCommands,
            moveItem: (itemId, drop): void => {
              if (
                !drop.membershipOnly &&
                onReorderGroupedChild !== undefined &&
                visibleRowById.get(itemId)?.pinned === true
              ) {
                const pins = localVisibleRows.filter(
                  (row) => row.pinned === true,
                );
                const remainder = pins.filter((row) => row.localId !== itemId);
                const index = drop.before
                  ? remainder.findIndex((row) => row.localId === drop.before)
                  : drop.after
                    ? remainder.findIndex((row) => row.localId === drop.after) +
                      1
                    : -1;
                const target = index >= 0 ? pins[index]?.localId : undefined;
                if (target && target !== itemId) {
                  onReorderGroupedChild(workspace.localId, itemId, target);
                }
                return;
              }
              rawItemGroupCommands.moveItem(itemId, drop);
            },
          };
    const itemGroupsEnabled =
      itemGroupCommands !== undefined || localItemGroups.length > 0;
    const itemGroupsWithPending = withPendingGroupMember(
      localItemGroups,
      pendingCreates.get(workspace.localId),
    );
    const isGroupableWorktreeUnit = (worktreeId: string): boolean =>
      !isPendingRow(workspace.localId, worktreeId) &&
      capsOf(worktreeId).itemGrouping !== false &&
      depthGrouping?.stateById.get(worktreeId)?.isChild !== true &&
      !commandsDisabledFor(worktreeId) &&
      isWorktreeRemovalInProgress?.(workspace.localId, worktreeId) !== true;
    const rootUnits = grouping
      ? grouping.groups.map((group) => ({
          rootId: group.node.id,
          itemIds: [group.node.id, ...group.children.map((child) => child.id)],
          pinned: group.node.worktree.pinned === true,
          groupable: isGroupableWorktreeUnit(group.node.id),
          recencyMs: Math.max(
            ...[
              group.node.worktree,
              ...group.children.map((child) => child.worktree),
            ].map(
              (row) =>
                toRecencyMs(row.lastActivityAt) ??
                toRecencyMs(row.createdAt) ??
                0,
            ),
          ),
        }))
      : localVisibleRows.map((row) => ({
          rootId: row.localId,
          itemIds: [row.localId],
          pinned: row.pinned === true,
          groupable: isGroupableWorktreeUnit(row.localId),
          recencyMs:
            toRecencyMs(row.lastActivityAt) ?? toRecencyMs(row.createdAt),
        }));
    const selectedItemId =
      selected?.kind === 'worktree' &&
      selected.workspaceLocalId === workspace.localId
        ? selected.worktreeLocalId
        : undefined;
    const itemBlocks: SidebarItemGroupBlock[] = itemGroupsEnabled
      ? buildSidebarItemGroupBlocks(
          rootUnits,
          itemGroupsWithPending,
          itemSortMode,
          selectedItemId,
        )
      : [];
    const selectedItemBlock = selectedItemId
      ? itemBlocks.find((block) =>
          block.visibleItemIds.includes(selectedItemId),
        )
      : undefined;
    const containerByWorktreeId = grouping
      ? new Map(
          localVisibleRows.map((worktree) => {
            const root = grouping.stateById.get(worktree.localId)?.rootId;
            return [worktree.localId, root ? `group:${root}` : 'top'] as const;
          }),
        )
      : undefined;
    const persistedCollapsed = workspace.collapsed === true;
    const collapsed =
      collapsedOverrides[workspace.localId] ?? persistedCollapsed;
    const pairedComputerOf = (id: string): string =>
      parseAuthorityQualifiedId(id)?.authorityId ?? '';
    const pairedCommands = new Map<string, CodeSidebarItemGroupCommands>();
    if (pairedItemGroupCommandsFor !== undefined)
      for (const id of [
        ...pairedVisibleRows.map((row) => row.localId),
        ...pairedItemGroups.map((group) => group.id),
      ]) {
        const computer = pairedComputerOf(id);
        if (pairedCommands.has(computer)) continue;
        const commands = pairedItemGroupCommandsFor(
          workspace.localId,
          computer,
        );
        if (commands !== undefined) pairedCommands.set(computer, commands);
      }
    const pairedBlocks =
      collapsed || (pairedItemGroups.length === 0 && pairedCommands.size === 0)
        ? []
        : pairedItemGroupBlocks(
            pairedVisibleRows,
            pairedItemGroups,
            selectedItemId,
          );
    const pairedLocalCollapse = (
      computer: string,
    ): SidebarItemGroupLocalCollapse =>
      pairedCollapseOf(
        pairedCollapse,
        workspace.localId,
        computer,
        pairedCommands.get(computer),
      );
    const selectedPairedBlock =
      selectedItemId === undefined || selectedItemBlock !== undefined
        ? undefined
        : pairedShownBlocks(
            pairedBlocks,
            pairedLocalCollapse,
            selectedItemId,
          ).find((block) => block.visibleItemIds.includes(selectedItemId));
    const selectedGroupBlock = selectedItemBlock ?? selectedPairedBlock;
    if (worktreeMultiSelect !== undefined) {
      const visibleById =
        itemGroupsEnabled && !collapsed
          ? new Map(localVisibleRows.map((item) => [item.localId, item]))
          : undefined;
      const renderedWorktrees = (
        collapsed
          ? []
          : visibleById !== undefined
            ? itemBlocks.flatMap((block) =>
                block.visibleItemIds.flatMap((id) => {
                  const row = visibleById.get(id);
                  return row ? [row] : [];
                }),
              )
            : grouping
              ? grouping.groups.flatMap((group) => [
                  group.node.worktree,
                  ...group.children.map((child) => child.worktree),
                ])
              : localVisibleRows
      ).filter(
        (worktree) => !isPendingRow(workspace.localId, worktree.localId),
      );
      selectionRowsDraft.set(
        workspace.localId,
        worktreeSelectionRowsFor(
          workspace,
          renderedWorktrees,
          worktreeMultiSelect.isSelectable,
          hostSelected?.kind === 'worktree' &&
            hostSelected.workspaceLocalId === workspace.localId
            ? hostSelected.worktreeLocalId
            : undefined,
        ),
      );
    }
    const archivedItemCount = archivedCount?.(workspace.localId) ?? 0;
    const showsEmptyState =
      !headerless &&
      !collapsed &&
      rows.visible.length === 0 &&
      rows.hidden.length === 0 &&
      itemBlocks.length === 0 &&
      pairedBlocks.length === 0 &&
      !pendingCreates.has(workspace.localId) &&
      archivedItemCount === 0;
    const workspaceSelected =
      selected?.kind === 'workspace' &&
      selected.workspaceLocalId === workspace.localId;
    const sortable = canReorder && !hidden && !headerless;
    const workspaceRemoval = workspaceCapabilities.workspaceRemoval;
    const canRemoveWorkspace =
      onRemoveWorkspace !== undefined &&
      workspaceRemoval !== undefined &&
      workspaceRemoval !== false &&
      workspaceCapabilities.workspaceSettings !== 'full' &&
      workspaceCapabilities.workspaceSettings !== 'details';
    const workspaceContext: WorkspaceSectionSlotContext = {
      workspace,
      selected: workspaceSelected,
      hidden,
      sortable,
      collapsed,
    };
    const canSortWorktree = (worktree: SnapshotWorktree): boolean => {
      const trueStackChild =
        depthGrouping?.stateById.get(worktree.localId)?.isChild === true;
      const paintedStackChild =
        grouping?.stateById.get(worktree.localId)?.isChild === true;
      const canReorderWorktree =
        capsOf(worktree.localId).worktreeReordering === true &&
        canDragSidebarRow(itemSortMode, worktree.pinned === true) &&
        (!itemGroupsEnabled ||
          !trueStackChild ||
          ((worktree.pinned === true || paintedStackChild) &&
            onReorderGroupedChild !== undefined));
      const canDragItemGroupMember =
        itemGroupCommands !== undefined &&
        capsOf(worktree.localId).itemGrouping !== false &&
        worktree.pinned !== true &&
        !trueStackChild;
      return (
        !isPendingRow(workspace.localId, worktree.localId) &&
        (canReorderWorktree || canDragItemGroupMember) &&
        !commandsDisabledFor(worktree.localId) &&
        isWorktreeRemovalInProgress?.(workspace.localId, worktree.localId) !==
          true &&
        !hidden
      );
    };
    const worktreeRowDisplayProps = (
      worktree: SnapshotWorktree,
      rowContext: WorktreeRowSlotContext,
    ): WorktreeRuntimeProjection &
      Pick<ComponentProps<typeof WorktreeRow>, 'branchLabel'> &
      Partial<ComponentProps<typeof WorktreeRow>> => {
      const repolessCoworkRow =
        workspace.type === 'cowork' &&
        (!worktree.branch || worktree.branch === 'cloud');
      const branchIdentityRow =
        capsOf(worktree.localId).worktreeIdPresentation === 'branch';
      return {
        branchLabel:
          deriveWorktreeRowLabel?.(rowContext) ??
          sidebarRowLabel(workspace, worktree),
        branchName: workspace.type === 'cowork' ? undefined : worktree.branch,
        worktreeId: worktree.localId,
        worktreeIdSlot:
          repolessCoworkRow || branchIdentityRow
            ? null
            : (renderWorktreeIdSlot?.(rowContext) ??
              worktree.displayName ??
              worktree.localId),
        ...projectWorktreeRuntime(worktree, {
          hasPendingQuestion: pendingQuestionWorktreeKeys.has(
            worktreeRowKey(workspace.localId, worktree.localId),
          ),
          spaceMuted:
            isWorktreeSpaceMuted?.(workspace.localId, worktree.localId) ===
            true,
        }),
        ...(getWorktreeSetupPhase?.(workspace.localId, worktree.localId)
          ? {
              setupPhase: getWorktreeSetupPhase(
                workspace.localId,
                worktree.localId,
              ),
            }
          : {}),
        queuedRemoval: getWorktreeQueuedRemoval?.(
          workspace.localId,
          worktree.localId,
        ),
        diffStatsStyle: worktreeDiffStatsStyle,
        lastKnownPrStatus: derivePrStatus?.(rowContext),
        doneLabel: deriveDoneLabel?.(rowContext),
        touchTarget: touchTargets,
        textScale: 'sidebar',
        compact:
          repolessCoworkRow ||
          (rowPresentation === 'quiet' && worktree.backend === 'cloud'),
        depthBadge: depthBadgeFor(worktree.localId),
        pinnedToTop: worktree.pinned === true,
        isTearingDownVisual:
          isWorktreeRemovalInProgress?.(workspace.localId, worktree.localId) ===
          true,
      };
    };
    const previewBaseBranches = worktreeHoverPreview
      ? (groupingInput ?? getBranchGrouping?.(workspace))
          ?.baseBranchByWorktreeId
      : undefined;
    const renderRow = (
      worktree: SnapshotWorktree,
      rowHidden: boolean,
      nestedChildDepth?: number,
      pinnedSurface?: 'pin-top' | 'pin-bottom' | 'sticky-slot',
      itemGroupMenuItems?: WorktreeMenuItem[],
      listPosition?: SidebarRowListPosition,
    ): ReactNode => {
      const rowSelected =
        selected?.kind === 'worktree' &&
        selected.workspaceLocalId === workspace.localId &&
        selected.worktreeLocalId === worktree.localId;
      const isPairedRow = isPairedComputerId(worktree.localId);
      const rowCapabilities = capsOf(worktree.localId);
      const pendingRow = isPendingRow(workspace.localId, worktree.localId);
      const removalInProgress =
        isWorktreeRemovalInProgress?.(workspace.localId, worktree.localId) ===
        true;
      const rowContext: WorktreeRowSlotContext = {
        workspace,
        worktree,
        selected: rowSelected,
        hidden: rowHidden,
        sortable:
          pinnedSurface === undefined &&
          canSortWorktree(worktree) &&
          worktreeMultiSelect?.selectModeFor(workspace.localId) !== true &&
          !rowHidden,
        worktreeRemoval: rowCapabilities.worktreeRemoval,
        itemGroupMenuItems,
        ...(pinnedSurface ? { pinnedSurface } : {}),
        groupingState: (depthGrouping ?? grouping)?.stateById.get(
          worktree.localId,
        ),
        groupingContainerId: containerByWorktreeId?.get(worktree.localId),
        structuralDescendantIds: grouping
          ? collectDescendants(
              worktree.localId,
              grouping.structuralChildIdsById,
            )
          : undefined,
      };
      const actions = pendingRow
        ? undefined
        : renderWorktreeActions?.(rowContext);
      const statusSlot = renderWorktreeStatus?.(rowContext);
      const rowKey = worktreeRowKey(workspace.localId, worktree.localId);
      const multiSelection = worktreeMultiSelect?.selection;
      const rowSelectable =
        multiSelection !== undefined &&
        !removalInProgress &&
        !pendingRow &&
        worktreeMultiSelect?.isSelectable(workspace, worktree) === true;
      const selectMode =
        !pinnedSurface &&
        rowSelectable &&
        worktreeMultiSelect?.selectModeFor(workspace.localId) === true;
      const toggleRowSelection = (shiftKey: boolean): void => {
        if (multiSelection === undefined || !rowSelectable) return;
        if (shiftKey) multiSelection.selectRange(workspace.localId, rowKey);
        else multiSelection.toggle(workspace.localId, rowKey);
      };
      const row = (
        <SidebarRowFrame
          key={worktree.localId}
          elementRef={
            pinnedSurface
              ? undefined
              : getRowElementRef(workspace.localId, worktree.localId)
          }
          {...(rowSelected && !pinnedSurface
            ? { 'data-sidebar-selected-item': '' }
            : {})}
          {...(multiSelection !== undefined
            ? {
                [SIDEBAR_SELECTION_ROW_ATTR]:
                  pinnedSurface || pendingRow ? '' : rowKey,
              }
            : {})}
          variant="bare"
          aria-setsize={selectMode ? undefined : listPosition?.setSize}
          aria-posinset={selectMode ? undefined : listPosition?.posInSet}
          role={selectMode ? 'checkbox' : undefined}
          aria-checked={
            selectMode ? multiSelection?.isSelected(rowKey) : undefined
          }
          onFocus={
            onWorktreeIntent && !removalInProgress && !pendingRow
              ? (event): void => {
                  if (event.target === event.currentTarget)
                    onWorktreeIntent(
                      workspace.localId,
                      worktree.localId,
                      'start',
                      'focus',
                    );
                }
              : undefined
          }
          onBlur={
            onWorktreeIntent && !removalInProgress && !pendingRow
              ? (event): void => {
                  if (event.target === event.currentTarget)
                    onWorktreeIntent(
                      workspace.localId,
                      worktree.localId,
                      'end',
                      'focus',
                    );
                }
              : undefined
          }
          selected={rowSelected}
          density={touchTargets ? 'touch' : 'default'}
          aria-disabled={removalInProgress || pendingRow || undefined}
          aria-busy={pendingRow || undefined}
          inert={removalInProgress}
          onClick={
            removalInProgress || pendingRow
              ? undefined
              : (event): void => {
                  const intent =
                    rowSelectable &&
                    worktreeMultiSelect?.selectModeFor(workspace.localId)
                      ? event.shiftKey
                        ? 'range'
                        : 'toggle'
                      : resolveSelectionClick(
                          event,
                          {
                            selectable: rowSelectable,
                            active: multiSelection?.active === true,
                          },
                          isMacPlatform(),
                        );
                  if (intent === 'toggle' || intent === 'range') {
                    event.preventDefault();
                    toggleRowSelection(intent === 'range');
                    return;
                  }
                  if (rowSelectable) {
                    multiSelection?.anchor(workspace.localId, rowKey);
                  } else {
                    multiSelection?.clear();
                  }
                  onSelectWorktree(workspace.localId, worktree.localId);
                }
          }
          onDoubleClick={(event): void => {
            if (
              pinnedSurface ||
              !rowSelectable ||
              event.shiftKey ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey
            )
              return;
            if (
              !(event.target instanceof Element) ||
              !event.currentTarget.contains(event.target) ||
              event.target.closest('button, a, input, [role="menu"]')
            )
              return;
            worktreeMultiSelect?.onSelectItem?.(rowKey);
          }}
          onMouseDown={
            multiSelection === undefined || removalInProgress || !rowSelectable
              ? undefined
              : (event): void => {
                  if (
                    shiftMouseDownSuppressesTextSelection(event, rowSelectable)
                  ) {
                    event.preventDefault();
                  }
                }
          }
          onKeyDown={
            multiSelection === undefined || removalInProgress || pendingRow
              ? undefined
              : (event): void => {
                  if (event.target !== event.currentTarget) return;
                  const intent = resolveSelectionKey(
                    event,
                    {
                      selectable: rowSelectable,
                      active: multiSelection.active,
                      escapeClears: worktreeMultiSelect?.escapeClears === true,
                    },
                    isMacPlatform(),
                  );
                  if (intent === null) return;
                  event.preventDefault();
                  setSelectionFocusKey(null);
                  if (intent === 'toggle') toggleRowSelection(false);
                  else if (intent === 'extend-up' || intent === 'extend-down') {
                    const target = multiSelection.extend(
                      workspace.localId,
                      rowKey,
                      intent === 'extend-up' ? -1 : 1,
                    );
                    if (target !== undefined) {
                      focusSelectionRow(
                        event.currentTarget,
                        SIDEBAR_SELECTION_ROW_ATTR,
                        target,
                      );
                      if (
                        event.currentTarget.ownerDocument.activeElement?.getAttribute(
                          SIDEBAR_SELECTION_ROW_ATTR,
                        ) !== target
                      ) {
                        selectionFocusOriginRef.current = {
                          element: event.currentTarget,
                          workspaceLocalId: workspace.localId,
                        };
                        setSelectionFocusKey(target);
                      }
                    }
                  } else if (intent === 'select-all') {
                    multiSelection.selectAllInList(workspace.localId);
                  } else multiSelection.clear();
                }
          }
          onContextMenu={
            removalInProgress || pendingRow
              ? undefined
              : (event): void => {
                  if (
                    !(event.target instanceof Node) ||
                    !event.currentTarget.contains(event.target)
                  ) {
                    return;
                  }
                  const opened = openWorktreeActionsMenuAt(
                    event.currentTarget,
                    { x: event.clientX, y: event.clientY },
                  );
                  if (opened) event.preventDefault();
                }
          }
        >
          <PopoverWorktreeRow
            rowContext={rowContext}
            useRowOverrides={useWorktreeRowOverrides}
            spaceMuted={
              isWorktreeSpaceMuted?.(workspace.localId, worktree.localId) ===
              true
            }
            renderPipelinePopover={
              isPairedRow ? undefined : renderPipelinePopover
            }
            onPipelineBadgeClick={
              isPairedRow ? undefined : onPipelineBadgeClick
            }
            renderTerminalPopover={
              isPairedRow ? undefined : renderTerminalPopover
            }
            rowProps={{
              ...worktreeRowDisplayProps(worktree, rowContext),
              onIntent:
                onWorktreeIntent && !removalInProgress && !pendingRow
                  ? (phase, source): void =>
                      onWorktreeIntent(
                        workspace.localId,
                        worktree.localId,
                        phase,
                        source,
                      )
                  : undefined,
              hoverPreview:
                worktreeHoverPreview && !pendingRow
                  ? {
                      projectName: workspace.name,
                      projectIcon: (
                        <ProjectAvatarBadge
                          workspaceId={workspace.localId}
                          kind={workspaceType}
                          color={workspace.color}
                          temporary={workspace.temporary}
                          avatarUrl={workspace.avatarUrl}
                          testIdSuffix="-preview"
                        />
                      ),
                      baseBranch:
                        previewBaseBranches?.get(worktree.localId) ?? undefined,
                    }
                  : undefined,
              testIdSuffix: pinnedSurface ? `-${pinnedSurface}` : undefined,
              selected: rowSelected && multiSelection?.active !== true,
              ...(multiSelection !== undefined
                ? {
                    multiSelect: {
                      selected:
                        !pinnedSurface &&
                        rowSelectable &&
                        multiSelection.isSelected(rowKey),
                      selectMode:
                        !pinnedSurface &&
                        rowSelectable &&
                        worktreeMultiSelect?.selectModeFor(workspace.localId),
                      selectable: rowSelectable,
                    },
                  }
                : {}),
              nested: nestedChildDepth !== undefined,
              nestedChildDepth,
              dragHandleSlot: pendingRow
                ? undefined
                : renderWorktreeDragHandle?.(rowContext),
              statusSlot,
              actionChipSlot: actions ? actions.node : undefined,
              actionChipButtonCount: actions?.buttonCount ?? 1,
              archiveAfterPin: actions?.archiveAfterPin,
              dataTestId: pinnedSurface
                ? `${testIds?.worktreeRow?.(workspace.localId, worktree.localId) ?? 'worktree-row'}-${pinnedSurface}`
                : testIds?.worktreeRow?.(workspace.localId, worktree.localId),
              dataWorktreeId: worktree.localId,
              dataWorktreeName:
                pinnedSurface === undefined ? worktree.displayName : undefined,
              dataProjectId: workspace.localId,
              dataBranch: worktree.branch,
            }}
          />
          {pinnedSurface || pendingRow
            ? null
            : renderWorktreeDialogs?.(rowContext)}
        </SidebarRowFrame>
      );
      return rowContext.sortable && !itemGroupsEnabled
        ? (wrapWorktreeRow?.(rowContext, row) ?? row)
        : row;
    };
    const reuseRow = (worktree: SnapshotWorktree, row: ReactNode): ReactNode =>
      rowElements.stabilize(
        worktreeRowKey(workspace.localId, worktree.localId),
        row,
      );
    const renderFlatVisibleList = (): ReactNode => (
      <SidebarList rowGap={worktreeRowGap ?? 'hairline'}>
        {grouping
          ? grouping.groups.map((group) => (
              <Fragment key={group.node.id}>
                <div className="flex flex-col gap-px">
                  {reuseRow(
                    group.node.worktree,
                    renderRow(group.node.worktree, false),
                  )}
                  {group.children.length > 0 && (
                    <div
                      className={
                        worktreeRowGap === 'hairline'
                          ? 'flex flex-col gap-px'
                          : undefined
                      }
                      data-testid="worktree-branch-group-children"
                      data-parent-worktree-id={group.node.id}
                    >
                      {group.children.map((child, childIndex) => (
                        <div
                          key={child.id}
                          className="relative"
                          data-testid="worktree-branch-group-child"
                          data-child-worktree-id={child.id}
                        >
                          <SidebarNestingRail
                            first={childIndex === 0}
                            last={childIndex === group.children.length - 1}
                            bridgeGap={worktreeRowGap === 'hairline'}
                            data-testid="worktree-nesting-rail"
                          />
                          {reuseRow(
                            child.worktree,
                            renderRow(
                              child.worktree,
                              false,
                              depthGrouping?.stateById.get(child.id)
                                ?.ancestryDepth,
                            ),
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </Fragment>
            ))
          : localVisibleRows.map((worktree) =>
              reuseRow(worktree, renderRow(worktree, false)),
            )}
      </SidebarList>
    );
    const pairedListClassName =
      localVisibleRows.length > 0 || itemBlocks.length > 0
        ? 'mt-px'
        : undefined;
    const pairedRowKeys = pairedVisibleRows.map((worktree) =>
      worktreeRowKey(workspace.localId, worktree.localId),
    );
    const renderPairedRow = (
      index: number,
      listPosition?: SidebarRowListPosition,
    ): ReactNode => {
      const worktree = pairedVisibleRows[index];
      const key = pairedRowKeys[index];
      return worktree === undefined || key === undefined
        ? null
        : rowElements.stabilize(
            key,
            renderRow(
              worktree,
              false,
              undefined,
              undefined,
              undefined,
              listPosition,
            ),
          );
    };
    const pairedKeptKeys = [
      selected?.kind === 'worktree' &&
      selected.workspaceLocalId === workspace.localId
        ? worktreeRowKey(workspace.localId, selected.worktreeLocalId)
        : null,
      pendingRevealTarget?.workspaceLocalId === workspace.localId
        ? worktreeRowKey(workspace.localId, pendingRevealTarget.worktreeLocalId)
        : null,
    ].filter((key): key is string => key !== null);
    const pairedVisibleList =
      collapsed ||
      pairedVisibleRows.length === 0 ||
      pairedBlocks.length > 0 ? null : (
        <SidebarRowsList
          className={pairedListClassName}
          rowGap={worktreeRowGap ?? 'hairline'}
          rowKeys={pairedRowKeys}
          windowed
          renderAll={!sectionAtRest}
          keepRenderedKeys={pairedKeptKeys}
          renderRow={renderPairedRow}
        />
      );
    const renderGroupStatus = (block: SidebarItemGroupBlock): ReactNode => {
      const runtime = block.units
        .flatMap((unit) => unit.itemIds)
        .flatMap((id) => {
          const row = visibleRowById.get(id);
          return row
            ? [
                projectWorktreeRuntime(row, {
                  spaceMuted:
                    isWorktreeSpaceMuted?.(workspace.localId, row.localId) ===
                    true,
                }),
              ]
            : [];
        });
      if (runtime.some((row) => row.isStreaming || row.isRunningRun))
        return (
          <span aria-label="Active work in group">
            <LoadingSpinner sizePx={14} decorative />
          </span>
        );
      if (runtime.some((row) => row.hasUnread))
        return <Dot tone="unread" label="Unread work in group" />;
      const backgroundTasks = runtime.reduce(
        (total, row) => total + (row.backgroundTasks ?? 0),
        0,
      );
      return backgroundTasks > 0 ? (
        <AgentStateGlyph state="background" backgroundTasks={backgroundTasks} />
      ) : null;
    };
    const itemGroupUnitLabel =
      workspace.type === 'cowork'
        ? { singular: 'task', plural: 'tasks' }
        : { singular: 'worktree', plural: 'worktrees' };
    const canDragItemRow = (id: string): boolean => {
      const row = visibleRowById.get(id);
      return row !== undefined && canSortWorktree(row);
    };
    const isItemRowSelected =
      worktreeMultiSelect?.selection.active === true
        ? (id: string): boolean =>
            worktreeMultiSelect.selection.isSelected(
              worktreeRowKey(workspace.localId, id),
            )
        : undefined;
    const onItemGroupError = (error: unknown): void =>
      onCreationError?.(workspace.localId, error);
    const pairedStatusContexts = (
      block: SidebarItemGroupBlock,
    ): WorktreeRowSlotContext[] =>
      block.units
        .flatMap((unit) => unit.itemIds)
        .flatMap((id): WorktreeRowSlotContext[] => {
          const worktree = visibleRowById.get(id);
          return worktree
            ? [
                {
                  workspace,
                  worktree,
                  selected: false,
                  hidden: false,
                  sortable: false,
                  worktreeRemoval: false,
                },
              ]
            : [];
        });
    const renderPairedGroupStatus = (
      block: SidebarItemGroupBlock,
    ): ReactNode => {
      if (useWorktreeRowOverrides === undefined)
        return renderGroupStatus(block);
      if (block.id === selectedPairedBlock?.id)
        return (
          <SharedPairedGroupIndicator
            channel={selectedPairedStatus}
            blockId={block.id}
          />
        );
      return (
        <PairedGroupStatus
          contexts={pairedStatusContexts(block)}
          useRowOverrides={useWorktreeRowOverrides}
        />
      );
    };
    const pairedEditor = (
      computer: string,
    ): CodeSidebarItemGroupEditorHandle => {
      const key = pairedCollapseKey(workspace.localId, computer);
      let handle = pairedGroupEditorsRef.current.get(key);
      if (!handle) {
        handle = { current: null };
        pairedGroupEditorsRef.current.set(key, handle);
      }
      return handle;
    };
    const pairedBlocksByComputer = new Map<string, SidebarItemGroupBlock[]>();
    for (const block of pairedBlocks) {
      const computer = pairedComputerOf(block.id);
      const list = pairedBlocksByComputer.get(computer);
      if (list) list.push(block);
      else pairedBlocksByComputer.set(computer, [block]);
    }
    const pairedGroupedList =
      pairedBlocks.length === 0 ? null : (
        <div
          className={
            localVisibleRows.length > 0 || itemBlocks.length > 0
              ? 'mt-px'
              : undefined
          }
        >
          {Array.from(pairedBlocksByComputer, ([computer, blocks]) => (
            <CodeSidebarItemGroups
              key={computer}
              windowRows
              atRest={sectionAtRest}
              blocks={blocks}
              selectedItemId={selectedItemId}
              groups={pairedItemGroups.filter(
                (group) => pairedComputerOf(group.id) === computer,
              )}
              commands={pairedCommands.get(computer)}
              editorHandle={pairedEditor(computer)}
              localCollapse={{
                value: pairedLocalCollapse(computer),
                onChange: (next): void =>
                  setPairedCollapse((held) =>
                    new Map(held).set(
                      pairedCollapseKey(workspace.localId, computer),
                      next,
                    ),
                  ),
              }}
              keepRenderedItemIds={pairedVisibleRows
                .filter(
                  (row) =>
                    pairedComputerOf(row.localId) === computer &&
                    pendingRevealTarget?.workspaceLocalId ===
                      workspace.localId &&
                    pendingRevealTarget.worktreeLocalId === row.localId,
                )
                .map((row) => row.localId)}
              mode="manual"
              rowGap={worktreeRowGap}
              itemGap={worktreeRowGap}
              unitLabel={itemGroupUnitLabel}
              dragEnabled={false}
              canDragRow={(): boolean => false}
              canCreate={false}
              onCreate={(): void => undefined}
              onError={onItemGroupError}
              renderStatus={renderPairedGroupStatus}
              renderPreview={(): ReactNode => null}
              renderRow={(id, menu, _nested, position): ReactNode => {
                const worktree = pairedVisibleRows.find(
                  (row) => row.localId === id,
                );
                return worktree
                  ? rowElements.stabilize(
                      worktreeRowKey(workspace.localId, worktree.localId),
                      renderRow(
                        worktree,
                        false,
                        undefined,
                        undefined,
                        menu,
                        position,
                      ),
                    )
                  : null;
              }}
            />
          ))}
        </div>
      );
    let itemGroupEditor = itemGroupEditorsRef.current.get(workspace.localId);
    if (!itemGroupEditor) {
      itemGroupEditor = { current: null };
      itemGroupEditorsRef.current.set(workspace.localId, itemGroupEditor);
    }
    const editorHandle = itemGroupEditor;
    const selectedItemMenu = (
      surface: 'pin-top' | 'pin-bottom',
    ): WorktreeMenuItem[] | undefined =>
      itemGroupCommands &&
      selectedItemBlock &&
      selectedItemId !== undefined &&
      selectedItemBlock.units.some((unit) => unit.rootId === selectedItemId)
        ? codeSidebarItemGroupRowMenu(
            {
              blocks: itemBlocks,
              groups: localItemGroups,
              mode: itemSortMode,
              commands: itemGroupCommands,
              unitLabel: itemGroupUnitLabel,
              canDragRow: canDragItemRow,
              isItemSelected: isItemRowSelected,
              selectionCount: worktreeMultiSelect?.selection.count,
              onError: onItemGroupError,
              onEdit: (groupId, itemId): void =>
                editorHandle.current?.(groupId, itemId, surface),
            },
            selectedItemBlock,
            selectedItemId,
          )
        : undefined;
    const selectedPairedMenu = (
      surface: 'pin-top' | 'pin-bottom',
    ): WorktreeMenuItem[] | undefined => {
      if (
        selectedPairedBlock === undefined ||
        selectedItemId === undefined ||
        !selectedPairedBlock.units.some(
          (unit) => unit.rootId === selectedItemId,
        )
      )
        return undefined;
      const computer = pairedComputerOf(selectedItemId);
      const commands = pairedCommands.get(computer);
      if (commands === undefined) return undefined;
      const editor = pairedEditor(computer);
      return codeSidebarItemGroupRowMenu(
        {
          blocks: pairedBlocksByComputer.get(computer) ?? [],
          groups: pairedItemGroups.filter(
            (group) => pairedComputerOf(group.id) === computer,
          ),
          mode: 'manual',
          commands,
          unitLabel: itemGroupUnitLabel,
          canDragRow: (): boolean => false,
          onError: onItemGroupError,
          onEdit: (groupId, itemId): void =>
            editor.current?.(groupId, itemId, surface),
        },
        selectedPairedBlock,
        selectedItemId,
      );
    };
    const visibleList = itemGroupsEnabled ? (
      <CodeSidebarItemGroups
        windowRows
        atRest={sectionAtRest}
        blocks={itemBlocks}
        selectedItemId={selectedItemId}
        groups={localItemGroups}
        mode={itemSortMode}
        rowGap={worktreeRowGap}
        itemGap={worktreeRowGap}
        unitLabel={itemGroupUnitLabel}
        labelFor={(id): string | undefined => {
          const worktree = visibleRowById.get(id);
          return worktree && sidebarRowLabel(workspace, worktree);
        }}
        commands={itemGroupCommands}
        editorHandle={editorHandle}
        canDragRow={canDragItemRow}
        selectionCount={worktreeMultiSelect?.selection.count}
        isItemSelected={isItemRowSelected}
        renderStatus={renderGroupStatus}
        onCreate={(groupId): void => {
          void itemGroupCommands?.update?.(groupId, { collapsed: false });
          createWorktree(workspace.localId, groupId);
        }}
        canCreate={canCreateWorktree}
        onError={onItemGroupError}
        onReorderChild={
          onReorderGroupedChild
            ? (activeId, overId): void =>
                onReorderGroupedChild(workspace.localId, activeId, overId)
            : undefined
        }
        renderPreview={(id): ReactNode => {
          const worktree = visibleRowById.get(id);
          if (!worktree) return null;
          const context: WorktreeRowSlotContext = {
            workspace,
            worktree,
            selected: false,
            hidden: false,
            sortable: false,
            worktreeRemoval: false,
          };
          return (
            <WorktreeRowDragPreview
              rowContext={context}
              useRowOverrides={useWorktreeRowOverrides}
              spaceMuted={
                isWorktreeSpaceMuted?.(workspace.localId, worktree.localId) ===
                true
              }
              rowProps={worktreeRowDisplayProps(worktree, context)}
            />
          );
        }}
        renderRow={(id, menu, nested, position): ReactNode => {
          const worktree = visibleRowById.get(id);
          return worktree
            ? reuseRow(
                worktree,
                renderRow(
                  worktree,
                  false,
                  nested
                    ? depthGrouping?.stateById.get(id)?.ancestryDepth
                    : undefined,
                  undefined,
                  menu,
                  position,
                ),
              )
            : null;
        }}
        keepRenderedItemIds={rows.visible
          .filter(
            (row) =>
              pendingRevealTarget?.workspaceLocalId === workspace.localId &&
              pendingRevealTarget.worktreeLocalId === row.localId,
          )
          .map((row) => row.localId)}
      />
    ) : (
      renderFlatVisibleList()
    );
    const sortableWorktreeIds = hidden
      ? []
      : localVisibleRows
          .filter(canSortWorktree)
          .map((worktree) => worktree.localId);
    const wrappedVisibleList =
      (itemGroupsEnabled ? undefined : wrapWorktreeList)?.(
        {
          workspace,
          worktrees: localVisibleRows,
          sortable,
          sortableWorktreeIds,
          containerByWorktreeId,
          renderDragPreview: (worktreeLocalId): ReactNode => {
            const worktree = localVisibleRows.find(
              (candidate) => candidate.localId === worktreeLocalId,
            );
            if (!worktree) return null;
            const previewContext: WorktreeRowSlotContext = {
              workspace,
              worktree,
              selected: false,
              hidden: false,
              sortable: false,
              worktreeRemoval: capsOf(worktree.localId).worktreeRemoval,
            };
            return (
              <WorktreeRowDragPreview
                rowContext={previewContext}
                useRowOverrides={useWorktreeRowOverrides}
                spaceMuted={
                  isWorktreeSpaceMuted?.(
                    workspace.localId,
                    worktree.localId,
                  ) === true
                }
                rowProps={worktreeRowDisplayProps(worktree, previewContext)}
              />
            );
          },
        },
        visibleList,
      ) ?? visibleList;
    const hiddenPlacement =
      hiddenWorktreesPlacement?.(workspace.localId) ?? 'inline';
    const moreHiddenWorktrees =
      hiddenPlacement === 'more' ? localHiddenRows : [];
    const inlineHiddenWorktrees =
      hiddenPlacement === 'inline'
        ? rows.hidden
        : rows.hidden.filter((worktree) =>
            isPairedComputerId(worktree.localId),
          );
    const actionableInlineHiddenIds = inlineHiddenWorktrees
      .filter((worktree) => !isPairedComputerId(worktree.localId))
      .map((worktree) => worktree.localId);
    const selectedHiddenWorktree =
      selected?.kind === 'worktree' &&
      selected.workspaceLocalId === workspace.localId
        ? moreHiddenWorktrees.find(
            (worktree) => worktree.localId === selected.worktreeLocalId,
          )
        : undefined;
    const selectedWorktreeInFlow =
      selected?.kind === 'worktree' &&
      selected.workspaceLocalId === workspace.localId
        ? rows.visible.find(
            (worktree) => worktree.localId === selected.worktreeLocalId,
          )
        : undefined;
    const emphasis = getWorkspaceHeaderEmphasis?.(workspace.localId);
    const hostContextMenuItems =
      isWorkspaceContextMenuAvailable?.(workspace.localId) !== false &&
      (renderWorkspaceContextMenuItems ||
        (workspaceCapabilities.worktreeRecoveryReads === true &&
          recoveryWorkspaceIds.has(workspace.localId)))
        ? (close: () => void): ReactNode => (
            <>
              {workspaceCapabilities.worktreeRecoveryReads === true &&
              recoveryWorkspaceIds.has(workspace.localId) ? (
                <MenuItem
                  data-testid="workspace-review-archive-recovery"
                  onClick={(): void => {
                    close();
                    requestArchiveRecoveryReview(workspace.localId);
                  }}
                >
                  <MenuItemIcon>
                    <ArchiveIcon />
                  </MenuItemIcon>
                  Review archive recovery
                </MenuItem>
              ) : null}
              {renderWorkspaceContextMenuItems?.({ workspace, close })}
            </>
          )
        : undefined;
    const toggleTestId = testIds?.workspaceToggle?.(
      workspace.localId,
      workspace.type,
    );
    const surfaceContext = (
      surface: 'flow' | 'sticky-slot' | 'pin-top' | 'pin-bottom',
    ): WorkspaceSectionSlotContext =>
      surface === 'flow'
        ? workspaceContext
        : { ...workspaceContext, testIdSuffix: `-${surface}` };
    const renderWorkspaceHeader = (
      surface: 'flow' | 'sticky-slot' | 'pin-top' | 'pin-bottom',
    ): ReactNode => (
      <WorkspaceSectionHeader
        forceShowControls={
          surface === 'flow' && emphasis?.forceShowControls === true
        }
        forceShowAddButton={
          surface === 'flow' && emphasis?.forceShowControls === true
        }
        addButtonDataAttrs={
          surface === 'flow' && emphasis?.addAnchor !== undefined
            ? { 'data-onboarding-anchor': emphasis.addAnchor }
            : undefined
        }
        testIdSuffix={surface === 'flow' ? '' : `-${surface}`}
        dataTestId={testIds?.workspaceHeader?.(workspace.localId)}
        canToggleCollapse={workspaceNameTogglesCollapse ? true : undefined}
        name={workspace.name}
        workspaceId={workspace.localId}
        colorHex={workspace.temporary ? undefined : workspace.color}
        fallbackColorHex={workspaceColor(workspace)}
        workspaceType={workspaceType}
        avatarUrl={workspace.avatarUrl}
        backend={
          rowPresentation === 'quiet' && !sidebarHasMixedBackends
            ? undefined
            : (workspaceBackend ?? undefined)
        }
        temporary={workspace.temporary}
        worktreeCount={rows.visible.length + rows.hidden.length}
        pinnedToTop={isWorkspacePinned?.(workspace.localId) === true}
        countPresentation={
          hideWorkspaceCounts
            ? 'hidden'
            : rowPresentation === 'quiet'
              ? 'collapsed-only'
              : 'at-rest'
        }
        textScale="sidebar"
        deferHoverActions
        inlineCollapseChevron={workspaceNameTogglesCollapse === true}
        showCollapseChevron={workspaceNameTogglesCollapse !== true}
        repoCount={workspace.repos?.length}
        repoNames={workspace.repos?.map((repo) => repo.name)}
        collapsed={collapsed}
        warning={
          workspace.warningState === 'missing-scripts' ||
          workspace.warningState === 'mismatch'
            ? 'settings-warning'
            : null
        }
        disableDrag={!sortable}
        primaryButtonDataAttrs={{
          ...(sortable && workspaceNameTogglesCollapse === true
            ? { 'data-workspace-drag-activator': 'label' }
            : {}),
          ...(toggleTestId !== undefined
            ? {
                'data-testid': `${toggleTestId}${
                  surface === 'flow' ? '' : `-${surface}`
                }`,
              }
            : {}),
        }}
        optionsOpensContextMenu={hostContextMenuItems !== undefined}
        hideOptionsForFinePointer={hideWorkspaceOptionsForFinePointer}
        optionsButtonDataAttrs={
          testIds?.workspaceOptionsButton
            ? {
                'data-testid': `${testIds.workspaceOptionsButton}${
                  surface === 'flow' ? '' : `-${surface}`
                }`,
              }
            : undefined
        }
        contextMenuTestId={
          testIds?.workspaceContextMenu
            ? `${testIds.workspaceContextMenu}${
                surface === 'flow' ? '' : `-${surface}`
              }`
            : undefined
        }
        renderContextMenuItems={hostContextMenuItems}
        dragHandleSlot={
          sortable
            ? renderWorkspaceDragHandle?.(surfaceContext(surface))
            : undefined
        }
        touchTarget={touchTargets}
        onToggleCollapse={(): void => {
          const nextCollapsed = !collapsed;
          if (nextCollapsed)
            scheduleStickyCollapseScrollAdjust(
              sectionRootsRef.current.get(workspace.localId) ?? null,
            );
          if (onWorkspaceCollapsedChange) {
            onWorkspaceCollapsedChange(workspace.localId, nextCollapsed);
            return;
          }
          setCollapsedOverrides((previous) => ({
            ...previous,
            [workspace.localId]: nextCollapsed,
          }));
        }}
        onAdd={
          canCreateWorktree
            ? (): void => createWorktree(workspace.localId)
            : undefined
        }
        addDisabled={
          pendingCreates.has(workspace.localId) ||
          emphasis?.addLocked === true ||
          (workspace.type === 'multi-repo' &&
            (workspace.repos?.length ?? 0) === 0)
        }
        addDisabledTitle={
          workspace.type === 'multi-repo' &&
          (workspace.repos?.length ?? 0) === 0
            ? 'Add repos first.'
            : undefined
        }
        onSettings={
          canOpenSettings
            ? (): void => onOpenWorkspaceSettings(workspace.localId)
            : undefined
        }
        contextMenuActions={
          onShareWorkspaceTemplate === undefined ||
          workspaceCapabilities.workspaceSettings !== 'full' ||
          workspace.type !== 'cowork' ||
          workspace.backend === 'remote-control'
            ? undefined
            : [
                {
                  id: 'share-template',
                  label: 'Share template',
                  testId: 'workspace-share-template-menu-item',
                  icon: <ShareIcon />,
                  onSelect: (): void =>
                    onShareWorkspaceTemplate(workspace.localId),
                },
              ]
        }
        onDelete={
          canRemoveWorkspace
            ? (): void => onRemoveWorkspace?.(workspace.localId)
            : undefined
        }
        removalPresentation={
          workspaceRemoval === 'delete' ? 'delete' : 'archive'
        }
      />
    );

    const section = (
      <div
        key={workspace.localId}
        className="relative min-w-0"
        data-workspace-id={headerless ? undefined : workspace.localId}
        data-workspace-expanded={collapsed ? 'false' : 'true'}
        data-sidebar-workspace-id={workspace.localId}
        ref={(node): void => {
          if (node) sectionRootsRef.current.set(workspace.localId, node);
          else sectionRootsRef.current.delete(workspace.localId);
        }}
      >
        <WorkspaceDropIndicator workspaceLocalId={workspace.localId} />
        {selectedPairedBlock?.group?.collapsed === true &&
          useWorktreeRowOverrides !== undefined && (
            <PairedGroupProbes
              key={selectedPairedBlock.id}
              contexts={pairedStatusContexts(selectedPairedBlock)}
              useRowOverrides={useWorktreeRowOverrides}
              channel={selectedPairedStatus}
              blockId={selectedPairedBlock.id}
            />
          )}
        {!headerless && (
          <WorkspaceStickyPins
            workspaceLocalId={workspace.localId}
            renderHeader={(surface): ReactNode => (
              <WorkspaceHeaderCopyFrame
                className="relative min-w-0"
                data-testid={
                  testIds?.workspaceSortableHeader
                    ? `${testIds.workspaceSortableHeader(workspace.localId)}-${surface}`
                    : undefined
                }
                data-sidebar-workspace-sortable-header={
                  surface === 'sticky-slot' && sortable
                    ? workspace.localId
                    : undefined
                }
                dimsWhileDragging={surface === 'sticky-slot'}
              >
                {renderWorkspaceHeader(surface)}
              </WorkspaceHeaderCopyFrame>
            )}
            renderSelectedGroupHeader={
              selectedGroupBlock?.group &&
              (!selectedGroupBlock.group.labelHidden ||
                selectedGroupBlock.group.collapsed)
                ? (surface): ReactNode => (
                    <div
                      className="relative pointer-events-none"
                      inert
                      data-testid={`sidebar-item-group-header-frame-${surface}`}
                    >
                      <SidebarGroupStrip
                        color={sidebarItemGroupColor(
                          selectedGroupBlock.group?.color ?? 'neutral',
                        )}
                      />
                      {selectedGroupBlock.group && (
                        <SidebarItemGroupHeader
                          group={selectedGroupBlock.group}
                          testIdSuffix={`-${surface}`}
                          status={
                            selectedPairedBlock
                              ? renderPairedGroupStatus(selectedPairedBlock)
                              : renderGroupStatus(selectedGroupBlock)
                          }
                          readOnly={
                            selectedPairedBlock !== undefined &&
                            !pairedCommands.has(
                              pairedComputerOf(selectedPairedBlock.id),
                            )
                          }
                          canCreate={selectedPairedBlock === undefined}
                          count={selectedGroupBlock.units.length}
                          unitLabel={{
                            singular: childUnitLabel,
                            plural: childUnitLabelPlural,
                          }}
                          contentId={`${selectedGroupContentId}-${surface}`}
                          onToggle={(): void => undefined}
                          onCreate={(): void => undefined}
                          onMenu={(): void => undefined}
                        />
                      )}
                    </div>
                  )
                : undefined
            }
            renderSelectedRow={
              selectedWorktreeInFlow === undefined
                ? undefined
                : (surface): ReactNode => (
                    <div className="relative">
                      {selectedGroupBlock?.group && (
                        <SidebarGroupStrip
                          color={sidebarItemGroupColor(
                            selectedGroupBlock.group.color,
                          )}
                        />
                      )}
                      {renderRow(
                        selectedWorktreeInFlow,
                        false,
                        undefined,
                        surface,
                        selectedItemMenu(surface) ??
                          selectedPairedMenu(surface),
                      )}
                    </div>
                  )
            }
          />
        )}
        <SidebarSection
          className="min-w-0"
          frame={headerless ? 'plain' : 'group'}
          selected={workspaceSelected}
          data-testid={
            typeof testIds?.workspace === 'function'
              ? testIds.workspace(workspace.localId)
              : testIds?.workspace
          }
          collapsible={false}
          collapsed={collapsed}
          hideHeader={headerless}
          header={
            <WorkspaceHeaderCopyFrame
              className="sidebar-workspace-sticky-header flex min-w-0 flex-1"
              data-testid={
                testIds?.workspaceSortableHeader?.(workspace.localId) ??
                'sidebar-workspace-header'
              }
              data-sidebar-workspace-sortable-header={
                sortable ? workspace.localId : undefined
              }
            >
              {renderWorkspaceHeader('flow')}
            </WorkspaceHeaderCopyFrame>
          }
        >
          {headerless && collapsed && selectedWorktreeInFlow !== undefined && (
            <SidebarList
              className="mt-px min-w-0"
              rowGap={worktreeRowGap ?? 'hairline'}
            >
              {renderRow(selectedWorktreeInFlow, false)}
            </SidebarList>
          )}
          {!collapsed &&
            (rows.visible.length > 0 ||
              rows.hidden.length > 0 ||
              itemBlocks.length > 0 ||
              pairedBlocks.length > 0 ||
              pendingCreates.has(workspace.localId) ||
              archivedItemCount > 0 ||
              renderArchivedSection !== undefined ||
              showsEmptyState) && (
              <div
                className="mt-px min-w-0"
                data-sidebar-folder-content={
                  workspaceType === 'cowork'
                    ? 'cowork-workspace'
                    : 'code-workspace'
                }
              >
                {showsEmptyState ? (
                  <div
                    className={`py-2 ${SIDEBAR_ROW_TEXT_INSET_CLASSNAME} pr-2 text-s fg-quaternary`}
                    data-testid={testIds?.workspaceEmpty?.(workspace.localId)}
                  >
                    {workspaceCapabilities.workspaceContents === false
                      ? 'Not available here yet'
                      : `No ${childUnitLabelPlural}`}
                  </div>
                ) : (
                  <>
                    {(localVisibleRows.length > 0 || itemBlocks.length > 0) &&
                      wrappedVisibleList}
                    {pairedGroupedList ?? pairedVisibleList}
                  </>
                )}
                {hiddenPlacement === 'more' &&
                  selectedHiddenWorktree !== undefined && (
                    <SidebarList className="mt-px" rowGap="hairline" quiet>
                      {renderRow(selectedHiddenWorktree, true)}
                    </SidebarList>
                  )}
                {inlineHiddenWorktrees.length > 0 && (
                  <div
                    className="mt-px min-w-0"
                    data-testid={testIds?.hiddenWorktreesSection}
                  >
                    <HiddenItemsRow
                      {...(hiddenPlacement === 'more' ||
                      renderArchivedSection !== undefined
                        ? {
                            label: `Hidden ${WORKTREE_UNIT_LABEL_PLURAL.toLowerCase()}`,
                          }
                        : {})}
                      count={inlineHiddenWorktrees.length}
                      contextMenuActions={
                        actionableInlineHiddenIds.length > 0
                          ? hiddenWorktreeActions?.(
                              workspace.localId,
                              actionableInlineHiddenIds,
                            )
                          : undefined
                      }
                      contextMenuLabel={`Hidden ${WORKTREE_UNIT_LABEL_PLURAL.toLowerCase()} actions`}
                      expanded={
                        hiddenWorktreesExpanded[workspace.localId] === true
                      }
                      onToggle={(): void =>
                        setHiddenWorktreesExpanded((previous) => ({
                          ...previous,
                          [workspace.localId]:
                            previous[workspace.localId] !== true,
                        }))
                      }
                      dataTestId={testIds?.hiddenWorktreesToggle?.(
                        workspace.localId,
                      )}
                    />
                    {hiddenWorktreesExpanded[workspace.localId] === true && (
                      <SidebarList className="mt-0.5" rowGap="hairline" quiet>
                        {inlineHiddenWorktrees.map((worktree) =>
                          reuseRow(worktree, renderRow(worktree, true)),
                        )}
                      </SidebarList>
                    )}
                  </div>
                )}
                {renderArchivedSection?.(workspace.localId, {
                  hiddenWorktreeCount: moreHiddenWorktrees.length,
                })}
              </div>
            )}
        </SidebarSection>
        {renderWorkspaceDialogs?.({ workspace, canOpenSettings })}
      </div>
    );
    return sortable
      ? (wrapWorkspaceSection?.({ workspace, hidden, sortable }, section) ??
          section)
      : section;
  };

  return (
    <StableRowElementsContext value={rowElements}>
      <div className={className} data-testid={testIds?.root}>
        {projectPage.projects.map((workspace, index) =>
          'node' in workspace ? (
            <Fragment key={workspace.localId}>{workspace.node}</Fragment>
          ) : (
            renderWorkspace(
              workspace,
              false,
              index,
              projectPage.projects.length,
            )
          ),
        )}
        <PendingProjectRows projects={pendingProjects} />
        <UnavailableProjectRows projects={unavailableProjects} />
        <ProjectListPagination
          remainingCount={projectPage.remainingCount}
          expanded={projectPage.expanded}
          onShowMore={projectPage.showMore}
          onShowLess={projectPage.showLess}
          touchTargets={touchTargets}
        />
        {additionalRows}
      </div>
    </StableRowElementsContext>
  );
}
