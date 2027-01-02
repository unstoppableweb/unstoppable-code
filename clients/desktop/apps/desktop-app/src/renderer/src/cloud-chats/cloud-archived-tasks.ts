import { create } from 'zustand';
import type { CoreCoworkArchivedTask } from '@canopy/app-state/core-cowork';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { webCoreLocalId, webCoreScopeId } from '@/lib/chat-authority';
import { cloudCoworkStore } from './cloud-cowork-store';
import { restoredCloudTask, restoringCloudTask } from './cloud-task-deletion';

export interface CloudArchivedTasks {
  readonly status: 'loading' | 'loaded' | 'failed';
  readonly tasks: readonly CoreCoworkArchivedTask[];
  readonly restoring: readonly string[];
  readonly restoreFailed: string | null;
}

interface CloudArchivedTasksState {
  readonly byProject: Readonly<Record<string, CloudArchivedTasks>>;
  readonly load: (projectId: string) => Promise<void>;
  readonly restore: (projectId: string, archiveId: string) => Promise<boolean>;
  readonly reset: () => void;
}

const EMPTY: CloudArchivedTasks = {
  status: 'loading',
  tasks: [],
  restoring: [],
  restoreFailed: null,
};

export const useCloudArchivedTasksStore = create<CloudArchivedTasksState>(
  (set, get) => {
    const reads = new Map<string, number>();
    let connection = 0;
    const nextRead = (projectId: string): number => {
      const read = (reads.get(projectId) ?? 0) + 1;
      reads.set(projectId, read);
      return read;
    };
    const update = (
      projectId: string,
      change: (entry: CloudArchivedTasks) => CloudArchivedTasks,
    ): void =>
      set((state) => ({
        byProject: {
          ...state.byProject,
          [projectId]: change(state.byProject[projectId] ?? EMPTY),
        },
      }));

    return {
      byProject: {},

      load: async (projectId): Promise<void> => {
        const workspaceId = webCoreLocalId(projectId);
        if (workspaceId === null) return;
        const read = nextRead(projectId);
        update(projectId, (entry) => ({ ...entry, status: 'loading' }));
        try {
          const tasks = await cloudCoworkStore
            .getState()
            .listArchivedTasks(workspaceId);
          if (reads.get(projectId) !== read) return;
          update(projectId, (entry) => ({ ...entry, status: 'loaded', tasks }));
        } catch (error) {
          reportClientAppError(error);
          if (reads.get(projectId) !== read) return;
          update(projectId, (entry) => ({
            ...entry,
            status: 'failed',
            tasks: [],
          }));
        }
      },

      restore: async (projectId, archiveId): Promise<boolean> => {
        const workspaceId = webCoreLocalId(projectId);
        const task = get().byProject[projectId]?.tasks.find(
          (each) => each.archiveId === archiveId,
        );
        if (workspaceId === null || task === undefined) return false;
        update(projectId, (entry) => ({
          ...entry,
          restoring: [...entry.restoring, archiveId],
          restoreFailed: null,
        }));
        const scope = {
          projectId,
          worktreeId: webCoreScopeId(task.worktreeId),
        };
        const release = restoringCloudTask(scope);
        const started = connection;
        try {
          await cloudCoworkStore.getState().restoreTask(workspaceId, task);
          restoredCloudTask(scope);
          release();
          if (connection !== started) return true;
          nextRead(projectId);
          update(projectId, (entry) => ({
            ...entry,
            status: entry.status === 'loading' ? 'loaded' : entry.status,
            tasks: entry.tasks.filter((each) => each.archiveId !== archiveId),
            restoring: entry.restoring.filter((id) => id !== archiveId),
          }));
          return true;
        } catch (error) {
          release();
          reportClientAppError(error);
          if (connection !== started) return false;
          update(projectId, (entry) => ({
            ...entry,
            restoring: entry.restoring.filter((id) => id !== archiveId),
            restoreFailed: archiveId,
          }));
          void get().load(projectId);
          return false;
        }
      },

      reset: (): void => {
        connection += 1;
        for (const projectId of reads.keys()) nextRead(projectId);
        set({ byProject: {} });
      },
    };
  },
);

cloudCoworkStore.subscribe((state, previous) => {
  if (
    state.generation !== previous.generation ||
    (state.status !== 'online' && previous.status === 'online')
  )
    useCloudArchivedTasksStore.getState().reset();
});

export function cloudArchivedTaskCount(
  state: CloudArchivedTasksState,
  projectId: string,
): number {
  return state.byProject[projectId]?.tasks.length ?? 0;
}
