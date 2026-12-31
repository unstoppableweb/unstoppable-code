import type { JSX } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import type { RemoteControlRowBackend } from '@canopy/protocol/remote-control/shell';
import type {
  SidebarBatchUnitLabel,
  SpaceNotificationMenuChoice,
  SpaceNotificationMenuState,
  WorktreeDirectAction,
  WorktreeMenuItem,
} from '@canopy/ui-shared/components';
import {
  SPACE_NOTIFICATION_MENU_HEADING,
  SpaceNotificationMenuRowIcon,
  spaceNotificationMenuChoices,
  spaceNotificationMenuStatus,
  spaceNotificationMenuUnavailable,
} from '@canopy/ui-shared/components';
import type { AppIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  deriveSelectionMenuItems,
  type SidebarBatchActionAvailability,
  type SidebarBatchActionState,
  type SidebarBatchAvailabilityRow,
  type SidebarBulkStateAction,
  type SidebarBulkStateActions,
} from './sidebar-selection-menu-items';
import {
  ArchiveIcon,
  BellIcon,
  BranchIcon,
  BuildingIcon,
  BugReportIcon,
  FormatIndentDecreaseIcon,
  FormatIndentIncreaseIcon,
  GitMergeIcon,
  EyeIcon,
  EyeOffIcon,
  GitPullRequestIcon,
  InfoIcon,
  LabelIcon,
  ListChecks,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PipelineIcon,
  RocketLaunchIcon,
  StopIcon,
  WorktreeIcon,
  TemporaryMultiRepoIcon,
  TrashIcon,
  UserGroupIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { LIVE_COLLABORATION_ACTION_LABEL } from '../../sharing/live-collaboration-copy';

export interface WorktreeMenuContext {
  readonly subject: 'worktree' | 'session';
  readonly retentionDays?: number;
  readonly label: string;
  readonly branch: string;
  readonly hidden: boolean;
  readonly pinned?: boolean;
  readonly done: boolean;
  readonly backend?: RemoteControlRowBackend;
  readonly launchAvailable: boolean;
  readonly launchRunning: boolean;
  readonly scriptsRunning?: boolean;
  readonly pipelineAvailable: boolean;
  readonly sentenceCaseLabels?: boolean;
  readonly splitPrEligible: boolean;
  readonly splitPrLocked: boolean;
  readonly splitPrBlockers: readonly string[];
  readonly groupingAction?: {
    readonly kind:
      | 'ungroup-from-base'
      | 'ungroup-children'
      | 'group-children'
      | 'group-with-base';
  };
  readonly addRepositoryAvailable: boolean;
  readonly addRepositoryResumable?: boolean;
  readonly hasActiveSession: boolean;
  readonly setupPhase?: 'git-pending' | 'running-setup';
  readonly removalLockedBySplitPr: boolean;
  readonly directRemovalAvailable?: boolean;
  readonly removalInProgress?: boolean;
  readonly notifications?: SpaceNotificationMenuState;
  readonly renameLabelAction?: boolean;
  readonly multiSelected?: boolean;
  readonly bulkSelection?: {
    readonly count: number;
    readonly availability: SidebarBatchActionAvailability;
    readonly unitLabel: SidebarBatchUnitLabel;
    readonly stateActions?: SidebarBulkStateActions;
  };
}

export interface SplitPrEligibilityInputs {
  readonly prState?: 'open' | 'closed' | 'merged' | 'draft';
  readonly prAdditions?: number;
  readonly prDeletions?: number;
  readonly diffStats?: {
    readonly insertions: number;
    readonly deletions: number;
  };
  readonly splitPrEnabled: boolean;
  readonly thresholdLines: number;
  readonly isSingleRepo: boolean;
}

export function isSplitPrEligible(inputs: SplitPrEligibilityInputs): boolean {
  const lineCount =
    inputs.prAdditions !== undefined && inputs.prDeletions !== undefined
      ? inputs.prAdditions + inputs.prDeletions
      : inputs.diffStats
        ? inputs.diffStats.insertions + inputs.diffStats.deletions
        : undefined;
  return (
    inputs.splitPrEnabled &&
    inputs.isSingleRepo &&
    inputs.prState === 'open' &&
    lineCount !== undefined &&
    lineCount >= inputs.thresholdLines
  );
}

export interface WorktreeMenuCapabilities {
  readonly pipelines: CanopyCapabilities['pipelines'];
  readonly worktreeSplitPr?: boolean;
  readonly worktreeBranchGrouping?: boolean;
  readonly worktreeRepositoryAttachment?: boolean;
  readonly removal: {
    readonly behavior: false | 'archive' | 'delete';
    readonly presentation?: 'archive' | 'delete';
    readonly retention?: 'archive-or-delete';
  };
}

export interface WorktreeMenuCallbacks {
  readonly onSelectItemRequested?: () => void;
  readonly onSetLabelRequested?: () => void;
  readonly onBranchInfoRequested?: () => void;
  readonly onDebugInfoRequested?: () => void;
  readonly onLaunchRequested?: () => void;
  readonly onStopRunningScriptsRequested?: () => void;
  readonly onDispatchPipelineRequested?: () => void;
  readonly onSplitPrRequested?: () => void;
  readonly onCreateBranchRequested?: () => void;
  readonly onGroupingRequested?: () => void | Promise<void>;
  readonly onAddRepositoryRequested?: () => void;
  readonly onMoveToOrganizationRequested?: () => void;
  readonly onShareRequested?: () => void;
  readonly onToggleHiddenRequested?: () => void;
  readonly onTogglePinnedRequested?: () => void;
  readonly onRemovalRequested?: (mode?: 'archive' | 'delete') => void;
  readonly onBulkRemovalRequested?: (mode: 'archive' | 'delete') => void;
  readonly onBulkStateActionRequested?: (
    action: SidebarBulkStateAction,
  ) => void;
  readonly onNotificationChoiceRequested?: (
    choice: SpaceNotificationMenuChoice,
  ) => void;
  readonly testIds?: Partial<Readonly<Record<WorktreeMenuTestIdKey, string>>>;
}

export type WorktreeMenuTestIdKey =
  | 'setLabel'
  | 'branchInfo'
  | 'debugInfo'
  | 'launch'
  | 'stopScripts'
  | 'dispatchPipeline'
  | 'splitPr'
  | 'grouping'
  | 'addRepository'
  | 'moveToOrganization'
  | 'share'
  | 'createBranch'
  | 'toggleHidden'
  | 'togglePin'
  | 'notifications'
  | 'removal'
  | 'directRemoval'
  | 'directShow'
  | 'delete'
  | 'removalDelete'
  | 'bulkPin'
  | 'bulkStopScripts'
  | 'bulkArchive'
  | 'bulkDelete';

export interface DerivedWorktreeMenu {
  readonly items: readonly WorktreeMenuItem[];
  readonly directActions: readonly WorktreeDirectAction[];
}

const GROUPING_LABELS = {
  'ungroup-from-base': 'Unstack from base',
  'ungroup-children': 'Unstack children',
  'group-children': 'Stack children',
  'group-with-base': 'Stack on base',
} as const;

export type WorktreeGroupingActionKind = keyof typeof GROUPING_LABELS;

export const WORKTREE_GROUPING_GLYPHS: Readonly<
  Record<WorktreeGroupingActionKind, JSX.Element>
> = {
  'group-with-base': <FormatIndentIncreaseIcon />,
  'ungroup-from-base': <FormatIndentDecreaseIcon />,
  'group-children': <GitMergeIcon />,
  'ungroup-children': <WorktreeIcon />,
};

const MORE_MENU_KEYS: ReadonlySet<WorktreeMenuItem['key']> = new Set([
  'branch-info',
  'debug-info',
  'dispatch-pipeline',
  'split-pr',
  'create-branch',
  'ungroup-from-base',
  'ungroup-children',
  'group-children',
  'group-with-base',
  'add-repository',
  'split-workspace',
  'toggle-hidden',
]);

export function foldWorktreeMenuIntoMore(
  items: readonly WorktreeMenuItem[],
): WorktreeMenuItem[] {
  const more = items
    .filter((item) => MORE_MENU_KEYS.has(item.key))
    .map((item) => ({ ...item, separatorBefore: false }));
  if (more.length === 0) return [...items];
  const rest = items.filter((item) => !MORE_MENU_KEYS.has(item.key));
  const removalIndex = rest.findIndex(
    (item) => item.key === 'archive' || item.key === 'delete',
  );
  const moreItem: WorktreeMenuItem = {
    key: 'more',
    kind: 'submenu',
    label: 'More',
    icon: <MoreHorizontalIcon />,
    submenu: more,
    testId: 'worktree-actions-menu-more',
  };
  if (removalIndex === -1) return [...rest, moreItem];
  const removal = rest[removalIndex];
  return [
    ...rest.slice(0, removalIndex),
    moreItem,
    ...(removal ? [{ ...removal, separatorBefore: true }] : []),
    ...rest.slice(removalIndex + 1),
  ];
}

export interface WorktreeRemovalBlockInputs {
  readonly removalLockedBySplitPr: boolean;
  readonly removalInProgress: boolean;
  readonly hasActiveSession?: boolean;
  readonly setupPhase?: 'git-pending' | 'running-setup';
}

export function worktreeRemovalBlockedReason({
  removalLockedBySplitPr,
  removalInProgress,
  hasActiveSession,
  setupPhase,
}: WorktreeRemovalBlockInputs): string | undefined {
  if (removalInProgress) return 'Removal is already in progress';
  if (removalLockedBySplitPr) {
    return 'A Split PR is in progress; it must finish before archiving.';
  }
  if (hasActiveSession === true) return 'Stop all sessions before archiving';
  if (setupPhase !== undefined) return 'Wait for setup to finish';
  return undefined;
}

export function worktreeArchiveBlockedReason(
  inputs: WorktreeRemovalBlockInputs,
): string {
  return (
    worktreeRemovalBlockedReason(inputs) ?? 'Stop all sessions before archiving'
  );
}

export {
  batchActionAvailability,
  type SidebarBatchActionAvailability,
  type SidebarBatchActionState,
  type SidebarBatchAvailabilityRow,
} from './sidebar-selection-menu-items';
export type WorktreeBatchAvailabilityRow = SidebarBatchAvailabilityRow;
export type WorktreeBatchActionState = SidebarBatchActionState;
export type WorktreeBatchActionAvailability = SidebarBatchActionAvailability;

export function deriveWorktreeMenuItems(
  context: WorktreeMenuContext,
  capabilities: WorktreeMenuCapabilities,
  callbacks: WorktreeMenuCallbacks,
): DerivedWorktreeMenu {
  if (
    context.bulkSelection !== undefined &&
    context.bulkSelection.count >= 2 &&
    callbacks.onBulkRemovalRequested
  ) {
    return {
      items: deriveSelectionMenuItems({
        availability: context.bulkSelection.availability,
        onBulkRemoval: callbacks.onBulkRemovalRequested,
        stateActions: context.bulkSelection.stateActions,
        onStateAction: callbacks.onBulkStateActionRequested,
        testIds: callbacks.testIds,
      }),
      directActions: [],
    };
  }
  const items: WorktreeMenuItem[] = [];
  if (callbacks.onTogglePinnedRequested) {
    items.push({
      key: 'toggle-pin',
      label: context.pinned ? 'Unpin' : 'Pin to top',
      icon: <PinIcon />,
      onSelect: callbacks.onTogglePinnedRequested,
      testId: callbacks.testIds?.togglePin,
    });
  }
  if (callbacks.onSetLabelRequested) {
    items.push({
      key: 'set-label',
      label: context.renameLabelAction === true ? 'Rename' : 'Set label',
      icon: context.renameLabelAction === true ? <PencilIcon /> : <LabelIcon />,
      onSelect: callbacks.onSetLabelRequested,
      testId: callbacks.testIds?.setLabel,
    });
  }
  if (callbacks.onBranchInfoRequested) {
    items.push({
      key: 'branch-info',
      label: 'Branch info',
      icon: <InfoIcon />,
      onSelect: callbacks.onBranchInfoRequested,
      testId: callbacks.testIds?.branchInfo,
    });
  }
  if (callbacks.onDebugInfoRequested) {
    items.push({
      key: 'debug-info',
      label: 'Debug info',
      icon: <BugReportIcon />,
      onSelect: callbacks.onDebugInfoRequested,
      testId: callbacks.testIds?.debugInfo,
    });
  }
  if (context.launchAvailable && callbacks.onLaunchRequested) {
    items.push({
      key: 'launch',
      label: 'Launch',
      icon: <RocketLaunchIcon />,
      onSelect: callbacks.onLaunchRequested,
      disabled: context.launchRunning,
      tooltip: context.launchRunning
        ? 'Launch script is already running'
        : undefined,
      testId: callbacks.testIds?.launch,
    });
  }
  if (
    context.scriptsRunning === true &&
    callbacks.onStopRunningScriptsRequested
  ) {
    items.push({
      key: 'stop-scripts',
      label: 'Stop running scripts',
      icon: <StopIcon />,
      onSelect: callbacks.onStopRunningScriptsRequested,
      testId: callbacks.testIds?.stopScripts,
    });
  }
  if (
    context.pipelineAvailable &&
    capabilities.pipelines !== 'read-only' &&
    callbacks.onDispatchPipelineRequested
  ) {
    items.push({
      key: 'dispatch-pipeline',
      label:
        context.sentenceCaseLabels === true
          ? 'Dispatch workflow'
          : 'Dispatch workflow',
      icon: <PipelineIcon />,
      onSelect: callbacks.onDispatchPipelineRequested,
      testId: callbacks.testIds?.dispatchPipeline,
    });
  }
  if (
    capabilities.worktreeSplitPr === true &&
    !context.done &&
    context.splitPrEligible &&
    callbacks.onSplitPrRequested
  ) {
    const splitPrBlockedReasons = context.splitPrLocked
      ? ['A Split PR is already in progress for this worktree.']
      : context.splitPrBlockers;
    items.push({
      key: 'split-pr',
      label: 'Split PR…',
      icon: <GitPullRequestIcon />,
      onSelect: callbacks.onSplitPrRequested,
      testId: callbacks.testIds?.splitPr,
      disabled: splitPrBlockedReasons.length > 0,
      richTooltip:
        splitPrBlockedReasons.length > 0 ? (
          <SplitPrBlockedTooltip reasons={splitPrBlockedReasons} />
        ) : undefined,
    });
  }
  if (!context.done && callbacks.onCreateBranchRequested) {
    items.push({
      key: 'create-branch',
      label: 'Branch from',
      icon: <BranchIcon size="md" />,
      onSelect: callbacks.onCreateBranchRequested,
      testId: callbacks.testIds?.createBranch,
    });
  }
  if (
    capabilities.worktreeBranchGrouping === true &&
    context.groupingAction &&
    callbacks.onGroupingRequested
  ) {
    items.push({
      key: context.groupingAction.kind,
      label: GROUPING_LABELS[context.groupingAction.kind],
      icon: WORKTREE_GROUPING_GLYPHS[context.groupingAction.kind],
      onSelect: callbacks.onGroupingRequested,
      testId: callbacks.testIds?.grouping,
    });
  }
  if (
    capabilities.worktreeRepositoryAttachment === true &&
    context.addRepositoryAvailable &&
    callbacks.onAddRepositoryRequested
  ) {
    const disabled =
      context.addRepositoryResumable !== true &&
      (context.hasActiveSession ||
        context.done ||
        context.setupPhase !== undefined);
    items.push({
      key: 'add-repository',
      label: 'Add repository',
      icon: <TemporaryMultiRepoIcon />,
      onSelect: callbacks.onAddRepositoryRequested,
      testId: callbacks.testIds?.addRepository,
      disabled,
      tooltip: !disabled
        ? undefined
        : context.hasActiveSession
          ? 'Stop active sessions before adding a repo'
          : context.done
            ? 'Done worktrees cannot add repos'
            : context.setupPhase !== undefined
              ? 'Wait for setup to finish before adding a repo'
              : undefined,
    });
  }
  if (callbacks.onShareRequested) {
    items.push({
      key: 'live-share',
      label: LIVE_COLLABORATION_ACTION_LABEL,
      icon: <UserGroupIcon />,
      onSelect: callbacks.onShareRequested,
      testId: callbacks.testIds?.share,
    });
  }
  if (callbacks.onMoveToOrganizationRequested) {
    items.push({
      key: 'move-to-organization',
      label: 'Move to org…',
      icon: <BuildingIcon size="xl" />,
      onSelect: callbacks.onMoveToOrganizationRequested,
      testId: callbacks.testIds?.moveToOrganization,
    });
  }
  items.push(...deriveNotificationItems(context, callbacks, items.length > 0));
  if (callbacks.onSelectItemRequested) {
    items.push({
      key: 'toggle-selection',
      label: 'Select multiple',
      icon: <ListChecks />,
      onSelect: callbacks.onSelectItemRequested,
    });
  }
  if (callbacks.onToggleHiddenRequested) {
    items.push({
      key: 'toggle-hidden',
      label: context.hidden ? 'Show' : 'Hide',
      icon: context.hidden ? <EyeIcon /> : <EyeOffIcon />,
      onSelect: callbacks.onToggleHiddenRequested,
      separatorBefore: true,
      testId: callbacks.testIds?.toggleHidden,
    });
  }
  const removalPresentation =
    capabilities.removal.presentation ?? capabilities.removal.behavior;
  if (capabilities.removal.behavior !== false && callbacks.onRemovalRequested) {
    const destructive = removalPresentation === 'delete';
    const archiveLabel =
      context.subject === 'session' ? 'Archive session' : 'Archive';
    const disabled =
      context.removalLockedBySplitPr ||
      context.hasActiveSession ||
      context.removalInProgress === true;
    if (capabilities.removal.retention === 'archive-or-delete') {
      items.push({
        key: 'archive',
        label: 'Archive',
        icon: <ArchiveIcon />,
        tooltip: 'Kept until you delete it',
        onSelect: () => callbacks.onRemovalRequested?.('archive'),
        disabled,
        tone: 'default',
        separatorBefore: !callbacks.onToggleHiddenRequested,
        testId: callbacks.testIds?.removal,
      });
      items.push({
        key: 'delete',
        label: 'Delete',
        icon: <TrashIcon />,
        tooltip:
          context.retentionDays === undefined
            ? 'Kept for a while, then removed'
            : `Kept for ${context.retentionDays} ${context.retentionDays === 1 ? 'day' : 'days'}, then removed`,
        onSelect: () => callbacks.onRemovalRequested?.('delete'),
        disabled,
        tone: 'default',
        testId: callbacks.testIds?.delete,
      });
    } else
      items.push({
        key: destructive ? 'delete' : 'archive',
        label: destructive ? 'Delete' : archiveLabel,
        icon: destructive ? <TrashIcon /> : <ArchiveIcon />,
        onSelect: callbacks.onRemovalRequested,
        disabled,
        tooltip: context.removalLockedBySplitPr
          ? 'Removal is locked while Split PR is active.'
          : context.hasActiveSession
            ? 'Stop the active session before removing this worktree.'
            : undefined,
        tone: destructive ? 'destructive' : 'default',
        separatorBefore: !callbacks.onToggleHiddenRequested,
        testId: destructive
          ? (callbacks.testIds?.removalDelete ?? callbacks.testIds?.removal)
          : callbacks.testIds?.removal,
      });
  }
  const retention = capabilities.removal.retention === 'archive-or-delete';
  const directPresentation = retention ? 'delete' : removalPresentation;
  const removalItem = items.find((item) =>
    retention
      ? item.key === 'delete'
      : item.key === 'archive' || item.key === 'delete',
  );
  const directRemovalEligible =
    context.done ||
    (retention && context.backend === 'cloud') ||
    context.directRemovalAvailable === true;
  const showAction: WorktreeDirectAction[] =
    context.hidden && callbacks.onToggleHiddenRequested
      ? [
          {
            key: 'show',
            icon: EyeIcon,
            label: 'Show',
            onSelect: callbacks.onToggleHiddenRequested,
            tone: 'neutral',
            testId: callbacks.testIds?.directShow,
          },
        ]
      : [];
  const removeAction: WorktreeDirectAction[] =
    directRemovalEligible && removalItem?.onSelect && !removalItem.disabled
      ? [
          {
            key: 'remove',
            icon: destructiveIcon(directPresentation),
            label: `${directPresentation === 'delete' ? 'Delete' : 'Archive'} ${
              context.subject === 'session'
                ? context.label
                  ? `session ${context.label}`
                  : 'session'
                : context.label || context.branch
            }`,
            onSelect: removalItem.onSelect,
            tone:
              directPresentation === 'delete' && !retention
                ? 'destructive'
                : 'neutral',
            testId: callbacks.testIds?.directRemoval,
            visibility: 'fine-pointer',
          },
        ]
      : [];
  return {
    items,
    directActions: [...showAction, ...removeAction],
  };
}

export function foldWorktreeNotificationsIntoSubmenu(
  items: readonly WorktreeMenuItem[],
): WorktreeMenuItem[] {
  const first = items.findIndex((item) => item.role === 'menuitemradio');
  if (first === -1) return [...items];
  const choices = items
    .filter((item) => item.role === 'menuitemradio')
    .map((item) => ({
      ...item,
      separatorBefore: false,
      sectionLabel: undefined,
    }));
  const submenuItem: WorktreeMenuItem = {
    key: 'notifications',
    kind: 'submenu',
    label: SPACE_NOTIFICATION_MENU_HEADING,
    icon: <BellIcon />,
    submenu: choices,
    testId: 'worktree-actions-menu-notifications',
  };
  return [
    ...items.slice(0, first),
    submenuItem,
    ...items.slice(first).filter((item) => item.role !== 'menuitemradio'),
  ];
}

function deriveNotificationItems(
  context: WorktreeMenuContext,
  callbacks: WorktreeMenuCallbacks,
  hasPrecedingItems: boolean,
): readonly WorktreeMenuItem[] {
  const state = context.notifications;
  const request = callbacks.onNotificationChoiceRequested;
  if (!state || !request || spaceNotificationMenuUnavailable(state)) return [];
  const prefix = callbacks.testIds?.notifications;
  const rows = spaceNotificationMenuChoices(state);
  const status = spaceNotificationMenuStatus(state);
  return rows.map((row, index): WorktreeMenuItem => {
    const last = index === rows.length - 1;
    return {
      key: row.key,
      label: row.label,
      icon: <SpaceNotificationMenuRowIcon row={row} />,
      role: 'menuitemradio',
      checked: row.checked,
      busy: row.pending,
      disabled: row.disabled,
      tooltip: row.description,
      onSelect: row.selectable ? (): void => request(row.choice) : undefined,
      separatorBefore: index === 0 && hasPrecedingItems,
      sectionLabel: index === 0 ? SPACE_NOTIFICATION_MENU_HEADING : undefined,
      sectionStatus: last ? status : undefined,
      sectionStatusTestId:
        last && prefix !== undefined ? `${prefix}-status` : undefined,
      testId: prefix === undefined ? undefined : `${prefix}-${row.key}`,
    };
  });
}

function SplitPrBlockedTooltip({
  reasons,
}: {
  readonly reasons: readonly string[];
}): JSX.Element {
  return (
    <span className="flex flex-col items-center text-center">
      <span className="text-2xs font-medium leading-tight fg-primary">
        Split PR
      </span>
      {reasons.map((reason) => (
        <span
          key={reason}
          className="mt-0.5 text-3xs leading-snug fg-secondary"
        >
          {reason}
        </span>
      ))}
    </span>
  );
}

function destructiveIcon(presentation: false | 'archive' | 'delete'): AppIcon {
  return presentation === 'delete' ? TrashIcon : ArchiveIcon;
}
