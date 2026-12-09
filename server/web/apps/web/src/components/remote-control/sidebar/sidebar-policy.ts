// ---------------------------------------------------------------------------
// What the sidebar may DO, declared once.
//
// The rail is mounted on every protected route, but only `/chat` mounts the
// session its mutation commands need. That rule was always correct; what was
// wrong is that it was spelled out roughly thirty-five times, as a ternary per
// prop at one mount and as a silent omission at the other. Two hosts writing
// the same policy by hand is how they drift, and drift here is invisible —
// a missing `onArchiveWorktree` looks exactly like a feature that was never
// built.
//
// So the policy becomes a value. A host declares which of the two states it is
// in, and `sidebarPolicyProps` is the ONLY place that turns that into props.
// Adding a command means adding it to `SidebarCommandHandlers`, which makes the
// exhaustive test fail until it is routed — the compiler and the suite between
// them close the gap that let the two mounts disagree.
// ---------------------------------------------------------------------------

import type { CanopyCapabilities } from '@canopy/app-core';
import type { SidebarSurfaceProps } from '@canopy/ui-app';

/**
 * Every prop that ISSUES a command against a host session.
 *
 * Members are optional because a live host still has per-command
 * preconditions of its own (a create already in flight, a portal client that
 * has not resolved). The policy decides whether the whole family is offered;
 * the host decides, within `live`, whether an individual member is ready.
 *
 * `onCreateWorktree` is deliberately NOT here. It appears on both policies
 * with different meanings — see `SidebarNavigationAffordances`.
 */
export interface SidebarCommandHandlers {
  readonly onGroupError?: SidebarSurfaceProps['onGroupError'];
  readonly onCreateStandaloneGroupItem?: SidebarSurfaceProps['onCreateStandaloneGroupItem'];
  readonly itemGroupCommandsFor?: SidebarSurfaceProps['itemGroupCommandsFor'];
  readonly onCreateBranchWorktree?: SidebarSurfaceProps['onCreateBranchWorktree'];
  readonly onShowWorktreeDebugInfo?: SidebarSurfaceProps['onShowWorktreeDebugInfo'];
  readonly onAddRepositoryRequested?: SidebarSurfaceProps['onAddRepositoryRequested'];
  readonly onArchiveWorktree?: SidebarSurfaceProps['onArchiveWorktree'];
  /** Archives a standalone chat's Work Entry through `portal.standalone_chat.archive`. */
  readonly onArchiveStandaloneChat?: SidebarSurfaceProps['onArchiveStandaloneChat'];
  /** Bulk removal: one awaited `worktree.archive` per confirmed worktree. */
  readonly onRemoveWorktreeInBatch?: SidebarSurfaceProps['onRemoveWorktreeInBatch'];
  /**
   * Bulk removal of Work Entries. The Portal archives one Work Entry at a
   * time (`onArchiveStandaloneChat`) and has no batch removal, so it never
   * supplies this and its Work Entry rows offer no selection.
   */
  readonly onRemoveWorkEntryInBatch?: SidebarSurfaceProps['onRemoveWorkEntryInBatch'];
  /** The paired computer's schedule read that bulk removal checks first. */
  readonly archiveScheduleImpact?: SidebarSurfaceProps['archiveScheduleImpact'];
  readonly onDeleteWorkspace?: SidebarSurfaceProps['onDeleteWorkspace'];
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

/**
 * Read-only lookups that still require a mounted session, because they read
 * live run state (is this launch script running right now?) rather than the
 * persisted snapshot. They carry no mutation, but a rail with no session has
 * nothing truthful to answer them with, so they travel with the commands.
 */
export interface SidebarLiveQueries {
  readonly standaloneChatArchiveErrorFor?: SidebarSurfaceProps['standaloneChatArchiveErrorFor'];
  readonly getPipelineEntries?: SidebarSurfaceProps['getPipelineEntries'];
  readonly getPipelineSyncPause?: SidebarSurfaceProps['getPipelineSyncPause'];
  readonly isAddRepositoryAvailable?: SidebarSurfaceProps['isAddRepositoryAvailable'];
  readonly isAddRepositoryResumable?: SidebarSurfaceProps['isAddRepositoryResumable'];
  readonly isLaunchAvailable?: SidebarSurfaceProps['isLaunchAvailable'];
  readonly isLaunchRunning?: SidebarSurfaceProps['isLaunchRunning'];
  /** Reads a row's scripts when its menu opens, for its Launch item. */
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

/**
 * Surface seams whose action only the desktop host can run: its own Dispatch
 * Pipeline dialog (working-directory picker, inputs) and the launch stop
 * control it folds into a row's worktree id. The portal dispatches through
 * `onDispatchPipeline`'s shared picker and has no launch-stop control, so
 * neither policy offers these; listing them keeps the choice explicit rather
 * than an omission.
 */
export interface SidebarDesktopOnlyProps {
  readonly onDispatchPipelineRequested?: SidebarSurfaceProps['onDispatchPipelineRequested'];
  readonly renderWorktreeIdSlot?: SidebarSurfaceProps['renderWorktreeIdSlot'];
  /**
   * Move to organization: the Portal wire has no move operation yet, so web
   * leaves `workspaceMoveToOrganization` unset and withholds both seams.
   */
  readonly onMoveWorkspaceToOrganizationRequested?: SidebarSurfaceProps['onMoveWorkspaceToOrganizationRequested'];
  readonly isWorkspaceMoveToOrganizationAvailable?: SidebarSurfaceProps['isWorkspaceMoveToOrganizationAvailable'];
  /**
   * Bulk removal's keep-local-branch choice: `portal.worktree.archive`
   * carries no branch choice, so web confirms without one.
   */
  readonly worktreeBatchBranchChoice?: SidebarSurfaceProps['worktreeBatchBranchChoice'];
  /**
   * Bulk Pin and Mark done on Work Entries: the Portal has no command to pin
   * or complete a Work Entry, and its Work Entry rows offer no selection.
   */
  readonly getWorkEntryBulkState?: SidebarSurfaceProps['getWorkEntryBulkState'];
  readonly onSetWorkEntryPinned?: SidebarSurfaceProps['onSetWorkEntryPinned'];
  readonly onSetWorkEntryStatus?: SidebarSurfaceProps['onSetWorkEntryStatus'];
}

/**
 * Affordances that NAVIGATE rather than mutate, and therefore survive on a
 * rail with no session.
 *
 * `onCreateWorktree` is the interesting one: under `live` it creates a
 * worktree, and under `navigation-only` it is "start a chat in this project" —
 * a push to `/chat` with the workspace preselected. Same prop, same row, no
 * session required, because nothing is created until the far side.
 */
export interface SidebarNavigationAffordances {
  readonly onCreateWorktree?: SidebarSurfaceProps['onCreateWorktree'];
}

/**
 * Why a rail is navigation-only. Purely diagnostic today — it is not rendered
 * anywhere, by decision: outside `/chat` a down link simply means the desktop
 * rows are absent, with no inline explanation and no connect CTA. The reason
 * is carried so that a future surface has it without re-deriving it, and so
 * the two causes are distinguishable in tests.
 *
 * There is deliberately no `'guest'` reason. A guest's rail (CAN-2989) has no
 * paired desktop to address, which is exactly `'no-session'`; what a guest may
 * read is decided by the guest provider's own gates, not by this policy.
 */
export type SidebarNavigationOnlyReason = 'no-session' | 'link-down';

/**
 * What both policies share.
 *
 * `queries` sits HERE rather than on `live`, which is a deliberate departure
 * from the first sketch of this design. They answer questions from the
 * snapshot the host already has, so a rail whose commands are withheld can
 * still answer them truthfully — and `/chat` does exactly that today: with
 * `commandsDisabled` on, it keeps passing `getPipelineEntries`,
 * `isLaunchRunning` and friends. `isWorkspaceCommandDisabled` makes the point
 * sharpest: it is the PER-WORKSPACE command gate, so it matters most in the
 * state where the global one is on. Moving these onto `live` would have
 * quietly emptied the pipeline and terminal popovers on a disconnected `/chat`.
 *
 * Commands are the drift risk this type exists for, and they remain
 * exhaustively withheld.
 */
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

/**
 * Every command key, as a value.
 *
 * Exists so the exhaustive test can iterate them and so the withholding below
 * is a mapped loop rather than fourteen hand-written `undefined`s that could
 * miss one. `Record<keyof …, true>` makes the compiler reject a key that is
 * added to the interface and not listed here.
 */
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

/**
 * What a policy contributes to the surface.
 *
 * `capabilities` is intersected back in as REQUIRED because every policy
 * carries one — without that the spread would widen the surface's required
 * prop to `CanopyCapabilities | undefined` and the mount would stop compiling.
 */
export type SidebarPolicyProps = Partial<SidebarSurfaceProps> &
  Pick<SidebarSurfaceProps, 'capabilities'>;

/**
 * Turn a policy into surface props. Pure, and the ONLY place this conversion
 * happens.
 *
 * `navigation-only` emits an explicit `undefined` for every command and live
 * query rather than omitting them, so spreading the result over a props object
 * that already carries one CANNOT leave a stale handler behind. That is the
 * difference between a policy and a convention.
 */
export function sidebarPolicyProps(
  policy: SidebarMutationPolicy,
): SidebarPolicyProps {
  // Explicit `undefined` per key, not omission: the result is spread over the
  // surface's props, so anything a host carried in must be CLEARED rather than
  // merely not re-set. A mapped loop rather than fourteen literals, because
  // `COMMAND_KEYS` is compiler-checked against the interface and a hand-written
  // list is not.
  const withheldCommands: Record<string, undefined> = {};
  for (const key of SIDEBAR_COMMAND_KEYS) withheldCommands[key] = undefined;
  // Desktop-only seams are withheld under every policy, after everything a
  // host supplies, so none of them can reach the portal surface.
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
