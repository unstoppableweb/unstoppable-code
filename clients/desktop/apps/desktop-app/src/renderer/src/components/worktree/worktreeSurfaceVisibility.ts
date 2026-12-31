import type { NavigationPage } from '@/stores/navigationStore';

export interface WorktreeSurfaceVisibilityInput {
  readonly activePage: NavigationPage;
  readonly settingsOpen: boolean;
  readonly splitLocked: boolean;
  readonly archivedViewerOpen: boolean;
  readonly archivedOverviewOpen: boolean;
}

export function isWorktreeSurfaceVisible(
  input: WorktreeSurfaceVisibilityInput,
): boolean {
  return (
    input.activePage === 'main' &&
    !input.settingsOpen &&
    !input.splitLocked &&
    !input.archivedViewerOpen &&
    !input.archivedOverviewOpen
  );
}
