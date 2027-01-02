import type { RemoteControlSessionShellState } from '@canopy/protocol/remote-control/shell';
import type {
  CoreCoworkProject,
  CoreCoworkTask,
} from './create-core-cowork-store';

type ShellWorkspace = RemoteControlSessionShellState['workspaces'][number];
type ShellWorktree = RemoteControlSessionShellState['worktrees'][number];

export const CORE_COWORK_TASK_BRANCH = 'cloud';

export interface CoreCoworkSidebarRows {
  readonly workspaces: readonly ShellWorkspace[];
  readonly worktrees: readonly ShellWorktree[];
}

export interface CoreCoworkSidebarRowsOptions {
  readonly scopeId: (id: string) => string;
  readonly collapsed?: Readonly<Record<string, true>>;
  readonly orderFrom?: number;
}

export function coreCoworkSidebarRows(
  projects: readonly CoreCoworkProject[],
  tasksByProject: Readonly<Record<string, readonly CoreCoworkTask[]>>,
  { scopeId, collapsed = {}, orderFrom = 0 }: CoreCoworkSidebarRowsOptions,
): CoreCoworkSidebarRows {
  const workspaces: ShellWorkspace[] = [];
  const worktrees: ShellWorktree[] = [];
  projects.forEach((project, index) => {
    const workspaceLocalId = scopeId(project.workspaceId);
    workspaces.push({
      localId: workspaceLocalId,
      name: project.name,
      type: project.kind === 'git' ? 'single-repo' : 'cowork',
      layout: 'tree',
      backend: 'cloud',
      ...(project.color === undefined ? {} : { color: project.color }),
      ...(project.ownerOrganizationId === null
        ? {}
        : {
            owner: {
              type: 'cloud-organization',
              organizationId: project.ownerOrganizationId.toLowerCase(),
            },
          }),
      order: orderFrom + index,
      collapsed: collapsed[workspaceLocalId] === true,
      itemSortMode: 'last-updated',
    });
    if (project.kind !== 'cowork') return;
    (tasksByProject[project.key] ?? [])
      .filter((task) => task.state !== 'archived')
      .forEach((task, taskIndex) => {
        worktrees.push({
          localId: scopeId(task.worktreeId),
          workspaceLocalId,
          branch: CORE_COWORK_TASK_BRANCH,
          backend: 'cloud',
          label: task.title,
          order: taskIndex,
          lastActivityAt: task.updatedAt,
          ...(task.state === 'running' || task.state === 'queued'
            ? { isStreaming: true }
            : {}),
          ...(task.state === 'awaiting_user' ? { awaitingApproval: true } : {}),
        });
      });
  });
  return { workspaces, worktrees };
}
