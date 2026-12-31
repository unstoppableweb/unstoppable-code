import type { WorktreeData } from '@canopy/desktop-shared/types';
import { boundBotMonitorTitle } from '@canopy/core-runtime/node/bots/monitor-store';
import { isDiscoverableWorktree } from '../chats-list';
import {
  readProjectIndexSnapshot,
  readProjectWorktree,
  withProjectWorktreeReadMemo,
} from '../sources';

export function monitoredWorktreeLabel(
  worktree: Pick<WorktreeData, 'label' | 'branchName' | 'displayName'>,
): string {
  const name = worktree.label?.trim() || worktree.branchName;
  const label = `${name} · ${worktree.displayName}`;
  return boundBotMonitorTitle(label) ?? label;
}

interface MonitoredTaskRow {
  readonly projectId: string;
  readonly taskId: string;
  readonly title: string | null;
}

export async function withCurrentMonitorTitles<Row extends MonitoredTaskRow>(
  monitors: readonly Row[],
): Promise<Row[]> {
  if (monitors.length === 0) return [];
  return withProjectWorktreeReadMemo(async () => {
    const worktreeProjects = new Map<string, Promise<boolean>>();
    const isWorktreeProject = (projectId: string): Promise<boolean> => {
      let read = worktreeProjects.get(projectId);
      if (!read) {
        read = readProjectIndexSnapshot(projectId).then(
          ({ entry }) => entry !== null && entry.type !== 'cowork',
        );
        worktreeProjects.set(projectId, read);
      }
      return read;
    };
    return Promise.all(
      monitors.map(async (monitor): Promise<Row> => {
        try {
          if (!(await isWorktreeProject(monitor.projectId))) return monitor;
          const worktree = await readProjectWorktree(
            monitor.projectId,
            monitor.taskId,
          );
          return worktree && isDiscoverableWorktree(worktree)
            ? { ...monitor, title: monitoredWorktreeLabel(worktree) }
            : monitor;
        } catch {
          return monitor;
        }
      }),
    );
  });
}
