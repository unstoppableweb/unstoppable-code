import type {
  ExternalProjectCandidate,
  ExternalProjectDiscoverResponse,
  ExternalProjectImportResponse,
} from '@canopy/desktop-shared/types';
import {
  isBulkSelectable,
  reconcileSelection,
} from '@/components/import-projects/pickedFolders';
import { useProjectsStore } from '@/stores/projectsStore';

const OLD_PROJECT_MS = 90 * 24 * 60 * 60 * 1000;

export function activityMs(value: string | null): number {
  return value ? Date.parse(value) : 0;
}

export function isRecent(candidate: ExternalProjectCandidate): boolean {
  return Date.now() - activityMs(candidate.lastActivityAt) < OLD_PROJECT_MS;
}

export function isScratchSession(candidate: ExternalProjectCandidate): boolean {
  return candidate.rootPath.includes('local-agent-mode-sessions');
}

export function initialSelection(
  response: ExternalProjectDiscoverResponse,
  include: (candidate: ExternalProjectCandidate) => boolean,
): Set<string> {
  return reconcileSelection(
    response.candidates.map((c) => c.id),
    response.candidates,
    (c) => c.status === 'available' && isBulkSelectable(c) && include(c),
  );
}

export function failedImportMessage(
  response: ExternalProjectImportResponse,
): string {
  const failed = response.results.filter(
    (result) => result.status !== 'imported',
  );
  if (failed.length === 0 || failed.length > 2)
    return "Couldn't import those projects. Try again.";
  const names = failed.map((result) => result.displayName).join(' and ');
  return `Couldn't import ${names}. Try again.`;
}

export function importedWorkspaceIds(
  response: ExternalProjectImportResponse,
  order: string[],
): string[] {
  return response.results
    .filter((result) => result.status === 'imported' && result.workspaceId)
    .sort((a, b) => order.indexOf(a.candidateId) - order.indexOf(b.candidateId))
    .flatMap((result) => (result.workspaceId ? [result.workspaceId] : []));
}

export async function collapseInSidebar(workspaceIds: string[]): Promise<void> {
  const projects = useProjectsStore.getState();
  await projects.loadProjects({ silent: true });
  const imported = new Set(workspaceIds);
  for (const item of useProjectsStore.getState().projects) {
    if (imported.has(item.id) && !item.collapsed)
      await projects.toggleCollapsed(item.id);
  }
}
