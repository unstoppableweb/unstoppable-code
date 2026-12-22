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
import { createStableRowElements } from './sidebar/stable-row-elements';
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

/** A host-owned project participating in the shared project list limit. */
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
  /** Section collapsed; the drag handle's icon swaps to a chevron on hover. */
  readonly collapsed: boolean;
  /**
   * Set on the pinned copies of a workspace header (`-sticky-slot`,
   * `-pin-top`, `-pin-bottom`), so a slot rendered into the header — the drag
   * handle's badge — can suffix its fixed test ids the way the header does
   * (CAN-3127). Absent on the in-flow header.
   */
  readonly testIdSuffix?: string;
}

export interface CoworkWorkspaceSlotContext extends WorkspaceSectionSlotContext {
  readonly index: number;
  readonly hasFollowingWorkspace: boolean;
  readonly onSelect?: () => void;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  /**
   * The bulk selection for this workspace's Work Entry rows (CAN-3975);
   * absent where the host wired no Work Entry removal.
   */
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
  /**
   * Set on a pinned COPY of the row (sticky slot, pin bands). Slots rendered
   * into the copy suffix their fixed test ids with it, the way the row does,
   * so a copy's controls never collide with the in-flow row's (CAN-3127).
   */
  readonly pinnedSurface?: 'pin-top' | 'pin-bottom' | 'sticky-slot';
}

/**
 * The row props a host may layer over the snapshot projection from its own
 * live state. The snapshot is the shared, cross-platform source; a host that
 * renders from local stores (desktop) knows some of these sooner or more
 * precisely than its snapshot can carry, and some it alone knows (tool
 * approvals, watchers, the PR body). Identity, selection, layout, and the
 * row-owned pipeline/terminal popover wiring are deliberately not
 * overridable: the surface owns those.
 */
/**
 * Single source of truth for the allowlist: the exported `WorktreeRowOverrideKey`
 * type is derived from this array (below), and `pickWorktreeRowOverrides`
 * filters a host's override object against the SAME array at runtime before
 * it is ever spread onto a row. A type-only allowlist stops a well-typed
 * caller, but does nothing against a loosely-typed value (or an object built
 * from spreading unrelated fields) carrying extra keys past the compiler —
 * `pickWorktreeRowOverrides` is what actually keeps identity, selection, and
 * popover wiring host-unwritable.
 */
const WORKTREE_ROW_OVERRIDE_KEYS = [
  'uiStatus',
  // A cloud task the host is still creating, or failed to (CAN-6098).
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
  // A paired computer's task (CAN-7766): where it runs, and whether that
  // computer can be reached right now.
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
  // The Bot that created the task, when one did (BOTS-21).
  'creatorSlot',
  // A Bot's task waiting for a free slot: the hourglass (CAN-10389).
  'held',
] as const;

export type WorktreeRowOverrideKey =
  (typeof WORKTREE_ROW_OVERRIDE_KEYS)[number];

export type WorktreeRowOverrides = Partial<
  Pick<WorktreeRowProps, WorktreeRowOverrideKey>
>;

/**
 * Copies exactly one allowlisted key from `source` to `target`, generic over
 * a single key `K` so the assignment stays correlated (both sides indexed by
 * the same `K`) without a type cast.
 */
function copyWorktreeRowOverrideKey<K extends WorktreeRowOverrideKey>(
  target: WorktreeRowOverrides,
  source: WorktreeRowOverrides,
  key: K,
): void {
  if (key in source) {
    target[key] = source[key];
  }
}

/**
 * Runtime enforcement of {@link WorktreeRowOverrideKey}: strips any key a
 * host's override hook returns that is not on the allowlist, so identity
 * (`worktreeId`, `workspaceLocalId`, …), selection, and the row-owned
 * pipeline/terminal popover wiring can never be overridden even by a
 * loosely-typed or hand-built override object. Call this on every value a
 * `UseWorktreeRowOverrides` hook returns before spreading it onto a row.
 */
export function pickWorktreeRowOverrides(
  overrides: WorktreeRowOverrides,
): WorktreeRowOverrides {
  const picked: WorktreeRowOverrides = {};
  for (const key of WORKTREE_ROW_OVERRIDE_KEYS) {
    copyWorktreeRowOverrideKey(picked, overrides, key);
  }
  return picked;
}

/**
 * A muted space hides its blue dots (CAN-4378). A host's live overrides carry
 * unread and pipeline state the snapshot mask in `projectWorktreeRuntime`
 * never saw, so they are masked the same way; orange and red states, and live
 * work, still show.
 */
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

/**
 * A HOOK, called once per rendered row (pinned copies included) inside the
 * row's own component. That placement is the point: a host subscribes each
 * row to exactly its own live state with narrow selectors, so that when a
 * live source PUBLISHES a change, a well-behaved host implementation (a
 * per-row selector with a value-level equality check, as the desktop host
 * uses) can re-render only the rows whose own derived state actually
 * changed, rather than the whole rail. This isolation applies only to that
 * publish path — it does not make a row immune to an ordinary React
 * re-render of this component or its own parent, which still re-renders
 * every row once regardless of what this hook does. The host must pass the
 * same function for the lifetime of the surface (hook rules), and should
 * return a memoized object so an unchanged row keeps its identity.
 * Returning `undefined` leaves the snapshot projection untouched.
 */
export type UseWorktreeRowOverrides = (
  context: WorktreeRowSlotContext,
) => WorktreeRowOverrides | undefined;

/**
 * A project's paired rows as their computers group them (CAN-8093): each
 * computer's blocks in that computer's order, after the previous
 * computer's, from its own groups only. Pinned rows lead their computer's
 * blocks; manual order, since that computer's order already decided them.
 */
function pairedItemGroupBlocks(
  rows: readonly SnapshotWorktree[],
  groups: readonly SidebarItemGroup[],
  selectedId: string | undefined,
): SidebarItemGroupBlock[] {
  const computerOf = (id: string): string =>
    parseAuthorityQualifiedId(id)?.authorityId ?? '';
  // A computer with a group it keeps while empty lists it even when none
  // of its rows show.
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

/**
 * The collapse this window keeps for a paired computer's groups in a
 * project: none where that computer takes their collapse itself.
 */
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

/**
 * A project's paired blocks as this window shows them: each computer's
 * groups with the collapse this window keeps for them, which its list
 * applies too. Which rows show (CAN-8347) and the selected row's pinned
 * group header (CAN-8346) read these, so they match the list.
 */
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

/**
 * Whether a collapse held in this window still applies to a paired group:
 * the group is in its project's groups now, unchanged since it was held, and
 * that computer's groups can't be edited from here. It outlasts its project
 * being collapsed and reopened, as the person left it.
 */
function heldPairedCollapseApplies(
  held: { readonly base: SidebarItemGroup },
  group: SidebarItemGroup | undefined,
  editable: boolean,
): boolean {
  return !editable && group === held.base;
}

/**
 * `held` with only the entries that still apply. `editable` holds the keys
 * whose computer's groups can now be edited from here. The same map when
 * nothing goes.
 */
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

/**
 * A project's paired rows its lists don't show (CAN-8347): members of a group
 * collapsed there or here, except pinned rows and the selected one. Each row
 * belongs to its computer's first group naming it, as its list draws it. One
 * pass over the groups, without building their blocks.
 */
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

/** Reads one paired member's live status through the host's row overrides. */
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
  // As a row reads it: a streaming chat, or a workflow running there.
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

/**
 * Reads each member of a collapsed paired group as its row reads it, through
 * the host's row overrides (CAN-8093): its rows are unmounted and a paired
 * task's live status is never on the list's rows. Shows the group's status
 * itself, or publishes it to `channel` for the selected group (CAN-8486),
 * whose entry it clears when it unmounts.
 */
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

/** A collapsed paired group's status, read where it shows. */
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

/**
 * The selected paired group's status, read once and shown by its in-flow
 * header and both pinned copies, which stay mounted while hidden (CAN-8486).
 */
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

/**
 * A row's trailing action chip, with the number of compact buttons it
 * renders. The row reserves hover space for exactly that many so the trailing
 * status (the unread dot, the PR badge) slides out from under the chips rather
 * than painting over one. The host that renders the chip reports the count
 * from the same derivation, so the two cannot drift (CAN-3053).
 */
export interface WorktreeActionsSlot {
  readonly node: ReactNode;
  readonly buttonCount: number;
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
  /**
   * Subset of `worktrees` whose OWN capabilities allow reordering. A host
   * fronting more than one backend must register only these with its DnD
   * context; the rest are rendered without a sortable wrapper and must not
   * become drop targets.
   */
  readonly sortableWorktreeIds: readonly string[];
  readonly containerByWorktreeId?: ReadonlyMap<string, string>;
  /**
   * The row's drag preview: the same row, with the host's live overrides,
   * minus identity and interaction. The DnD wrapper floats it under the
   * pointer while the worktree is dragged.
   */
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

/** Frames a Shift+Up/Down target off the window has to render and take focus. */
const SELECTION_FOCUS_FRAMES = 3;

/**
 * While a row is revealed its list renders every row, so each is placed at
 * its measured height. The row is scrolled to again in each frame where its
 * place moves or it is out of view, until it holds still in view this many
 * frames in a row: a frame's animation callbacks run before the sizes of the
 * rows it rendered are observed, so one still frame can come before they
 * are measured.
 */
const REVEAL_STILL_FRAMES = 3;
const REVEAL_SETTLE_FRAMES = 30;

/**
 * Where `element` sits in its nearest scrolling ancestor's content, which
 * scrolling leaves alone and only a layout change moves, and how far that
 * ancestor is scrolled; null without one.
 */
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
/** Whether `element` lies wholly inside its scrolling ancestor's view. */
function inScrollerView(element: HTMLElement): boolean {
  const scroller = scrollerOf(element);
  if (scroller === null) return true;
  const view = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
}
/** `element`'s nearest scrolling ancestor, if any. */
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

/**
 * Host-driven emphasis on a workspace header's controls, in flow only: an
 * onboarding tour keeps the add button on screen and anchors it.
 */
export interface WorkspaceHeaderEmphasis {
  readonly forceShowControls?: boolean;
  /** Stamped on the add button as `data-onboarding-anchor`. */
  readonly addAnchor?: string;
  /** Locks the add button (a tour step owns the next click). */
  readonly addLocked?: boolean;
}

export interface WorkspaceContextMenuSlotContext {
  readonly workspace: SnapshotWorkspace;
  /** Dismisses the menu; hosts call it once a command has run. */
  readonly close: () => void;
}

export type WorktreeDialogTriggerContext = WorktreeRowSlotContext;

export interface WorktreePopoverSlotContext extends WorktreeRowSlotContext {
  readonly anchorRect: DOMRect | null;
  /**
   * Cancels the pending close so a scrollable popover survives the pointer
   * leaving the badge. Wire into the popover's own hover surface.
   */
  readonly onPopoverMouseEnter: () => void;
  /** Closes the popover once the pointer leaves its hover surface. */
  readonly onPopoverMouseLeave: () => void;
}

export interface WorktreePipelinePopoverSlotContext extends WorktreePopoverSlotContext {
  /**
   * The status the row's badge shows: the snapshot's, or the host's live
   * override (desktop's unseen results live only in its renderer store).
   */
  readonly pipelineStatus: WorktreeRowProps['pipelineStatus'];
  /** Id of the focusable list controlled by the worktree badge. */
  readonly popoverListId: string;
  /** Keeps the popover mounted while its scroll region owns focus. */
  readonly onPopoverFocus: () => void;
  /** Defers closing so focus can return from the list to its badge. */
  readonly onPopoverBlur: () => void;
  /** Dismisses the popover and restores focus to its controlling badge. */
  readonly onPopoverDismiss: () => void;
  /** Focuses the scroll region after an ArrowDown-triggered remount. */
  readonly onPopoverListReady: (list: HTMLElement) => void;
}

interface PopoverWorktreeRowProps {
  readonly rowContext: WorktreeRowSlotContext;
  readonly rowProps: ComponentProps<typeof WorktreeRow>;
  readonly useRowOverrides?: UseWorktreeRowOverrides;
  /** The row's space is muted: live overrides lose their blue dots too. */
  readonly spaceMuted?: boolean;
  readonly renderPipelinePopover?: (
    context: WorktreePipelinePopoverSlotContext,
  ) => ReactNode;
  readonly onPipelineBadgeClick?: () => void;
  readonly renderTerminalPopover?: (
    context: WorktreePopoverSlotContext,
  ) => ReactNode;
}

/** Keeps badge-hover state inside its row so siblings never render on hover. */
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
  // Runtime-enforce the allowlist: a host hook that returns extra keys (a
  // loosely-typed variable, or an object built by spreading unrelated
  // fields) must not be able to override row identity or selection just
  // because `WorktreeRowOverrideKey` narrowed its TYPE. See
  // `pickWorktreeRowOverrides`.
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
  const pipelineEnabled = renderPipelinePopover !== undefined;
  const terminalEnabled = renderTerminalPopover !== undefined;
  const pipelinePopoverListId = useId();

  // Leaving the badge cannot close the pipeline popover instantly: the
  // pointer needs a moment to cross the gap into it, which then cancels the
  // pending hide.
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
              // A mouse click also reaches the row, which selects it.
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

/**
 * A worktree row's drag preview. Runs the host's override hook like the row
 * it copies, so the preview carries the same live status and diff stats, but
 * renders no identity attributes: automation and dnd tooling address the
 * in-flow row, never its floating copy.
 */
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
  // Same runtime allowlist enforcement as `PopoverWorktreeRow` (CAN-3053
  // finding 2): the preview is a second spread site for the same host
  // override value and must not let a loosely-typed override object smuggle
  // identity/selection past the drag preview's own deliberately-omitted
  // `data-*`/`selected` props either.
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
  /** The project header itself; pinned copies suffix their own ids. */
  readonly workspaceHeader?: (workspaceLocalId: string) => string;
  /** The header's name/collapse button; receives the workspace type. */
  readonly workspaceToggle?: (
    workspaceLocalId: string,
    workspaceType: string,
  ) => string;
  /**
   * The header's sortable wrapper — the drag surface around the header, in
   * flow and again around each pinned copy (suffixed by surface).
   */
  readonly workspaceSortableHeader?: (workspaceLocalId: string) => string;
  /** The header's hover-revealed options button; pinned copies suffix it. */
  readonly workspaceOptionsButton?: string;
  /** The header's right-click / options menu; pinned copies suffix it. */
  readonly workspaceContextMenu?: string;
  /** The line an expanded workspace with no rows shows in their place. */
  readonly workspaceEmpty?: (workspaceLocalId: string) => string;
  readonly worktreeRow?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => string;
  readonly hiddenWorktreesToggle?: (workspaceLocalId: string) => string;
  /** The hidden-worktrees disclosure and its rows, per workspace. */
  readonly hiddenWorktreesSection?: string;
}

export interface WorkspacesSidebarSectionsProps {
  readonly state: WorkspaceSectionsSnapshot;
  /**
   * Baseline for chrome that addresses no particular row, and the fallback
   * for `capabilitiesFor`.
   */
  readonly capabilities: CanopyCapabilities;
  /**
   * Per-row capability resolution, addressed by any workspace or worktree
   * local id. Hosts whose client fronts more than one backend supply it so
   * each row answers from the client that actually implements it; omitted,
   * every row falls back to `capabilities` and rendering is unchanged.
   */
  readonly capabilitiesFor?: (localId: string) => CanopyCapabilities;
  readonly selected: WorkspacesSidebarSelection;
  readonly onSelectWorkspace?: (workspaceLocalId: string) => void;
  /**
   * Desktop's project header. A tree workspace's name toggles collapse on
   * every host; this adds desktop's presentation around it — the disclosure
   * chevron swaps in over the icon instead of a trailing chevron, an empty
   * project still toggles, and the name doubles as a drag activator — and
   * makes flat workspace names toggle rather than select.
   */
  readonly workspaceNameTogglesCollapse?: boolean;
  readonly onSelectWorktree: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  /**
   * Bulk selection (CAN-3975): Cmd/Ctrl-click, Shift-click, `x`, and the row
   * menu's Select. Absent: every click navigates.
   */
  readonly worktreeMultiSelect?: WorktreeMultiSelectBinding;
  /** The Work Entry bulk selection a cowork workspace's rows bind to. */
  readonly workEntryMultiSelectFor?: (
    workspaceLocalId: string,
  ) => WorkEntryMultiSelectBinding | undefined;
  /** Intent on a worktree row, addressed with the same ids as selection. */
  readonly onWorktreeIntent?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    phase: 'start' | 'end',
    source: 'pointer' | 'focus',
  ) => void;
  readonly touchTargets?: boolean;
  readonly className?: string;
  /**
   * Presentation profile for the workspace section header and its rows.
   *
   * - `'detailed'` (default) — today's rendering everywhere: backend pip always
   *   on, count at rest, worktree name under every row.
   * - `'quiet'` — the backend pip renders only when the sidebar actually holds
   *   more than one backend (a glyph repeated down every row distinguishes
   *   nothing) and the count shows only while a section is collapsed.
   *
   * Repo-backed and remote-control rows keep their worktree name under BOTH
   * profiles, and repoless cowork rows drop it under both — the local id is
   * unreadable (`cloud:task:<uuid>`) and there is no branch, PR, or diff to
   * replace it. The web chat sidebar renders `'detailed'`, the desktop
   * profile (web chat parity, slice 6).
   */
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
  /**
   * Host-owned replacement for the row's worktree name line (desktop: the
   * launch script's stop control). Returning nothing keeps the plain name.
   */
  readonly renderWorktreeIdSlot?: (
    context: WorktreeRowSlotContext,
  ) => ReactNode;
  readonly renderWorkspaceDialogs?: (
    context: WorkspaceDialogTriggerContext,
  ) => ReactNode;
  /**
   * Host-owned rows for a workspace header's right-click menu, which the
   * header's hover options button opens too. Omitted hosts keep only the
   * shared `Share template` item (and no menu at all where that is absent).
   */
  readonly renderWorkspaceContextMenuItems?: (
    context: WorkspaceContextMenuSlotContext,
  ) => ReactNode;
  /** Host verdict per workspace; see `SidebarSurfaceProps`. */
  readonly isWorkspaceContextMenuAvailable?: (
    workspaceLocalId: string,
  ) => boolean;
  readonly getWorkspaceHeaderEmphasis?: (
    workspaceLocalId: string,
  ) => WorkspaceHeaderEmphasis | undefined;
  /**
   * Host-owned: the project is pinned to the top of the Projects list, so its
   * header shows the pin mark. The portable snapshot carries no workspace pin;
   * a host that offers project pinning reports it here.
   */
  readonly isWorkspacePinned?: (workspaceLocalId: string) => boolean;
  /**
   * Host-owned setup/teardown phase for a row, over the snapshot's. Desktop
   * tracks setup and teardown runs in its renderer, not in the snapshot.
   */
  readonly getWorktreeSetupPhase?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => WorktreeSetupPhase | undefined;
  /**
   * Host-owned: the row's removal is in flight. The row stays listed, muted
   * and inert (no selection, no hover actions) until the host lets it go.
   */
  readonly isWorktreeRemovalInProgress?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /** The removal a row waits for in the rail's bulk removal queue. */
  readonly getWorktreeQueuedRemoval?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => 'archive' | 'delete' | undefined;
  /**
   * Host-owned: the row's space is muted, so its blue dots (unread chats, an
   * unseen pipeline success) and the group rollup's unread dot are hidden.
   */
  readonly isWorktreeSpaceMuted?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  /**
   * Host veto on listing a snapshot row: desktop drops a row the moment its
   * store lets go of it (an archive in flight) while the snapshot still
   * carries it. `false` hides the row; omitted keeps every snapshot row.
   */
  readonly isWorktreeListed?: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => boolean;
  readonly renderCoworkWorkspace?: (
    context: CoworkWorkspaceSlotContext,
  ) => ReactNode;
  /**
   * Omission keeps the archived section completely absent. With hidden
   * worktrees placed behind More, the host's row counts them too.
   */
  readonly renderArchivedSection?: (
    workspaceLocalId: string,
    context: { readonly hiddenWorktreeCount: number },
  ) => ReactNode;
  /**
   * Where a workspace's hidden worktrees go. `'inline'` (the default) lists
   * them under a Hidden row; `'more'` leaves them to the More page, which
   * the host's archived section opens, and the list keeps only a selected
   * hidden worktree so the open one stays visible.
   */
  readonly hiddenWorktreesPlacement?: (
    workspaceLocalId: string,
  ) => 'inline' | 'more';
  /**
   * Bulk actions on a workspace's Hidden worktrees row, offered from its
   * right-click menu. Empty or omitted leaves the row without a menu.
   */
  readonly hiddenWorktreeActions?: (
    workspaceLocalId: string,
    worktreeLocalIds: readonly string[],
  ) => readonly WorkspaceSectionHeaderContextAction[];
  readonly archivedCount?: (workspaceLocalId: string) => number | undefined;
  /** How the project list orders its rows; omitted keeps manual order. */
  readonly projectOrdering?: SidebarProjectOrdering;
  readonly renderWorktreeDialogs?: (
    context: WorktreeDialogTriggerContext,
  ) => ReactNode;
  /** Desktop host point for the existing per-row pipeline status popover. */
  readonly renderPipelinePopover?: (
    context: WorktreePipelinePopoverSlotContext,
  ) => ReactNode;
  /**
   * A mouse click on a row's pipeline badge, after the row takes the click
   * and selects itself. Desktop opens the activity panel, which marks the
   * row's finished runs seen.
   */
  readonly onPipelineBadgeClick?: () => void;
  /** Desktop host point for the existing per-row terminal status popover. */
  readonly renderTerminalPopover?: (
    context: WorktreePopoverSlotContext,
  ) => ReactNode;
  /**
   * Host-owned live row state layered over the snapshot projection. See
   * {@link UseWorktreeRowOverrides}: it is a hook, run inside each row.
   */
  readonly useWorktreeRowOverrides?: UseWorktreeRowOverrides;
  /** Desktop host point for mapping native PR state into the shared badge. */
  readonly derivePrStatus?: (
    context: WorktreeRowSlotContext,
  ) => WorktreeRowPrStatus | undefined;
  /** Desktop host point for deriving native completion copy per row. */
  readonly deriveDoneLabel?: (
    context: WorktreeRowSlotContext,
  ) => string | undefined;
  /**
   * Host point for a row's display title (desktop early access: the name of
   * the chat that started the worktree). Returning nothing keeps the stored
   * label, then the branch. Display only: rename dialogs still read the
   * stored label.
   */
  readonly deriveWorktreeRowLabel?: (
    context: WorktreeRowSlotContext,
  ) => string | undefined;
  readonly onOpenWorkspaceSettings?: (workspaceLocalId: string) => void;
  /**
   * Right-click `Share template` on a workspace row. Omitted by hosts that
   * cannot serve it — the read-only rail has no settings dialog to open, so
   * the item (and, with it, the whole menu) is dropped rather than disabled.
   */
  readonly onShareWorkspaceTemplate?: (workspaceLocalId: string) => void;
  /**
   * Row-level workspace removal. Rendered on the section header only where the
   * row reports `workspaceRemoval` and has no settings dialog to hang it in
   * (`workspaceSettings` unset or `false`); hosts with a settings dialog keep removal
   * in its danger tab.
   */
  readonly onRemoveWorkspace?: (workspaceLocalId: string) => void;
  readonly onWorkspaceCollapsedChange?: (
    workspaceLocalId: string,
    collapsed: boolean,
  ) => void;
  readonly visibleWorkspaceIds?: ReadonlySet<string>;
  /** Bound the mounted rows in a top-level project list. */
  readonly paginateProjects?: boolean;
  /**
   * Names this list in a host's pagination memory
   * (`SidebarListMemoryContext`), so two lists in one sidebar keep
   * their own page.
   */
  readonly projectPaginationKey?: string;
  /**
   * Tree workspaces render their rows without the project header, its pinned
   * copies, or a drag activator: the rows of a tree-shaped Chats owner, whose
   * section header (`StandaloneChatsSidebarSection`) stands in for it
   * (CAN-3898). Collapsed, only the selected row stays, as a collapsed Chats
   * section keeps its selection. The host's own wrapper carries the
   * workspace's `data-workspace-id`, so this list does not repeat it.
   */
  readonly headerless?: boolean;
  /** Project headers drop their row counters. */
  readonly hideWorkspaceCounts?: boolean;
  /**
   * Project headers drop their hover `•••` for fine pointers; the same menu
   * opens by right-click, and touch keeps the button.
   */
  readonly hideWorkspaceOptionsForFinePointer?: boolean;
  /** A short hover on a worktree row opens its preview card. */
  readonly worktreeHoverPreview?: boolean;
  /**
   * Space between worktree rows. Unset keeps each list's own rhythm (1px in
   * the flat list, none inside an item group or a stack); `hairline` is 1px
   * everywhere, stacks and item groups included, like the nav rows above.
   */
  readonly worktreeRowGap?: 'hairline';
  /** Host-owned targets to keep mounted beyond the page limit. */
  readonly retainedWorkspaceIds?: readonly (string | null | undefined)[];
  /**
   * Selected Personal/organization context (CAN-2954). Rows owned by another
   * context are hidden before every other rule; omitted keeps today's list.
   */
  readonly context?: WorkspaceContext;
  /** Personal checkouts linked by the host to the selected organization. */
  readonly linkedPersonalWorkspaceIds?: readonly string[];
  /**
   * Rendered instead of nothing when an organization context has no rows at
   * all; hosts supply the empty state (a `None found` row, or why the
   * organization cannot list projects).
   */
  readonly renderContextEmptyState?: () => ReactNode;
  /**
   * Rendered whenever the list has no project rows and no hidden ones, in
   * every context, ahead of the context empty state: how the surface learns
   * the list is empty from the list that decides it. Host rows in
   * `additionalRows` still count as content.
   */
  readonly emptyListMark?: ReactNode;
  /**
   * Host-owned rows appended after the workspace list — desktop's organization
   * project placeholders (CAN-2955). They are deliberately not workspaces and
   * never reach `partitions`, so they also suppress the context empty state.
   */
  readonly additionalRows?: ReactNode;
  /**
   * Projects a host is still adding (a clone with no workspace row yet). They
   * render after the paged list and outside pagination, and count as content
   * for the empty state. Unlike `additionalRows`, no host visibility rule
   * applies to them: the host passes exactly the rows it wants shown.
   */
  readonly pendingProjects?: readonly SidebarPendingProject[];
  /**
   * Indexed projects whose settings the host could not read, so they have no
   * workspace row (CAN-7883). Like `pendingProjects`, they render after the
   * paged list, count as content for the empty state, and are exactly the
   * rows the host wants shown in this context.
   */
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
  /**
   * `options.worktreeId` is the surface's claimed id, sent only for a
   * workspace that publishes `worktreeIdClaimPrefix`. The result's
   * `worktreeId` is authoritative either way. `undefined` means the host
   * started no create (a navigation-only rail hands off to another page),
   * so the pending row is dropped at once.
   */
  readonly onCreateWorktree: (
    workspaceLocalId: string,
    sidebarItemGroupId?: string,
    options?: WorktreeCreateOptions,
  ) => Promise<WorktreeCreateResult | undefined>;
  /**
   * The host wires worktree creation (it supplies `onCreateWorktree`). Not
   * sufficient on its own: each project's `+` also needs that project's own
   * client to report `worktreeCreation` through `capabilitiesFor` (or
   * `capabilities`), so a mixed list answers per project.
   */
  readonly creationEnabled?: boolean;
  /**
   * Per-workspace TRANSIENT host-state gate: `true` ⇒ that row's host cannot
   * accept commands right now, so its mutation affordances are withheld while
   * read-only ones stay. Deliberately separate from `capabilities` /
   * `capabilitiesFor`, which say what a row's client structurally implements
   * (see the REG-2804 design §2) — this axis can flap, that one cannot.
   *
   * Resolved per ROW rather than per list: a host fronting more than one backend
   * renders both in one list, and one unreachable backend must not withdraw the
   * other's affordances. Omitted (the desktop host) ⇒ nothing is gated.
   */
  readonly isWorkspaceCommandDisabled?: (workspaceLocalId: string) => boolean;
  readonly itemGroupCommandsFor?: (
    workspaceLocalId: string,
  ) => CodeSidebarItemGroupCommands | undefined;
  /**
   * A paired computer's group commands in this project, by its authority
   * id (`computer-<deviceId>`), for its groups listed here (CAN-8093).
   * Undefined lists its groups read-only.
   */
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
  /**
   * Reports the `worktreeRowKey` values of task rows currently rendered in the
   * sidebar after project pagination, project collapse, and Hidden tasks
   * disclosure state are applied.
   */
  readonly onRenderedWorktreeKeysChange?: (
    worktreeKeys: ReadonlySet<string>,
  ) => void;
}

/**
 * The wrapper around one copy of a workspace header (in flow or in the rail's
 * sticky slot). While that workspace is the active drag source, the drag
 * copies dim to 60% and mark themselves, as the desktop section's copies do;
 * the selected-item pin copies are not drag surfaces and never dim.
 */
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

/**
 * The landing-edge line a project drag draws on the project under it. Reads the
 * sortable list's context, so it renders nothing outside a drag or a sortable
 * host.
 */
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
  // Every sidebar list keeps 1px between rows, in both sidebar modes.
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
  // A waiting question is carried per chat on the wire; the row dot is per
  // worktree. Keyed on the summaries array so a snapshot that did not change
  // them keeps the set (and every row's projection) stable.
  const pendingQuestionWorktreeKeys = useMemo(
    () => rollUpPendingQuestionWorktreeKeys(state.chatSummaries),
    [state.chatSummaries],
  );
  // Per workspace: opens its group list's editor from the selected row's
  // pinned copy, whose menu is built here rather than by the list.
  const itemGroupEditorsRef = useRef(
    new Map<string, CodeSidebarItemGroupEditorHandle>(),
  );
  // Per project and paired computer: opens that computer's group editor from
  // the selected row's pinned copy (CAN-8370).
  const pairedGroupEditorsRef = useRef(
    new Map<string, CodeSidebarItemGroupEditorHandle>(),
  );
  // Per workspace: its section root, for the collapse scroll correction.
  const sectionRootsRef = useRef(new Map<string, HTMLElement>());
  const [collapsedOverrides, setCollapsedOverrides] = useState<
    Record<string, boolean>
  >({});
  // This window's collapse of paired groups their computer can't have
  // edited from here, per project and computer. Held here rather than in
  // each list so the rows it hides count as off screen (CAN-8347) and the
  // selected row's pinned group header matches the list's (CAN-8346).
  const [pairedCollapse, setPairedCollapse] = useState<
    ReadonlyMap<string, SidebarItemGroupLocalCollapse>
  >(new Map());
  // The held entries whose computer's groups can now be edited from here.
  // Asked each render, since a host may pass its commands inline, but only
  // for computers holding an entry; its readers depend on this key instead.
  const editablePairedCollapseKey = [...pairedCollapse.keys()]
    .filter((key) => {
      const { workspaceLocalId, computer } = splitPairedCollapseKey(key);
      return (
        pairedItemGroupCommandsFor?.(workspaceLocalId, computer)?.update !==
        undefined
      );
    })
    .join('\0');
  // The selected row's pinned group header controls nothing it could name.
  const selectedGroupContentId = useId();
  const [selectedPairedStatus] = useState(createPairedStatusChannel);
  const [hiddenWorktreesExpanded, setHiddenWorktreesExpanded] = useState<
    Record<string, boolean>
  >({});
  // A Shift+Up/Down target outside a long list's window (CAN-8077): its
  // section renders every row until it is given focus (CAN-8136).
  const [selectionFocusKey, setSelectionFocusKey] = useState<string | null>(
    null,
  );
  // The row the Shift+Up/Down came from, and its workspace: focus is given to
  // the target only while it is still on that row, which may be a pinned
  // copy outside the section, or in that workspace's section (or nowhere).
  const selectionFocusOriginRef = useRef<{
    element: HTMLElement;
    workspaceLocalId: string;
  } | null>(null);
  // The target renders in the commit that sets the key; a few frames more
  // cover a row that mounts later.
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
  // One pending create per workspace, rendered as a synthetic row through the
  // real row pipeline until the host lists the created worktree.
  const [pendingCreates, setPendingCreates] =
    useState<ReadonlyMap<string, PendingWorktreeCreate>>(NO_PENDING_CREATES);
  // Bumped when a pending create's deadline passes, to re-run the release.
  const [pendingCreateClock, setPendingCreateClock] = useState(0);
  const pendingCreateCounter = useRef(0);
  // A create may select at registration, before persistence or its snapshot
  // finishes. Never let a late receipt overwrite newer navigation, including
  // away-and-back to the same target. Count committed structural changes only.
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
  // A windowed list places the rows it hasn't rendered from an estimate, so
  // while a row is revealed its section renders every row, as a plain list
  // does, and windows them again once the row holds still.
  const [settlingReveal, setSettlingReveal] = useState<string | null>(null);
  // The reveal whose settling is current; a newer one ends the older one's.
  const revealAttemptRef = useRef(0);
  // The settling reveal's row and attempt, set as it starts. The one thing
  // any effect or frame reads to tell which reveal is settling: the
  // rendered state above lags a commit behind a row that mounts and
  // starts its reveal during layout.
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
  // While its attempt still owns navigation (no selection change since the
  // click), the latest pending row renders selected and every other row
  // unselected. Navigating elsewhere drops the override.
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
  // The snapshot with each pending create's synthetic row merged in, so
  // listing, ordering, grouping and filtering treat it exactly as they will
  // treat the created row. The snapshot's own array when nothing is pending.
  const worktrees = useMemo(
    () => mergePendingCreateRows(workspaces, state.worktrees, pendingCreates),
    [pendingCreates, state.worktrees, workspaces],
  );
  const isPendingRow = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): boolean =>
    isPendingCreateRow(pendingCreates, workspaceLocalId, worktreeLocalId);
  // Sidebar-wide, not per workspace: the pip exists to say WHERE work runs, so
  // it earns its place only when the sidebar holds more than one answer. Cheap
  // single pass over the same rows the sections already read.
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
    // Per scope: each Personal or organization context keeps its own page.
    // The `:all` suffix keeps pages remembered before the Show choice left.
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
      // A paired row in a group collapsed there or here isn't on screen
      // (CAN-8347): its list shows only the selected one.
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
    // Hidden projects need no pass of their own: the Show choice puts them
    // in this same list in place of the visible ones.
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
  // The single capability-resolution site in this component. Every affordance
  // below reads through it with the id of the thing it actually addresses.
  const capsOf = (localId: string): CanopyCapabilities =>
    capabilitiesFor?.(localId) ?? capabilities;
  // Its transient-host-state counterpart, resolved the same way and for the same
  // reason: in a mixed list one leg being unreachable must not speak for the
  // other. A row needs BOTH — structurally capable, and reachable right now.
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
      // Scroll the row itself (it carries the automation attributes the
      // desktop suite records), at once, as every row of its list renders.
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
          // The rows around it were measured and moved it, or a correction
          // they made moved the sidebar away from it: scroll again.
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
  // A paired computer's rows are reused while unchanged, so this computer's
  // own updates do not render every one of them again (CAN-8047). Local and
  // cloud rows render as before.
  const [pairedRowElements] = useState(createStableRowElements);
  useEffect(() => {
    pairedRowElements.sweep();
  });

  // Release a pending create only once the host lists its row: in the
  // snapshot AND not vetoed by `isWorktreeListed` (desktop hides a snapshot row
  // until its projects store has it). Until then the synthetic row stands in.
  // A layout effect, so the release and its selection land before paint.
  useLayoutEffect(() => {
    if (pendingCreates.size === 0) return;
    const now = Date.now();
    const finished = new Map<string, PendingWorktreeCreate>();
    pendingCreates.forEach((entry, workspaceLocalId) => {
      // Abandon without an error when the workspace leaves the snapshot or
      // its host stops accepting commands (a dropped Portal pairing).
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
      // Several additions at once cannot be correlated: release unselected.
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
      // Nothing releases before the host answers. Another create can take the
      // claimed id first (the host's generator can't see client claims), so a
      // claim appearing proves nothing yet; the host's `completed` id, or the
      // snapshot once it answered `pending`, names the row.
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
      // A row that never arrives must not pin an inert selected row forever,
      // nor may a completed create's row the host keeps vetoing. An in-flight
      // create whose row is listed, but vetoed or not yet confirmed by the
      // host, waits for its result instead, up to the backstop.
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
  // Wakes the release above at the next future deadline. Past deadlines are
  // skipped, so an entry whose row is listed but still vetoed cannot spin.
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
    // Another target ends a settling reveal, whether or not its row is
    // rendered yet; desktop's clearing the request once the row mounts
    // doesn't.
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

  // The rows each workspace renders, in order, for ranges and select-all.
  // Filled while rendering and reported once the render commits.
  const selectionRowsDraft = new Map<string, SidebarSelectionRow[]>();
  // Every reader already ignores a held paired collapse its group no longer
  // allows; it is dropped too, so it can't return however the group left.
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
        {/* The host decides what an empty list says, per context. */}
        {renderContextEmptyState?.()}
      </>
    );
  }

  const createWorktree = (workspaceLocalId: string, groupId?: string): void => {
    if (pendingCreates.has(workspaceLocalId)) return;
    const revision = selectionRevision.current.revision;
    // Object identity owns cleanup: a snapshot can release A before its
    // receipt arrives, allowing B to start in the same workspace.
    const attempt = { selectionRevision: revision };
    pendingAttempts.current.set(workspaceLocalId, attempt);
    const baseline =
      workspaceWorktreeIds(state.worktrees).get(workspaceLocalId) ??
      new Set<string>();
    const workspace = workspaces.find(
      (candidate) => candidate.localId === workspaceLocalId,
    );
    // Claim the id and name only where the workspace says its host honors
    // claims; otherwise a temporary key stands in and the baseline diff
    // resolves it.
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
        // No create was started: nothing will arrive for this row.
        if (result === undefined) {
          clearPendingAttempt();
          return;
        }
        // A `pending` result (the Portal) keeps the entry; the snapshot
        // resolves it.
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
        // The host's id is authoritative: a rejected claim re-keys the
        // pending row once. The entry stays until the host lists the row,
        // and the release selects it then: a host may answer before its
        // snapshot lists the row (the Portal does), and a selection of a row
        // the host doesn't list yet could be replaced by its fallback. The
        // attempt stays in `pendingAttempts` on purpose: the release checks
        // it is still current before selecting.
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
    // The ONE creation decision for this project, read by every entry point
    // that creates a worktree in it (the header `+` and the item-group
    // create affordances). Creation is the host's wiring AND this project's
    // own client: only a client that reports `worktreeCreation` implements
    // `worktree.create` for it (default-deny), so a project in a mixed list
    // answers for itself rather than for the list.
    const canCreateWorktree =
      creationEnabled &&
      workspaceCapabilities.worktreeCreation === true &&
      !workspaceCommandsDisabled;
    const canOpenSettings =
      (workspaceCapabilities.workspaceSettings === 'full' ||
        workspaceCapabilities.workspaceSettings === 'details') &&
      onOpenWorkspaceSettings !== undefined;
    // PLACEMENT, so it reads layout — not `type`. A cloud workspace classifies
    // as `cowork` but projects its chats into `worktrees`, so it must fall
    // through to the tree branch below; routing it here would hand it to the
    // standalone-chats projection and every cloud chat would vanish (REG-2819).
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
    // The paint order nests by parent as the host resolves it: its retained
    // parent entry (null detaches a pinned row) and its `ungroup` override
    // win over the snapshot's parent, so an ungrouped row lists flat at
    // once, as it did on desktop.
    // A pending create's row bypasses the host veto: it stands in until
    // the host lists the created row.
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
    // Older desktops omitted their manual default. Cloud rows keep recency
    // when no explicit mode is supplied; row ownership remains authoritative.
    const workspaceBackend = deriveWorkspaceBackend(workspace, listedWorktrees);
    const itemSortMode: SidebarSortMode =
      workspace.itemSortMode ??
      (workspaceBackend === 'cloud' ? 'last-updated' : 'manual');
    const rows = partitionWorktrees(
      listedWorktrees,
      workspace.localId,
      itemSortMode,
    );
    // Paired-computer rows are read-only projections from another machine, so
    // they never join local branch stacks or local item-group drag targets.
    const localVisibleRows = rows.visible.filter(
      (worktree) => !isPairedComputerId(worktree.localId),
    );
    // Each rendered row finds its worktree by id once, not by a list scan.
    const visibleRowById = new Map(
      rows.visible.map((worktree) => [worktree.localId, worktree]),
    );
    const pairedVisibleRows = rows.visible.filter((worktree) =>
      isPairedComputerId(worktree.localId),
    );
    // The section's long lists window only while nothing is under way in it
    // (CAN-8136).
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
    // A paired computer's groups (CAN-8093) are that computer's own: they
    // hold only its rows, list with them, read-only, and never take this
    // computer's group commands, row menus or drops.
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
      // A host entry wins even when it is null: that is how a pinned row is
      // detached from its parent while the snapshot still names one.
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
    // The TRUE structure (hidden rows included) resolves parents from the
    // base branches as well as retained parents; the depth badges and the
    // row menu read it, and so does the pinned-ancestor walk below.
    const depthGrouping = groupingInput
      ? computeBranchGroups(
          [...localVisibleRows, ...localHiddenRows].map(toGroupingNode),
          groupingInput.defaultBranches,
          groupingInput.groupingEnabled,
        )
      : undefined;
    // The PAINTED grouping (child rails, containers) leaves pinned rows and
    // everything beneath a pinned ancestor out of the nesting, because a
    // pinned row leads the section (desktop's rule): a pinned child paints
    // flat but still offers "Unstack from base", and an unpinned child of a
    // pinned root lists after every pinned row instead of splitting them.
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
    // Depth badges read the TRUE structure (hidden rows included), as the
    // legacy section did: hops below the top-most base-branch ancestor, with
    // the direct parent named when it is not that ancestor.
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
    // A create inside a group lists its pending row as the group's first
    // member, where the created row will land.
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
    // Each paired computer's group commands, where it serves them here.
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
    // With its groups, a paired computer's rows list as that computer has
    // them (CAN-8093); a group it keeps while empty lists too. One whose
    // groups can be edited from here lists that way before its first
    // group, so its rows' menus can start one.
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
    // The selected paired row's block as its list shows it, for its pinned
    // group header (CAN-8346). Its menu stays the list's (CAN-8370).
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
        // The pending row is outside ranges, select-all and bulk actions.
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
    // An expanded workspace with nothing under it, nothing being created, and
    // nothing retained says so rather than rendering an empty body, as the
    // desktop project section did (its header always toggles, so the line is
    // how an empty project answers the click).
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
    // Headerless rows have no header to drag the workspace by.
    const sortable = canReorder && !hidden && !headerless;
    const workspaceRemoval = workspaceCapabilities.workspaceRemoval;
    // Default-deny, matching the capability's own contract: unset means the
    // host never implements removal. The row-level affordance exists only for
    // hosts that have removal but no settings dialog to hang it in — where
    // settings are `'full'`, its danger tab keeps owning removal.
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
      // A row its host withholds grouping from (a desktop cloud session the
      // local store cannot persist) is not a drag source either.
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
    // Shared by `renderRow` and the drag preview below (CAN-3053 finding 10):
    // the DISPLAY fields a worktree row shows regardless of interaction state
    // — the drag preview's own hand-built `rowProps` had drifted from this
    // set (missing `worktreeIdSlot`, `compact`, `lastKnownPrStatus`,
    // `doneLabel`, `setupPhase`, `depthBadge`,
    // `touchTarget`, `isTearingDownVisual`), silently regressing a repoless
    // Cowork row's preview to a raw-id, full-height ghost and a portal
    // preview to one missing its PR/done badges. Interaction-only fields
    // (selection, action/status slots, drag handle, identity `data-*`
    // attributes, nesting) stay caller-owned: a drag preview intentionally
    // carries no row identity or live click/drag wiring.
    const worktreeRowDisplayProps = (
      worktree: SnapshotWorktree,
      rowContext: WorktreeRowSlotContext,
    ): WorktreeRuntimeProjection &
      Pick<ComponentProps<typeof WorktreeRow>, 'branchLabel'> &
      Partial<ComponentProps<typeof WorktreeRow>> => {
      const repolessCoworkRow =
        workspace.type === 'cowork' &&
        (!worktree.branch || worktree.branch === 'cloud');
      // A row whose own client reports `'branch'` identifies itself by its
      // real branch alone: its id names no local checkout, so it gets no name
      // slot. Resolved from the ROW's id, like every other per-row capability
      // here; unset (desktop, Remote Control, Cowork) keeps the name slot.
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
    // The preview card names the branch a worktree was created from: the same
    // base the host resolves for branch grouping, read even while grouping is
    // off.
    const previewBaseBranches = worktreeHoverPreview
      ? (groupingInput ?? getBranchGrouping?.(workspace))
          ?.baseBranchByWorktreeId
      : undefined;
    const renderRow = (
      worktree: SnapshotWorktree,
      rowHidden: boolean,
      nestedChildDepth?: number,
      // A pinned COPY, not the row itself. Copies must not take the flow
      // row's ownership: one shared element ref that the copies' unmount would
      // erase, and dialogs that portal to the document body and so escape the
      // hidden pin host entirely — three focus traps and three identical
      // `role="dialog"` test ids for one user action.
      pinnedSurface?: 'pin-top' | 'pin-bottom' | 'sticky-slot',
      itemGroupMenuItems?: WorktreeMenuItem[],
      // Its place in a windowed list, which renders only some of its rows.
      listPosition?: SidebarRowListPosition,
    ): ReactNode => {
      const rowSelected =
        selected?.kind === 'worktree' &&
        selected.workspaceLocalId === workspace.localId &&
        selected.worktreeLocalId === worktree.localId;
      // A row resolves from its OWN local id, never inherited from its parent
      // workspace. Redundant while workspaces are single-backend, and
      // deliberately so: it is what lets a workspace holding rows from more
      // than one backend answer per row without re-threading these call sites.
      const isPairedRow = isPairedComputerId(worktree.localId);
      const rowCapabilities = capsOf(worktree.localId);
      // A pending create's stand-in: rendered by the real row path, but inert
      // until the host lists the created row (no drag, menu, actions,
      // preview, dialogs, activation or bulk selection).
      const pendingRow = isPendingRow(workspace.localId, worktree.localId);
      const removalInProgress =
        isWorktreeRemovalInProgress?.(workspace.localId, worktree.localId) ===
        true;
      const rowContext: WorktreeRowSlotContext = {
        workspace,
        worktree,
        selected: rowSelected,
        hidden: rowHidden,
        // A copy carries the flow row's own worktree id, and the host wraps a
        // sortable row with `useSortable({ id })`. Two registrations of one id
        // in a single `SortableContext` collapse to one, so a mounted copy
        // silently disables dragging on the real row. The copies are portaled
        // out of the sortable list and could never be drop targets regardless.
        sortable:
          pinnedSurface === undefined &&
          canSortWorktree(worktree) &&
          worktreeMultiSelect?.selectModeFor(workspace.localId) !== true &&
          !rowHidden,
        worktreeRemoval: rowCapabilities.worktreeRemoval,
        itemGroupMenuItems,
        ...(pinnedSurface ? { pinnedSurface } : {}),
        // The menu's group/ungroup action reads the true structure, so a
        // pinned child (painted flat) still offers "Unstack from base".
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
      // In select mode the row is a checkbox.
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
          // The rail's selected-item sync measures the IN-FLOW row to decide
          // whether to reveal the pinned group; a copy carrying this mark
          // would have it measure itself.
          {...(rowSelected && !pinnedSurface
            ? { 'data-sidebar-selected-item': '' }
            : {})}
          // Pinned copies keep the attribute empty, so Shift+Up/Down focus
          // finds the in-flow row by its key.
          {...(multiSelection !== undefined
            ? {
                [SIDEBAR_SELECTION_ROW_ATTR]:
                  pinnedSurface || pendingRow ? '' : rowKey,
              }
            : {})}
          variant="bare"
          // A checkbox can't carry a place in a list.
          aria-setsize={selectMode ? undefined : listPosition?.setSize}
          aria-posinset={selectMode ? undefined : listPosition?.posInSet}
          role={selectMode ? 'checkbox' : undefined}
          aria-checked={
            selectMode ? multiSelection?.isSelected(rowKey) : undefined
          }
          // The frame owns keyboard activation; the shared row owns pointer
          // intent. Ignore focus on nested status/menu controls.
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
                  // Cmd-click (Ctrl-click off macOS) toggles and Shift-click
                  // extends the bulk selection, without navigating, selecting
                  // text, or opening a new tab. A plain click navigates,
                  // clears the selection, and anchors Shift ranges here.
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
                    // Also drops a stale anchor, so the next Cmd-click
                    // never seeds a row that is no longer open.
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
                  // The browser selects text on a Shift-click's mousedown,
                  // before the click that extends the selection.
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
                  // Only the focused row itself: inline inputs, menus, and
                  // popovers that bubble through it keep their own keys.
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
                  // Any later selection action supersedes a queued focus.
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
          // Right-click (and the ContextMenu key, which the browser turns
          // into the same native `contextmenu` event on a focused row) opens
          // the row's existing ⋯ menu anchored at the pointer, matching the
          // legacy desktop rail. A row whose menu is empty has no trigger to
          // find, so the browser's native menu is left alone (CAN-3053).
          //
          // The row's own dialogs (Set label, Branch info) portal to
          // `document.body` via `renderWorktreeDialogs` below, but React
          // still bubbles their synthetic events through this REACT tree —
          // not the DOM tree — because that is how portals work. Without the
          // real DOM containment check, right-clicking inside a portaled
          // dialog's input or text (to use the OS's own Cut/Copy/Paste menu)
          // reached this handler and hijacked it into the row's actions menu.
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
                      // The header's own glyph: avatar or kind badge.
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
              // A pinned copy suffixes the row's own fixed test ids (its
              // badges and indicators), as desktop's legacy copies did, so a
              // bare id still resolves to the one in-flow row (CAN-3127).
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
              // Portal follows desktop: done-row actions reveal on fine-pointer
              // hover/focus and stay visible only where coarse pointers need it.
              //
              // The row's automation contract lives on the row element itself,
              // with its identity attributes beside it, and the selected-item
              // mark on the frame AROUND it — the shape every desktop spec
              // walks (`[data-sidebar-selected-item] [data-testid="worktree-row"]
              // [data-branch=…]`), so flipping the desktop rail onto this
              // surface changes no selector (CAN-3053 flag flip).
              dataTestId: pinnedSurface
                ? `${testIds?.worktreeRow?.(workspace.localId, worktree.localId) ?? 'worktree-row'}-${pinnedSurface}`
                : testIds?.worktreeRow?.(workspace.localId, worktree.localId),
              dataWorktreeId: worktree.localId,
              // Pinned copies omit the name so name locators resolve to the flow row.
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
    const flatVisibleList = (
      <SidebarList rowGap={worktreeRowGap ?? 'hairline'}>
        {grouping
          ? grouping.groups.map((group) => (
              <Fragment key={group.node.id}>
                {/* One stack: 1px between its rows; the list spaces stacks. */}
                <div className="flex flex-col gap-px">
                  {renderRow(group.node.worktree, false)}
                  {group.children.length > 0 && (
                    <div
                      // Stacked children sit flush, or 1px apart while the rows
                      // are spaced; the outer wrapper keeps the row gap from
                      // surrounding rows.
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
                          {/* Per-row rail segments join into one continuous
                            line; the stack's first and last segments inset so
                            the line does not touch the group's edges. */}
                          <SidebarNestingRail
                            first={childIndex === 0}
                            last={childIndex === group.children.length - 1}
                            bridgeGap={worktreeRowGap === 'hairline'}
                            data-testid="worktree-nesting-rail"
                          />
                          {renderRow(
                            child.worktree,
                            false,
                            depthGrouping?.stateById.get(child.id)
                              ?.ancestryDepth,
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </Fragment>
            ))
          : localVisibleRows.map((worktree) => renderRow(worktree, false))}
      </SidebarList>
    );
    // Built only while the project is open, where it renders: a collapsed
    // project's paired rows are neither walked nor kept (CAN-8047).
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
        : pairedRowElements.stabilize(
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
    // A long paired list renders only the rows near the viewport (CAN-8060);
    // the selected row and a row waiting to be revealed stay rendered.
    const pairedKeptKeys = [
      selected?.kind === 'worktree' &&
      selected.workspaceLocalId === workspace.localId
        ? worktreeRowKey(workspace.localId, selected.worktreeLocalId)
        : null,
      pendingRevealTarget?.workspaceLocalId === workspace.localId
        ? worktreeRowKey(workspace.localId, pendingRevealTarget.worktreeLocalId)
        : null,
    ].filter((key): key is string => key !== null);
    // Without groups, a paired computer's rows list flat; with them, the
    // grouped list below takes their place (CAN-8093).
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
      // Unread outranks background work: a long-running server would hide it.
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
    // No commands: no drag and no group menus, and collapsing a group does
    // so in this window only. A collapsed group reads its members' live
    // status as their rows do.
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
      // The selected group's members are read once, below, for its header
      // and both pinned copies (CAN-8486).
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
    // One list per paired computer, in its order, so each takes its own
    // commands: editable where that computer serves them (CAN-8093), and
    // read-only otherwise, with collapse kept in this window only.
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
              // A long list windows its blocks as this computer's own grouped
              // list does (CAN-8077): its rows wait on nothing off screen. It
              // windows only while its section is at rest (CAN-8136); the
              // selected row's block and a row waiting to be revealed stay
              // rendered.
              windowRows
              atRest={sectionAtRest}
              blocks={blocks}
              selectedItemId={selectedItemId}
              groups={pairedItemGroups.filter(
                (group) => pairedComputerOf(group.id) === computer,
              )}
              // Editable where that computer serves `organize` (CAN-8093),
              // read-only otherwise.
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
              // Edited from menus only: never dragged, and a group's order
              // stays that computer's.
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
                  ? pairedRowElements.stabilize(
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
    // The selected row's group entries for one pinned copy, from the same
    // blocks as the flow row's, so moving it from a sticky copy re-seats the
    // pin with the row. Stack children take none, as in flow.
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
    // A selected paired task's pinned copy offers that computer's group
    // entries, from the same blocks, groups and commands as its row in flow
    // (CAN-8370).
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
            ? renderRow(
                worktree,
                false,
                nested
                  ? depthGrouping?.stateById.get(id)?.ancestryDepth
                  : undefined,
                undefined,
                menu,
                position,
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
      flatVisibleList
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
                // Same display projection `renderRow` uses (CAN-3053 finding
                // 10), so the preview never drifts from the in-flow row's
                // fields again — a repoless Cowork row stays compact and
                // id-suppressed, and a host with `useWorktreeRowOverrides`
                // (including the portal, which has no overrides hook of its
                // own) still shows its PR/done badges in the preview.
                rowProps={worktreeRowDisplayProps(worktree, previewContext)}
              />
            );
          },
        },
        visibleList,
      ) ?? visibleList;
    // The selected worktree, only when it belongs to THIS workspace and is
    // rendered in flow. The pinned bands must never show a row the list is not
    // also showing — a pin for a hidden or foreign row is a dead end.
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
    // One header, rendered in flow and again in every pinned host; the copies
    // suffix their test ids so they stay addressable apart from the in-flow
    // header (CAN-3127).
    const emphasis = getWorkspaceHeaderEmphasis?.(workspace.localId);
    // Only a workspace the host serves gets its menu rows; one it declines
    // (an organization catalog row) keeps the browser's own right-click.
    // The item only opens the read-only list (CAN-7439); the panel registers
    // its workspaces only while it can read them.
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
    // A pinned copy's slots suffix their fixed test ids like the header does.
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
        // Desktop's headers always toggled, an empty workspace included (its
        // legacy row expanded to an empty-state line); the portal keeps the
        // count-gated default.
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
        // Desktop's disclosure: the icon swaps to a chevron on hover instead
        // of a trailing chevron control; a host drag handle wraps its own
        // icon in `WorkspaceIconDisclosureSwap` (see `SidebarSurface`). Other
        // hosts (the portal) keep the trailing chevron beside the name.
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
        // The name is a drag activator too, as on desktop: the sortable
        // wrapper forwards its pointer-down to dnd-kit (see
        // `SortableWorkspacesSidebar`).
        primaryButtonDataAttrs={{
          // Desktop's name doubles as a drag activator; other hosts (the
          // portal) keep the icon handle as their only one.
          ...(sortable && workspaceNameTogglesCollapse === true
            ? { 'data-workspace-drag-activator': 'label' }
            : {}),
          // The name button's own id (desktop's cowork rows expose their
          // toggle this way); pinned copies suffix it like every other id.
          ...(toggleTestId !== undefined
            ? {
                'data-testid': `${toggleTestId}${
                  surface === 'flow' ? '' : `-${surface}`
                }`,
              }
            : {}),
        }}
        // Only hosts that supply menu rows get the hover "…": the read-only
        // web rail keeps its right-click-only `Share template`.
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
          // Collapsing from the pinned copy removes this project's rows from
          // under the band, which would leave its header scrolled above it
          // and out of reach. Correct the scroll before the collapse commits,
          // as desktop's project and cowork sections already did.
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
        // No `onSelectName` or `onSelectBadge`: a tree project's name expands
        // and collapses it on every host, as desktop's project header always
        // did, and a non-sortable header's badge is not a second way in.
        // Selecting a tree project only parked the portal on the dead-end
        // "Select a worktree" placeholder with its worktrees still hidden, and
        // desktop has no project view to open (CAN-3053); its rows are what
        // the user opens.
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
          // Sharing is a tab of the full settings dialog.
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
        // `relative` seats a drag's drop indicator on this project's edge, as
        // the desktop project section did.
        className="relative min-w-0"
        data-workspace-id={headerless ? undefined : workspace.localId}
        data-workspace-expanded={collapsed ? 'false' : 'true'}
        // The rail's selected-item sync walks UP from the selected row to find
        // the owning workspace, and bails out entirely without this. Distinct
        // from `data-workspace-id` above, which is the portal's own hook —
        // sharing one attribute for both would tie the rail's contract to a
        // test selector.
        data-sidebar-workspace-id={workspace.localId}
        ref={(node): void => {
          if (node) sectionRootsRef.current.set(workspace.localId, node);
          else sectionRootsRef.current.delete(workspace.localId);
        }}
      >
        <WorkspaceDropIndicator workspaceLocalId={workspace.localId} />
        {/* Pinned copies of this header and the selected row, portaled into
            the hosts the rail reserves above its occlusion clip. Rendered
            wherever a header is: the component resolves those hosts itself
            and renders nothing where they do not exist, which is every host
            but a rail. Headerless rows have no header to pin, and the Chats
            header above them owns the sticky seat. */}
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
              // Same two layers as the in-flow header: the sortable wrapper the
              // desktop specs address by surface, around the header itself.
              <WorkspaceHeaderCopyFrame
                className="relative min-w-0"
                data-testid={
                  testIds?.workspaceSortableHeader
                    ? `${testIds.workspaceSortableHeader(workspace.localId)}-${surface}`
                    : undefined
                }
                // The slot copy is a drag surface like the in-flow header (the
                // desktop section's rule: only the selected-item pin copies are
                // not), so a reorder can start from the stuck header.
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
                          // A paired group's copy is its list's header:
                          // that computer's live status, no create, and no
                          // menu where its groups can't be edited from here
                          // (CAN-8346).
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
                          // Opaque, as the list's own header's: a paired
                          // group's id names its computer.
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
          // No horizontal padding: desktop's rows sit 16px from the rail edge
          // (8px scroll gutter + 8px row inset), and a 4px section inset here
          // pushed every badge and label 4px right of the desktop reference
          // (web chat parity, slice 6).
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
          // Headerless rows sit directly under the Chats header, so they take
          // no project frame either.
          hideHeader={headerless}
          header={
            // The rail collects `.sidebar-workspace-sticky-header` boxes to
            // decide which project owns the sticky slot. Without one, the slot
            // is filled and never revealed — copies portaled into a host the
            // sync has no reason to un-hide.
            //
            // `flex min-w-0 flex-1`: `SidebarSection` renders its header
            // content as a flex item, and the header itself carries the
            // `flex-1` that makes it span the rail. Interposing a plain block
            // wrapper broke that chain — the wrapper took `flex: 0 1 auto` and
            // shrank to the project name, so hover and selection painted a
            // short pill instead of a full-width row.
            <WorkspaceHeaderCopyFrame
              className="sidebar-workspace-sticky-header flex min-w-0 flex-1"
              data-testid={
                testIds?.workspaceSortableHeader?.(workspace.localId) ??
                'sidebar-workspace-header'
              }
              // The drag surface's mark, as the desktop's own section sets it
              // on the in-flow header and its slot copy.
              data-sidebar-workspace-sortable-header={
                sortable ? workspace.localId : undefined
              }
            >
              {renderWorkspaceHeader('flow')}
            </WorkspaceHeaderCopyFrame>
          }
        >
          {/*
           * `SidebarSection` is deliberately `collapsible={false}` — the
           * chevron lives in the custom `WorkspaceSectionHeader`, and letting
           * the section render its own header button would double-wrap it. The
           * body therefore has to honour `collapsed` here: without this the
           * whole affordance was inert everywhere (only the chevron rotated and
           * a `data-collapsed` attribute nothing styles was stamped), so a
           * workspace could not actually be collapsed on any host.
           */}
          {headerless && collapsed && selectedWorktreeInFlow !== undefined && (
            // Collapsed headerless rows keep exactly the selected one, as a
            // collapsed Chats section does.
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
              // 1px under the header and 1px between rows: the legacy
              // ProjectSection's `mt-px` / `space-y-px`. The rail's
              // sticky-seat geometry measures it rather than assuming it.
              <div
                className="mt-px min-w-0"
                // The workspace's rows surface, as the desktop project section
                // marked it: the rail's layout cache and project-drag geometry
                // find a header's rows by this mark.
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
                    // The open hidden worktree, so the selection stays on
                    // screen; the rest wait behind More.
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
                      // Where the host can draw a More row under it (the
                      // archived link, or a project whose paired-computer
                      // worktrees stay inline beside More), the row is
                      // named, so a project never shows two More rows.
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
                          renderRow(worktree, true),
                        )}
                      </SidebarList>
                    )}
                  </div>
                )}
                {renderArchivedSection?.(workspace.localId, {
                  // Counted by the More row only when they wait behind it.
                  hiddenWorktreeCount: moreHiddenWorktrees.length,
                })}
              </div>
            )}
        </SidebarSection>
        {renderWorkspaceDialogs?.({ workspace, canOpenSettings })}
      </div>
    );
    // Only hand the section to the DnD wrapper when it is actually
    // sortable — a host wrapper may call useSortable, which requires an
    // ancestor DndContext that reorder-disabled hosts never mount.
    return sortable
      ? (wrapWorkspaceSection?.({ workspace, hidden, sortable }, section) ??
          section)
      : section;
  };

  return (
    <div className={className} data-testid={testIds?.root}>
      {projectPage.projects.map((workspace, index) =>
        'node' in workspace ? (
          <Fragment key={workspace.localId}>{workspace.node}</Fragment>
        ) : (
          renderWorkspace(workspace, false, index, projectPage.projects.length)
        ),
      )}
      {/* Above the pagination row: a project still being added sits with
          the listed projects, where its own row lands, never below "More". */}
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
  );
}
