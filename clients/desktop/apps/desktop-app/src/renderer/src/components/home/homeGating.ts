import type { SidebarItem } from '@canopy/desktop-shared/types';
import { hasMultipleWorkspaces } from '@/lib/workspaceChoice';

/**
 * True when a workspace selector can change the current target. Every sidebar
 * workspace is selectable (cowork and code alike), matching WorkspaceDropdown.
 * A sole entry stops being a choice once it is selected; the unselected
 * hydration/seed transition keeps the selector visible until selection lands.
 */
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

/**
 * Margin below the Home headline and above the composer stack top (project
 * selector overhang or composer box). Matches the 64px below-composer gap.
 */
export function homeHeadingComposerGap(): 'mb-16' {
  return 'mb-16';
}
