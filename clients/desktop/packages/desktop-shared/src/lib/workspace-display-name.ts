import type { SidebarItem } from '../types';

export const FALLBACK_WORKSPACE_DISPLAY_NAME = 'Untitled project';

function normalizeDisplayName(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : FALLBACK_WORKSPACE_DISPLAY_NAME;
}

export function formatRepoListName(repoNames: readonly string[]): string {
  const displayNames = repoNames
    .map((name) => (typeof name === 'string' ? name.trim() : ''))
    .filter((name) => name.length > 0);

  if (displayNames.length === 0) {
    return 'Temporary project';
  }
  if (displayNames.length === 1) {
    return displayNames[0];
  }
  if (displayNames.length === 2) {
    return `${displayNames[0]} & ${displayNames[1]}`;
  }
  const head = displayNames.slice(0, displayNames.length - 1).join(', ');
  const tail = displayNames[displayNames.length - 1];
  return `${head} & ${tail}`;
}

export function getWorkspaceDisplayName(item: SidebarItem): string {
  if (item.type === 'multi-repo' && item.temporary === true) {
    return formatRepoListName(item.repos.map((repo) => repo.name));
  }
  return normalizeDisplayName(item.name);
}
