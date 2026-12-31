import { isAbsolute, join, relative, resolve } from 'node:path';

export type WorkspaceTextItemFolderKind = 'note' | 'prompt';

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function workspaceTextItemsFolder(
  dataRoot: string,
  workspaceId: string,
  kind: WorkspaceTextItemFolderKind,
): string | null {
  const workspacesRoot = join(dataRoot, 'workspaces');
  const workspaceDir = join(workspacesRoot, workspaceId);
  if (!isInside(workspacesRoot, workspaceDir)) return null;
  const folder = join(workspaceDir, kind === 'note' ? 'notes' : 'prompts');
  return isInside(workspaceDir, folder) ? folder : null;
}
