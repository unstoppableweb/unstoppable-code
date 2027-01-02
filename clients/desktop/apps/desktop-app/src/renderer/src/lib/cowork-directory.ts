import { useStore } from 'zustand';
import type {
  CoreCoworkState,
  CoreCoworkTask,
} from '@canopy/app-state/core-cowork';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import { isWebCoreScope, webCoreScopeId } from '@/lib/chat-authority';

export interface WebCoreCoworkProject {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly entries: readonly CoworkWorkEntryMeta[];
}

function toWorkEntry(task: CoreCoworkTask): CoworkWorkEntryMeta {
  return {
    id: webCoreScopeId(task.worktreeId),
    title: task.title,
    createdAt: task.updatedAt,
    lastTouchedAt: task.updatedAt,
    chatCount: 1,
    hasActiveChat: task.state === 'running' || task.state === 'queued',
  };
}

function projectFrom(
  state: Pick<CoreCoworkState, 'status' | 'projects' | 'tasksByProject'>,
  projectId: string,
): WebCoreCoworkProject | null {
  if (state.status !== 'online') return null;
  const project = state.projects.find(
    (candidate) => candidate.key === projectId && candidate.kind === 'cowork',
  );
  if (!project) return null;
  return {
    id: project.key,
    name: project.name,
    ...(project.color === undefined ? {} : { color: project.color }),
    entries: (state.tasksByProject[project.key] ?? [])
      .filter((task) => task.state !== 'archived')
      .map(toWorkEntry),
  };
}

export function webCoreCoworkProject(
  projectId: string,
): WebCoreCoworkProject | null {
  return projectFrom(cloudCoworkStore.getState(), projectId);
}

export function isWebCoreCoworkOnline(): boolean {
  return cloudCoworkStore.getState().status === 'online';
}

export function subscribeWebCoreCoworkDirectory(
  listener: () => void,
): () => void {
  return cloudCoworkStore.subscribe((state, previous) => {
    if (
      state.status !== previous.status ||
      state.projects !== previous.projects ||
      state.tasksByProject !== previous.tasksByProject
    ) {
      listener();
    }
  });
}

export function useCoworkProjectReachable(projectId: string): boolean {
  return useStore(
    cloudCoworkStore,
    (state) =>
      !isWebCoreScope(projectId) || projectFrom(state, projectId) !== null,
  );
}
