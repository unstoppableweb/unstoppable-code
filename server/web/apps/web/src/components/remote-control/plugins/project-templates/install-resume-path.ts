import { workspaceTemplateSharePath } from '@canopy/protocol';

export const INSTALL_RESUME_HASH_PARAM = 'h';

export const INSTALL_CONTENT_CHANGED_PARAM = 'changed';

export function workspaceTemplateInstallResumePath(
  shareId: string,
  contentHash: string,
): string {
  const query = new URLSearchParams({
    [INSTALL_RESUME_HASH_PARAM]: contentHash,
  });
  return `${workspaceTemplateSharePath(shareId)}/install?${query.toString()}`;
}
