import type { ActivityWorkspaceType } from '@canopy/app-state';

/**
 * Whether a projected cloud project type is a repository project (REG-3022):
 * one repository, or a canopy.json multi-repo root with its children
 * (REG-3023). Both have the same sections and capabilities.
 *
 * Its own module with no runtime imports, so the shell projection can ask
 * without loading the activity-section tables.
 */
export function isCloudRepositoryWorkspaceType(
  workspaceType: ActivityWorkspaceType | undefined,
): workspaceType is 'single-repo' | 'multi-repo' {
  return workspaceType === 'single-repo' || workspaceType === 'multi-repo';
}
