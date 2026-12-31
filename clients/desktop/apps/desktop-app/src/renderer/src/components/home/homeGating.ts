import type { SidebarItem } from '@canopy/desktop-shared/types';
import { hasMultipleWorkspaces } from '@/lib/workspaceChoice';

export function hasWorkspaceChoice(
  entries: readonly SidebarItem[],
  selectedWorkspaceId: string | null,
): boolean {
  return (
    hasMultipleWorkspaces(entries) ||
    (entries.length === 1 && entries[0]?.id !== selectedWorkspaceId)
  );
}

export function homeWorkspaceSelectedState(
  workspaceId: string | null,
): 'true' | 'false' {
  return workspaceId !== null ? 'true' : 'false';
}

export function homeHeadingComposerGap(): 'mb-16' {
  return 'mb-16';
}
