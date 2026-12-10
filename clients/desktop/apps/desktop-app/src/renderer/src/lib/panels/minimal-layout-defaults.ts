import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import { isSharedContainerViewerLayout } from './shared-container-viewer-layout';

/**
 * The App Advisor home surface never had a per-worktree layout mode (main
 * skips seeding it), so it keeps its own layout behavior.
 */
const APP_ADVISOR_HOME_KEY = `${APP_ADVISOR_PROJECT_ID}/${APP_ADVISOR_WORKTREE_ID}`;

/**
 * Whether the standard Minimal defaults apply to layouts this worktree
 * builds from now on: a Side Panel that starts empty instead of seeded with
 * Activity and File explorer, and optional regions that start hidden. It
 * shapes new layouts and conversions the user starts; it never re-shapes a
 * layout the user already has.
 */
export function usesSimplifiedMinimalDefaults(worktreeKey: string): boolean {
  // Default Bot only: its home surface has no per-worktree layout mode.
  if (worktreeKey === APP_ADVISOR_HOME_KEY) return false;
  return true;
}

/**
 * The Side Panel options for `worktreeKey`'s Minimal layouts: its seeding
 * (see `usesSimplifiedMinimalDefaults`), and whether it keeps the stacked
 * Activity panel, which only a shared-container viewer does, having no
 * Activity card.
 */
export function minimalSidePanelOptions(worktreeKey: string): {
  readonly seedSidePanels: boolean;
  readonly keepActivityPanel: boolean;
} {
  return {
    seedSidePanels: !usesSimplifiedMinimalDefaults(worktreeKey),
    keepActivityPanel: isSharedContainerViewerLayout(worktreeKey),
  };
}
