import type { CanopyCapabilities } from '@canopy/app-core';
import type { SidebarSurfaceProps } from '@canopy/ui-app';

export interface SidebarCommandHandlers {
  readonly onGroupError?: SidebarSurfaceProps['onGroupError'];
  readonly onCreateStandaloneGroupItem?: SidebarSurfaceProps['onCreateStandaloneGroupItem'];
  readonly itemGroupCommandsFor?: SidebarSurfaceProps['itemGroupCommandsFor'];
  readonly onCreateBranchWorktree?: SidebarSurfaceProps['onCreateBranchWorktree'];
  readonly onShowWorktreeDebugInfo?: SidebarSurfaceProps['onShowWorktreeDebugInfo'];
  readonly onAddRepositoryRequested?: SidebarSurfaceProps['onAddRepositoryRequested'];
  readonly onArchiveWorktree?: SidebarSurfaceProps['onArchiveWorktree'];
  readonly onArchiveStandaloneChat?: SidebarSurfaceProps['onArchiveStandaloneChat'];
  readonly onRemoveWorktreeInBatch?: SidebarSurfaceProps['onRemoveWorktreeInBatch'];
  readonly onRemoveWorkEntryInBatch?: SidebarSurfaceProps['onRemoveWorkEntryInBatch'];
  readonly archiveScheduleImpact?: SidebarSurfaceProps['archiveScheduleImpact'];
  readonly onDeleteWorkspace?: SidebarSurfaceProps['onDeleteWorkspace'];
  readonly onReviewProjectDeletion?: SidebarSurfaceProps['onReviewProjectDeletion'];
  readonly onCancelProjectDeletionReview?: SidebarSurfaceProps['onCancelProjectDeletionReview'];
  readonly onUpdateWorktree?: SidebarSurfaceProps['onUpdateWorktree'];
  readonly onReorderWorkspaces?: SidebarSurfaceProps['onReorderWorkspaces'];
  readonly onReorderWorktrees?: SidebarSurfaceProps['onReorderWorktrees'];
  readonly onLaunchWorktree?: SidebarSurfaceProps['onLaunchWorktree'];
  readonly onStopRunningScripts?: SidebarSurfaceProps['onStopRunningScripts'];
  readonly onDispatchPipeline?: SidebarSurfaceProps['onDispatchPipeline'];
  readonly onLoadClaudeMd?: SidebarSurfaceProps['onLoadClaudeMd'];
  readonly onSaveClaudeMd?: SidebarSurfaceProps['onSaveClaudeMd'];
  readonly onLoadScripts?: SidebarSurfaceProps['onLoadScripts'];
  readonly onSaveScripts?: SidebarSurfaceProps['onSaveScripts'];
  readonly renderWorkspaceRepositoriesAccessory?: SidebarSurfaceProps['renderWorkspaceRepositoriesAccessory'];
  readonly renderWorkspaceScriptsAccessory?: SidebarSurfaceProps['renderWorkspaceScriptsAccessory'];
  readonly onUpdateWorkspace?: SidebarSurfaceProps['onUpdateWorkspace'];
  readonly onSaveWorkspaceArchiveRetention?: SidebarSurfaceProps['onSaveWorkspaceArchiveRetention'];
}

export interface SidebarLiveQueries {
  readonly standaloneChatArchiveErrorFor?: SidebarSurfaceProps['standaloneChatArchiveErrorFor'];
  readonly getPipelineEntries?: SidebarSurfaceProps['getPipelineEntries'];
  readonly getPipelineSyncPause?: SidebarSurfaceProps['getPipelineSyncPause'];
  readonly isAddRepositoryAvailable?: SidebarSurfaceProps['isAddRepositoryAvailable'];
  readonly isAddRepositoryResumable?: SidebarSurfaceProps['isAddRepositoryResumable'];
  readonly isLaunchAvailable?: SidebarSurfaceProps['isLaunchAvailable'];
  readonly isLaunchRunning?: SidebarSurfaceProps['isLaunchRunning'];
  readonly onWorktreeMenuOpened?: SidebarSurfaceProps['onWorktreeMenuOpened'];
  readonly hasRunningScripts?: SidebarSurfaceProps['hasRunningScripts'];
  readonly getPipelinePopoverEntries?: SidebarSurfaceProps['getPipelinePopoverEntries'];
  readonly getTerminalPopoverRows?: SidebarSurfaceProps['getTerminalPopoverRows'];
  readonly subscribeTerminalPopoverRows?: SidebarSurfaceProps['subscribeTerminalPopoverRows'];
  readonly isWorkspaceCommandDisabled?: SidebarSurfaceProps['isWorkspaceCommandDisabled'];
  readonly worktreeRetentionDaysFor?: SidebarSurfaceProps['worktreeRetentionDaysFor'];
  readonly getWorktreeBatchRemovalFacts?: SidebarSurfaceProps['getWorktreeBatchRemovalFacts'];
  readonly getWorkEntryBatchRemovalFacts?: SidebarSurfaceProps['getWorkEntryBatchRemovalFacts'];
  readonly workEntryRetentionDaysFor?: SidebarSurfaceProps['workEntryRetentionDaysFor'];
}

export interface SidebarDesktopOnlyProps {
  readonly onDispatchPipelineRequested?: SidebarSurfaceProps['onDispatchPipelineRequested'];
  readonly renderWorktreeIdSlot?: SidebarSurfaceProps['renderWorktreeIdSlot'];
  readonly onMoveWorkspaceToOrganizationRequested?: SidebarSurfaceProps['onMoveWorkspaceToOrganizationRequested'];
  readonly isWorkspaceMoveToOrganizationAvailable?: SidebarSurfaceProps['isWorkspaceMoveToOrganizationAvailable'];
  readonly worktreeBatchBranchChoice?: SidebarSurfaceProps['worktreeBatchBranchChoice'];
  readonly getWorkEntryBulkState?: SidebarSurfaceProps['getWorkEntryBulkState'];
  readonly onSetWorkEntryPinned?: SidebarSurfaceProps['onSetWorkEntryPinned'];
  readonly onSetWorkEntryStatus?: SidebarSurfaceProps['onSetWorkEntryStatus'];
}

export interface SidebarNavigationAffordances {
  readonly onCreateWorktree?: SidebarSurfaceProps['onCreateWorktree'];
}

export type SidebarNavigationOnlyReason = 'no-session' | 'link-down';

interface SidebarPolicyCommon {
  readonly capabilities: CanopyCapabilities;
  readonly queries?: SidebarLiveQueries;
  readonly affordances?: SidebarNavigationAffordances;
}

export type SidebarMutationPolicy = SidebarPolicyCommon &
  (
    | {
        readonly kind: 'navigation-only';
        readonly reason: SidebarNavigationOnlyReason;
      }
    | {
        readonly kind: 'live';
        readonly capabilitiesFor?: SidebarSurfaceProps['capabilitiesFor'];
        readonly commands: SidebarCommandHandlers;
      }
  );

const COMMAND_KEYS: Record<keyof SidebarCommandHandlers, true> = {
  itemGroupCommandsFor: true,
  onGroupError: true,
  onCreateStandaloneGroupItem: true,
  onCreateBranchWorktree: true,
  onShowWorktreeDebugInfo: true,
  onAddRepositoryRequested: true,
  onArchiveWorktree: true,
  onArchiveStandaloneChat: true,
  onRemoveWorktreeInBatch: true,
  onRemoveWorkEntryInBatch: true,
  archiveScheduleImpact: true,
  onDeleteWorkspace: true,
  onReviewProjectDeletion: true,
  onCancelProjectDeletionReview: true,
  onUpdateWorktree: true,
  onReorderWorkspaces: true,
  onReorderWorktrees: true,
  onLaunchWorktree: true,
  onStopRunningScripts: true,
  onDispatchPipeline: true,
  onLoadClaudeMd: true,
  onSaveClaudeMd: true,
  onLoadScripts: true,
  onSaveScripts: true,
  renderWorkspaceRepositoriesAccessory: true,
  renderWorkspaceScriptsAccessory: true,
  onUpdateWorkspace: true,
  onSaveWorkspaceArchiveRetention: true,
};

const QUERY_KEYS: Record<keyof SidebarLiveQueries, true> = {
  standaloneChatArchiveErrorFor: true,
  getPipelineEntries: true,
  getPipelineSyncPause: true,
  isAddRepositoryAvailable: true,
  isAddRepositoryResumable: true,
  isLaunchAvailable: true,
  isLaunchRunning: true,
  onWorktreeMenuOpened: true,
  hasRunningScripts: true,
  getPipelinePopoverEntries: true,
  getTerminalPopoverRows: true,
  subscribeTerminalPopoverRows: true,
  isWorkspaceCommandDisabled: true,
  worktreeRetentionDaysFor: true,
  getWorktreeBatchRemovalFacts: true,
  getWorkEntryBatchRemovalFacts: true,
  workEntryRetentionDaysFor: true,
};

const DESKTOP_ONLY_KEYS: Record<keyof SidebarDesktopOnlyProps, true> = {
  onDispatchPipelineRequested: true,
  renderWorktreeIdSlot: true,
  onMoveWorkspaceToOrganizationRequested: true,
  isWorkspaceMoveToOrganizationAvailable: true,
  worktreeBatchBranchChoice: true,
  getWorkEntryBulkState: true,
  onSetWorkEntryPinned: true,
  onSetWorkEntryStatus: true,
};

export const SIDEBAR_DESKTOP_ONLY_KEYS: readonly (keyof SidebarDesktopOnlyProps)[] =
  Object.keys(DESKTOP_ONLY_KEYS).filter(
    (key): key is keyof SidebarDesktopOnlyProps => key in DESKTOP_ONLY_KEYS,
  );

export const SIDEBAR_COMMAND_KEYS: readonly (keyof SidebarCommandHandlers)[] =
  Object.keys(COMMAND_KEYS).filter(
    (key): key is keyof SidebarCommandHandlers => key in COMMAND_KEYS,
  );

export const SIDEBAR_LIVE_QUERY_KEYS: readonly (keyof SidebarLiveQueries)[] =
  Object.keys(QUERY_KEYS).filter(
    (key): key is keyof SidebarLiveQueries => key in QUERY_KEYS,
  );

export type SidebarPolicyProps = Partial<SidebarSurfaceProps> &
  Pick<SidebarSurfaceProps, 'capabilities'>;

export function sidebarPolicyProps(
  policy: SidebarMutationPolicy,
): SidebarPolicyProps {
  const withheldCommands: Record<string, undefined> = {};
  for (const key of SIDEBAR_COMMAND_KEYS) withheldCommands[key] = undefined;
  const withheldDesktopOnly: Record<string, undefined> = {};
  for (const key of SIDEBAR_DESKTOP_ONLY_KEYS) {
    withheldDesktopOnly[key] = undefined;
  }

  const shared: SidebarPolicyProps = {
    capabilities: policy.capabilities,
    ...policy.queries,
    ...policy.affordances,
  };

  if (policy.kind === 'navigation-only') {
    return {
      ...withheldCommands,
      ...shared,
      capabilitiesFor: undefined,
      ...withheldDesktopOnly,
    };
  }

  return {
    ...withheldCommands,
    ...shared,
    capabilitiesFor: policy.capabilitiesFor,
    ...policy.commands,
    ...withheldDesktopOnly,
  };
}
