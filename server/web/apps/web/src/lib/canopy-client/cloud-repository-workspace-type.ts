import type { ActivityWorkspaceType } from '@canopy/app-state';

export function isCloudRepositoryWorkspaceType(
  workspaceType: ActivityWorkspaceType | undefined,
): workspaceType is 'single-repo' | 'multi-repo' {
  return workspaceType === 'single-repo' || workspaceType === 'multi-repo';
}
