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

/**
 * First run's rules for which found projects to offer, which start picked,
 * and what follows an import. The first-run page and split-step onboarding's
 * projects step share them.
 */

const OLD_PROJECT_MS = 90 * 24 * 60 * 60 * 1000;

export function activityMs(value: string | null): number {
  return value ? Date.parse(value) : 0;
}

export function isRecent(candidate: ExternalProjectCandidate): boolean {
  return Date.now() - activityMs(candidate.lastActivityAt) < OLD_PROJECT_MS;
}

// shortcut: detects Claude Desktop folder-less Cowork sessions by path, since
// the scan DTO does not flag them; add a field to the candidate when hardening.
export function isScratchSession(candidate: ExternalProjectCandidate): boolean {
  return candidate.rootPath.includes('local-agent-mode-sessions');
}

// A folder holding repositories, or one whose scan is uncertain, waits for an
// explicit choice; so does a repository found inside a picked folder.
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

// Names the projects that didn't import, for the page's error.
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
  // Results follow selection order, which is not recency; sort by `order`.
  return response.results
    .filter((result) => result.status === 'imported' && result.workspaceId)
    .sort((a, b) => order.indexOf(a.candidateId) - order.indexOf(b.candidateId))
    .flatMap((result) => (result.workspaceId ? [result.workspaceId] : []));
}

// New projects have no worktrees yet; collapsed, they don't each show a
// "No worktrees" row in the sidebar.
export async function collapseInSidebar(workspaceIds: string[]): Promise<void> {
  const projects = useProjectsStore.getState();
  await projects.loadProjects({ silent: true });
  const imported = new Set(workspaceIds);
  for (const item of useProjectsStore.getState().projects) {
    if (imported.has(item.id) && !item.collapsed)
      await projects.toggleCollapsed(item.id);
  }
}
