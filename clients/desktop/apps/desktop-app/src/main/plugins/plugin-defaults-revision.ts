import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';

let globalRevision = 0;
const projectRevisions = new Map<string, number>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of Array.from(listeners)) listener();
}

export function pluginDefaultsWorkspaceId(target: {
  projectId: string;
  worktreeId: string;
}): string {
  return resolveCoworkWorkspaceId(
    target.projectId === STANDALONE_CHAT_PROJECT_ID
      ? target.worktreeId
      : target.projectId,
  );
}

export function bumpGlobalPluginDefaultsRevision(): void {
  globalRevision += 1;
  notify();
}

export function bumpProjectPluginDefaultsRevision(workspaceId: string): void {
  projectRevisions.set(
    workspaceId,
    (projectRevisions.get(workspaceId) ?? 0) + 1,
  );
  notify();
}

export function subscribePluginDefaultsRevision(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getProjectPluginDefaultsRevision(workspaceId: string): number {
  return projectRevisions.get(workspaceId) ?? 0;
}

export function getInheritedPluginDefaultsRevision(target: {
  projectId: string;
  worktreeId: string;
}): number {
  return (
    globalRevision +
    getProjectPluginDefaultsRevision(pluginDefaultsWorkspaceId(target))
  );
}
