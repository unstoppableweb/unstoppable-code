import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';

const APP_ADVISOR_HOME_KEY = `${APP_ADVISOR_PROJECT_ID}/${APP_ADVISOR_WORKTREE_ID}`;

export function usesSimplifiedMinimalDefaults(worktreeKey: string): boolean {
  if (worktreeKey === APP_ADVISOR_HOME_KEY) return false;
  return true;
}

export function minimalSidePanelOptions(worktreeKey: string): {
  readonly seedSidePanels: boolean;
} {
  return {
    seedSidePanels: !usesSimplifiedMinimalDefaults(worktreeKey),
  };
}
