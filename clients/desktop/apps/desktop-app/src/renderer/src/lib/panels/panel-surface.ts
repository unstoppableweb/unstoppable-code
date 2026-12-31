import type { PanelLayoutSurface } from '@canopy/desktop-shared/types';
import type { FilePanelPlacementPolicy } from '@canopy/ui-app/panel-layout-store';
import { isCoworkChatTarget } from '@/lib/cowork';

export function panelSurfaceForWorktreeKey(
  worktreeKey: string,
): PanelLayoutSurface {
  const separator = worktreeKey.indexOf('/');
  const projectId =
    separator === -1 ? worktreeKey : worktreeKey.slice(0, separator);
  return isCoworkChatTarget(projectId) ? 'cowork' : 'code';
}

export function filePanelPlacementPolicyForWorktreeKey(
  worktreeKey: string,
): FilePanelPlacementPolicy {
  return panelSurfaceForWorktreeKey(worktreeKey) === 'cowork'
    ? 'documents-group'
    : 'chat-group';
}
