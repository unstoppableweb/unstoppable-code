import {
  resolveWorkspaceLayout,
  type RemoteControlSessionShellState,
  type RemoteControlRowBackend,
  type RemoteControlWorkspaceLayout,
} from '@canopy/protocol/remote-control/shell';

export type SnapshotWorktree =
  RemoteControlSessionShellState['worktrees'][number];
export type SnapshotWorkspace =
  RemoteControlSessionShellState['workspaces'][number];
export type SidebarWorkspace = Omit<SnapshotWorkspace, 'type'> & {
  readonly type?: SnapshotWorkspace['type'];
};

export function workspaceLayout(
  workspace: Pick<SidebarWorkspace, 'type' | 'layout'>,
): RemoteControlWorkspaceLayout {
  return resolveWorkspaceLayout(workspace);
}

export function isTreeLayout(
  workspace: Pick<SidebarWorkspace, 'type' | 'layout'>,
): boolean {
  return workspaceLayout(workspace) === 'tree';
}

export function sidebarRowLabel(
  workspace: Pick<SidebarWorkspace, 'type'>,
  worktree: Pick<SnapshotWorktree, 'branch' | 'label'>,
): string {
  if (workspace.type === 'cowork') return untitledTaskLabel(worktree.label);
  return worktree.label?.trim() || worktree.branch;
}

export function untitledTaskLabel(title: string | undefined): string {
  return title?.trim() || 'Session';
}

export function deriveWorkspaceBackend(
  workspace: Pick<SidebarWorkspace, 'localId' | 'backend'>,
  worktrees: readonly SnapshotWorktree[],
): Exclude<RemoteControlRowBackend, 'desktop'> | null {
  let resolved: RemoteControlRowBackend | undefined;
  for (const worktree of worktrees) {
    if (worktree.workspaceLocalId !== workspace.localId) continue;
    if (worktree.backend === undefined) continue;
    if (resolved === undefined) {
      resolved = worktree.backend;
      continue;
    }
    if (resolved !== worktree.backend) return null;
  }
  const backend = resolved ?? workspace.backend ?? null;
  return backend === 'desktop' ? 'remote-control' : backend;
}

export interface WorkspaceVisibilitySnapshot {
  readonly workspaces: readonly SidebarWorkspace[];
  readonly worktrees: readonly SnapshotWorktree[];
}

export type WorktreeUiStatus =
  | 'idle'
  | 'planning'
  | 'working'
  | 'unread'
  | 'done';

export function deriveWorktreeUiStatus(
  worktree: Pick<
    SnapshotWorktree,
    | 'isStreaming'
    | 'busy'
    | 'isRunningRun'
    | 'awaitingApproval'
    | 'hasUnread'
    | 'status'
    | 'pipelineStatus'
  >,
): WorktreeUiStatus {
  const isWorking =
    worktree.isStreaming === true ||
    worktree.busy === true ||
    worktree.isRunningRun === true ||
    worktree.pipelineStatus === 'running';
  if (worktree.status === 'done') {
    return 'done';
  }
  if (worktree.hasUnread === true) {
    return 'unread';
  }
  if (isWorking) {
    return 'working';
  }
  if (
    worktree.awaitingApproval === true ||
    worktree.pipelineStatus === 'paused'
  ) {
    return 'planning';
  }
  return 'idle';
}

export function compareWorkspaces(
  first: SidebarWorkspace,
  second: SidebarWorkspace,
): number {
  const orderDifference = (first.order ?? 0) - (second.order ?? 0);
  if (orderDifference !== 0) return orderDifference;
  const nameDifference = first.name.localeCompare(second.name);
  return nameDifference !== 0
    ? nameDifference
    : first.localId.localeCompare(second.localId);
}

export function compareWorktrees(
  first: SnapshotWorktree,
  second: SnapshotWorktree,
): number {
  const pinDifference =
    Number(second.pinned === true) - Number(first.pinned === true);
  if (pinDifference !== 0) return pinDifference;
  const orderDifference = (first.order ?? 0) - (second.order ?? 0);
  if (orderDifference !== 0) return orderDifference;
  const labelDifference = (first.label?.trim() || first.branch).localeCompare(
    second.label?.trim() || second.branch,
  );
  return labelDifference !== 0
    ? labelDifference
    : first.localId.localeCompare(second.localId);
}

export function orderedWorkspaces(
  snapshot: WorkspaceVisibilitySnapshot | null,
): SidebarWorkspace[] {
  return (snapshot?.workspaces ?? [])
    .filter((workspace) => {
      if (workspace.hidden) {
        return false;
      }
      if (workspace.alwaysShow === false) {
        return worktreesForWorkspace(snapshot, workspace.localId).length > 0;
      }
      return true;
    })
    .slice()
    .sort(compareWorkspaces);
}

export function worktreesForWorkspace(
  snapshot: WorkspaceVisibilitySnapshot | null,
  workspaceLocalId: string,
): SnapshotWorktree[] {
  return (snapshot?.worktrees ?? [])
    .filter(
      (worktree) =>
        worktree.workspaceLocalId === workspaceLocalId && !worktree.hidden,
    )
    .slice()
    .sort(compareWorktrees);
}
