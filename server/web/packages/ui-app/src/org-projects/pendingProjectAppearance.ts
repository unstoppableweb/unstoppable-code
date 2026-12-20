import {
  type ProjectAvatarBadgeProps,
  WORKSPACE_COLOR_PALETTE,
} from '@canopy/ui-shared/components';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';

// The catalog has no display color. Keep the same fallback across search,
// reordering and confirmation. A saved local appearance takes precedence.
function projectColor(id: string): string | undefined {
  let index = 0;
  for (const character of id) {
    index =
      (index * 31 + character.charCodeAt(0)) % WORKSPACE_COLOR_PALETTE.length;
  }
  return WORKSPACE_COLOR_PALETTE[index];
}

export type PendingProjectIdentity = Pick<OrgProjectSummary, 'id' | 'name'> &
  Partial<Pick<OrgProjectSummary, 'kind' | 'topology'>>;

export function pendingProjectAppearance(
  project: PendingProjectIdentity,
): ProjectAvatarBadgeProps {
  // A standalone pending clone has no catalog metadata.
  const kind =
    project.kind !== undefined && project.kind !== 'CODE'
      ? 'cowork'
      : project.topology === 'multi-repo'
        ? 'multi-repo'
        : 'single-repo';
  return { workspaceId: project.id, color: projectColor(project.id), kind };
}
